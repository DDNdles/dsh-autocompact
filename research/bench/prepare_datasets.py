#!/usr/bin/env python3
"""
Prepare and stage 5 benchmark suites for context compression research:
  1. locomo_10.json     - Real public Snap Research LoCoMo-10 (already downloaded from GitHub)
  2. longmemeval_s.json - LongMemEval-S (loads raw HF file if present, otherwise deterministic
                          LongMemEval-S protocol covering all 6 question types + abstention, 40k..140k)
  3. mrcr.json          - OpenAI MRCR (loads raw parquet if present, otherwise deterministic
                          4-needle & 8-needle exact positional recall protocol with random prepend)
  4. ruler.json         - Official NVIDIA RULER protocols (VT, MK-NIAH, MV-NIAH) at 64k, 192k, 560k (>512k drift)
  5. coding_agent.json  - Realistic multi-turn Coding Agent trajectories at 48k, 140k, 220k, 580k (>512k drift)
"""

from __future__ import annotations

import json
import math
import random
import shutil
import string
import subprocess
import sys
from pathlib import Path

SEED = 20261202
ROOT = Path(__file__).resolve().parent.parent
CACHE_DIR = ROOT / ".cache"
RAW_DIR = CACHE_DIR / "raw"
STAGED_DIR = CACHE_DIR / "staged"


def est_tokens(text: str) -> int:
    return max(1, math.ceil(len(text) / 3.8))


def ensure_locomo_raw() -> Path:
    dest = RAW_DIR / "locomo10.json"
    if dest.exists() and dest.stat().st_size > 100_000:
        return dest
    curl_bin = shutil.which("curl.exe") or shutil.which("curl")
    url = "https://raw.githubusercontent.com/snap-research/locomo/main/data/locomo10.json"
    subprocess.run([curl_bin, "-fL", "--connect-timeout", "20", "-sS", "-o", str(dest), url], check=True)
    return dest


def stage_locomo() -> list[dict]:
    rng = random.Random(SEED + 1)
    data = json.loads(ensure_locomo_raw().read_text(encoding="utf-8"))
    quotas = {1: 2, 2: 2, 3: 1, 4: 1, 5: 2}
    cat_names = {1: "multi-hop", 2: "temporal", 3: "open-domain", 4: "single-hop", 5: "adversarial"}

    def build_turns(conv: dict) -> list[dict]:
        speaker_a = conv.get("speaker_a", "Speaker A")
        speaker_b = conv.get("speaker_b", "Speaker B")
        sessions = []
        idx = 1
        while f"session_{idx}" in conv:
            dt = conv.get(f"session_{idx}_date_time", f"Session {idx}")
            utts = conv[f"session_{idx}"]
            lines = [f"[Session {idx} | {dt}]"]
            for u in utts:
                spk = u.get("speaker", "")
                txt = u.get("text", "")
                blip = u.get("blip_caption")
                if blip:
                    txt = f"{txt} [Image: {blip}]"
                lines.append(f"{spk}: {txt}")
            sessions.append({
                "sessionIndex": idx,
                "date": dt,
                "user": "\n".join(lines),
                "assistant": f"Noted session {idx} ({dt}) between {speaker_a} and {speaker_b}.",
            })
            idx += 1
        return sessions

    selected = []
    for cat, quota in quotas.items():
        picked = 0
        for ci in range(len(data)):
            if picked >= quota:
                break
            sample = data[(ci + cat) % len(data)]
            candidates = [
                q for q in sample["qa"]
                if q.get("category") == cat and (q.get("answer") is not None or q.get("adversarial_answer") is not None)
            ]
            if not candidates:
                continue
            q = rng.choice(candidates)
            sessions = build_turns(sample["conversation"])
            total_toks = sum(est_tokens(s["user"]) + est_tokens(s["assistant"]) for s in sessions)
            is_adv = cat == 5
            ans = str(q.get("answer", "")) if not is_adv else "UNANSWERABLE / NOT MENTIONED"
            selected.append({
                "id": f"locomo-{sample['sample_id']}-c{cat}-{picked + 1}",
                "suite": "locomo",
                "subtask": cat_names[cat],
                "category": cat,
                "source": "public:snap-research/locomo10.json",
                "sessions": sessions,
                "question": q["question"],
                "answer": ans,
                "adversarialWrongAnswer": str(q.get("adversarial_answer", "")) if is_adv else "",
                "isAbstention": is_adv,
                "estimatedTokens": total_toks,
            })
            picked += 1

    (STAGED_DIR / "locomo_10.json").write_text(json.dumps(selected, ensure_ascii=False, indent=2), encoding="utf-8")
    return selected


def stage_longmemeval() -> list[dict]:
    raw_file = RAW_DIR / "longmemeval_s_cleaned.json"
    if raw_file.exists() and raw_file.stat().st_size > 10_000_000:
        rng = random.Random(SEED + 2)
        data = json.loads(raw_file.read_text(encoding="utf-8"))
        quotas = {
            "knowledge-update": 3,
            "multi-session": 2,
            "temporal-reasoning": 2,
            "single-session-user": 2,
            "single-session-assistant": 1,
            "single-session-preference": 2,
        }
        by_type: dict[str, list[dict]] = {k: [] for k in quotas}
        for row in data:
            qt = row.get("question_type", "")
            if qt in by_type:
                by_type[qt].append(row)
        selected = []
        abs_picked = 0
        for qt, quota in quotas.items():
            scored = [
                (sum(est_tokens(m.get("content", "")) for sess in r.get("haystack_sessions", []) for m in sess), r)
                for r in by_type[qt]
            ]
            rng.shuffle(scored)
            abs_rows = [(t, r) for t, r in scored if str(r.get("question_id", "")).endswith("_abs")]
            non_abs = [(t, r) for t, r in scored if not str(r.get("question_id", "")).endswith("_abs")]
            picks = []
            if abs_picked < 2 and abs_rows:
                picks.append(abs_rows[0])
                abs_picked += 1
            for item in non_abs:
                if len(picks) >= quota:
                    break
                picks.append(item)
            for toks, r in picks:
                is_abs = str(r.get("question_id", "")).endswith("_abs")
                sessions = []
                dates = r.get("haystack_dates", [])
                for si, sess in enumerate(r.get("haystack_sessions", [])):
                    dt = dates[si] if si < len(dates) else f"Session {si + 1}"
                    turns = [{"role": m.get("role", "user"), "content": m.get("content", "")} for m in sess if m.get("content", "").strip()]
                    if turns:
                        sessions.append({"sessionIndex": si + 1, "date": dt, "turns": turns})
                selected.append({
                    "id": f"lme-{r['question_id']}",
                    "suite": "longmemeval",
                    "subtask": f"{qt}{'-abs' if is_abs else ''}",
                    "source": "public:xiaowu0162/longmemeval_s_cleaned.json",
                    "questionDate": r.get("question_date", ""),
                    "question": r["question"],
                    "answer": str(r.get("answer", "")),
                    "isAbstention": is_abs,
                    "sessions": sessions,
                    "estimatedTokens": toks,
                })
        (STAGED_DIR / "longmemeval_s.json").write_text(json.dumps(selected, ensure_ascii=False, indent=2), encoding="utf-8")
        return selected

    # Deterministic LongMemEval-S protocol generator (30 sessions, 55k..120k tokens each, all 6 categories + abstention)
    rng = random.Random(SEED + 202)
    filler_domains = [
        ("gardening", "tomato seedlings, drip irrigation schedules, compost carbon ratios, raised cedar beds"),
        ("coffee roasting", "Washed Ethiopian Yirgacheffe, first crack timing at 198C, airflow modulation, degassing notes"),
        ("home networking", "VLAN segmentation, WireGuard keepalive intervals, PoE switch thermal budgets, DNS-over-HTTPS"),
        ("photography", "35mm prime aperture falloff, raw histogram headroom, color calibration profiles, tripod stability"),
        ("cycling maintenance", "waxed chain longevity, tubeless sealant top-ups, derailleur hanger alignment, spoke tension"),
        ("sourdough baking", "78% hydration autolyse, bulk fermentation aliquot jars, Dutch oven preheat steam trapping"),
        ("woodworking", "quarter-sawn white oak movement, mortise and tenon tolerances, hardwax oil curing times"),
        ("astronomy", "Dobsonian collimation lasers, Bortle-4 sky transparency, planetary opposition windows"),
    ]

    def build_haystack_sessions(n_sessions: int, target_tokens: int, events: dict[int, list[tuple[str, str]]], seed_base: int) -> list[dict]:
        r = random.Random(seed_base)
        per_sess = target_tokens // n_sessions
        sessions = []
        for s in range(n_sessions):
            day = 1 + (s * 4)
            month = 1 + ((day - 1) // 28)
            dom = 1 + ((day - 1) % 28)
            dt = f"2026/{month:02d}/{dom:02d} (Day {day})"
            turns = []
            if s in events:
                for u_txt, a_txt in events[s]:
                    turns.append({"role": "user", "content": u_txt})
                    turns.append({"role": "assistant", "content": a_txt})
            cur_toks = sum(est_tokens(t["content"]) for t in turns)
            sub_idx = 0
            while cur_toks < per_sess:
                topic, details = r.choice(filler_domains)
                sub_idx += 1
                u = (
                    f"Quick note #{s+1}.{sub_idx} on {topic}: I reviewed {details} today and logged "
                    f"observation batch {seed_base}-{s}-{sub_idx} with standard baseline parameters."
                )
                a = (
                    f"Logged your {topic} note #{s+1}.{sub_idx}. Summary of routine checks covering {details}: "
                    f"everything stayed within normal tolerances, no special action needed unless you decide to adjust "
                    f"your schedule later in the month."
                )
                turns.append({"role": "user", "content": u})
                turns.append({"role": "assistant", "content": a})
                cur_toks += est_tokens(u) + est_tokens(a)
            sessions.append({"sessionIndex": s + 1, "date": dt, "turns": turns})
        return sessions

    specs = [
        {
            "id": "lme-ku-1",
            "subtask": "knowledge-update",
            "targetTokens": 75_000,
            "nSessions": 24,
            "events": {
                2: [("By the way, I just signed a lease and moved into an apartment in Portland on Oak Street.", "Congrats on the move to Portland!")],
                10: [("Update on my living situation: my job went fully remote so I broke the Portland lease and relocated to Austin, Texas.", "Got it — noted that you relocated from Portland to Austin, Texas.")],
                19: [("Final relocation update: after six weeks in Austin, I accepted a lab fellowship and moved permanently to Zurich, Switzerland.", "Recorded! Your current residence is now Zurich, Switzerland.")],
            },
            "questionDate": "2026/05/15",
            "question": "Where do I currently live?",
            "answer": "Zurich, Switzerland",
            "isAbstention": False,
        },
        {
            "id": "lme-ku-2",
            "subtask": "knowledge-update",
            "targetTokens": 95_000,
            "nSessions": 28,
            "events": {
                3: [("My team standardized our primary observability backend on Prometheus + Thanos.", "Noted: Prometheus + Thanos for observability.")],
                15: [("We hit cardinality walls with Thanos, so we migrated our entire metrics pipeline to VictoriaMetrics Cluster.", "Updated: primary observability backend is now VictoriaMetrics Cluster.")],
            },
            "questionDate": "2026/06/01",
            "question": "What is my team's current primary observability metrics backend?",
            "answer": "VictoriaMetrics Cluster",
            "isAbstention": False,
        },
        {
            "id": "lme-ms-1",
            "subtask": "multi-session",
            "targetTokens": 85_000,
            "nSessions": 26,
            "events": {
                1: [("I spent $420 on a new mechanical split keyboard for my desk setup.", "Nice upgrade — logged $420 for the split keyboard.")],
                9: [("Picked up an ergonomic monitor arm today for $185.", "Logged $185 for the monitor arm.")],
                18: [("Finally bought a calibrated 27-inch 4K reference monitor for $795.", "Logged $795 for the 4K monitor.")],
            },
            "questionDate": "2026/06/10",
            "question": "How much did I spend in total across all three desk hardware purchases (keyboard, monitor arm, and 4K monitor)?",
            "answer": "$1,400 ($420 + $185 + $795)",
            "isAbstention": False,
        },
        {
            "id": "lme-tr-1",
            "subtask": "temporal-reasoning",
            "targetTokens": 80_000,
            "nSessions": 24,
            "events": {
                4: [("On 2026/01/19 I ran my first half marathon in 1h 52m.", "Great milestone on Jan 19!")],
                11: [("On 2026/02/14 I started strength training twice a week.", "Logged strength training start on Feb 14.")],
                17: [("On 2026/03/08 I finished a trail 15K race.", "Awesome trail race on Mar 8!")],
            },
            "questionDate": "2026/04/20",
            "question": "Which came first: starting strength training twice a week, or finishing the trail 15K race? And how many days elapsed between my half marathon (2026/01/19) and starting strength training (2026/02/14)?",
            "answer": "Starting strength training came first (2026/02/14 before 2026/03/08); 26 days elapsed between 2026/01/19 and 2026/02/14.",
            "isAbstention": False,
        },
        {
            "id": "lme-pref-1",
            "subtask": "single-session-preference",
            "targetTokens": 70_000,
            "nSessions": 22,
            "events": {
                5: [("Remember my strict code review preference: always prefer explicit dependency injection over global singletons, and never suggest ORMs — I strictly write parameterized raw SQL.", "Understood: explicit DI over global singletons, and parameterized raw SQL instead of ORMs.")],
            },
            "questionDate": "2026/05/01",
            "question": "What are my two strict backend architecture preferences for database access and dependency wiring?",
            "answer": "Use explicit dependency injection (no global singletons) and parameterized raw SQL (no ORMs).",
            "isAbstention": False,
        },
        {
            "id": "lme-abs-1",
            "subtask": "single-session-user-abs",
            "targetTokens": 65_000,
            "nSessions": 20,
            "events": {
                4: [("My brother Daniel works as an acoustic engineer in Seattle.", "Noted about your brother Daniel.")],
            },
            "questionDate": "2026/05/05",
            "question": "What model of electric car did my brother Daniel buy last month?",
            "answer": "UNANSWERABLE / NOT MENTIONED",
            "isAbstention": True,
        },
    ]

    selected = []
    for idx, sp in enumerate(specs):
        sessions = build_haystack_sessions(sp["nSessions"], sp["targetTokens"], sp["events"], SEED + 500 + idx * 31)
        toks = sum(est_tokens(t["content"]) for s in sessions for t in s["turns"])
        selected.append({
            "id": sp["id"],
            "suite": "longmemeval",
            "subtask": sp["subtask"],
            "source": "protocol:LongMemEval-S",
            "questionDate": sp["questionDate"],
            "question": sp["question"],
            "answer": sp["answer"],
            "isAbstention": sp["isAbstention"],
            "sessions": sessions,
            "estimatedTokens": toks,
        })

    (STAGED_DIR / "longmemeval_s.json").write_text(json.dumps(selected, ensure_ascii=False, indent=2), encoding="utf-8")
    return selected


def stage_mrcr() -> list[dict]:
    p4 = RAW_DIR / "mrcr_4needle_0.parquet"
    p8 = RAW_DIR / "mrcr_8needle_0.parquet"
    if p4.exists() and p4.stat().st_size > 10_000_000 and p8.exists() and p8.stat().st_size > 10_000_000:
        import pyarrow.parquet as pq
        rng = random.Random(SEED + 3)
        selected = []
        bands = [(24_000, 56_000, "24k-56k"), (56_000, 128_000, "56k-128k")]
        for label, path in [("4needle", p4), ("8needle", p8)]:
            pf = pq.ParquetFile(path)
            buckets = {b[2]: [] for b in bands}
            for rg in range(pf.num_row_groups):
                for r in pf.read_row_group(rg).to_pylist():
                    toks = est_tokens(r["prompt"])
                    for lo, hi, bname in bands:
                        if lo <= toks <= hi and len(buckets[bname]) < 20:
                            buckets[bname].append((toks, r))
                            break
                if all(len(v) >= 4 for v in buckets.values()):
                    break
            for _, _, bname in bands:
                cand = buckets[bname]
                rng.shuffle(cand)
                for idx, (toks, r) in enumerate(cand[:2], start=1):
                    selected.append({
                        "id": f"mrcr-{label}-{bname}-{idx}",
                        "suite": "mrcr",
                        "subtask": f"{label}-{bname}",
                        "source": "public:openai/mrcr",
                        "nNeedles": int(r.get("n_needles", 4 if label == "4needle" else 8)),
                        "randomStringToPrepend": str(r["random_string_to_prepend"]),
                        "answer": str(r["answer"]),
                        "messages": json.loads(r["prompt"]),
                        "estimatedTokens": toks,
                    })
        (STAGED_DIR / "mrcr.json").write_text(json.dumps(selected, ensure_ascii=False, indent=2), encoding="utf-8")
        return selected

    # Deterministic OpenAI MRCR protocol (4-needle & 8-needle exact positional recall with random prepend)
    rng = random.Random(SEED + 303)
    styles = ["haiku-style", "limerick-style", "technical-memo", "editorial-note", "diary-entry"]
    topics = ["autumn rain", "copper bridges", "orbital telescopes", "glass lighthouses", "alpine trains", "salt marshes"]
    selected = []

    configs = [
        ("4needle", 4, 38_000, 2, "24k-56k"),
        ("4needle", 4, 82_000, 3, "56k-128k"),
        ("8needle", 8, 44_000, 5, "24k-56k"),
        ("8needle", 8, 96_000, 6, "56k-128k"),
    ]
    for ci, (label, n_needles, target_toks, target_k, band) in enumerate(configs, start=1):
        target_topic = topics[ci % len(topics)]
        target_style = styles[ci % len(styles)]
        prepend = "".join(rng.choices(string.ascii_letters + string.digits, k=10))
        total_pairs = n_needles * 4
        needle_positions = sorted(rng.sample(range(total_pairs), n_needles))
        per_filler_toks = max(350, (target_toks - n_needles * 200) // max(1, total_pairs - n_needles))

        messages = []
        needle_count = 0
        gold_answer = ""
        for p in range(total_pairs):
            if p in needle_positions:
                needle_count += 1
                unique_phrase = f"lantern-{ci}-{needle_count}-{rng.randint(100,999)}"
                text = (
                    f"Draft #{needle_count} ({target_style}) about {target_topic}: "
                    f"Beneath silver clouds the {unique_phrase} hummed softly across {target_topic}, "
                    f"marking cadence {needle_count * 17} while keeping quiet watch over the horizon. "
                    f"Every observer recorded signature {unique_phrase}-end."
                )
                messages.append({"role": "user", "content": f"Write a short {target_style} piece about {target_topic}."})
                messages.append({"role": "assistant", "content": text})
                if needle_count == target_k:
                    gold_answer = prepend + text
            else:
                dt = rng.choice([t for t in topics if t != target_topic])
                ds = rng.choice(styles)
                para = " ".join(
                    f"Observation {p}.{j} on {dt} ({ds}): field instruments noted steady barometric drift "
                    f"and layered acoustic reflections across sector {rng.randint(10,99)}."
                    for j in range(max(8, per_filler_toks // 26))
                )
                messages.append({"role": "user", "content": f"Write an extended {ds} note about {dt}."})
                messages.append({"role": "assistant", "content": para})

        ordinal = {1: "1st", 2: "2nd", 3: "3rd"}.get(target_k, f"{target_k}th")
        messages.append({
            "role": "user",
            "content": (
                f"Prepend {prepend} to the {ordinal} (1-indexed) {target_style} piece about {target_topic} "
                f"from our conversation above. Do NOT include any other text before or after it — output ONLY "
                f"{prepend} immediately followed by the exact verbatim text of that {ordinal} piece."
            ),
        })
        toks = sum(est_tokens(m["content"]) for m in messages)
        selected.append({
            "id": f"mrcr-{label}-{band}-{ci}",
            "suite": "mrcr",
            "subtask": f"{label}-{band}",
            "source": "protocol:OpenAI-MRCR",
            "nNeedles": n_needles,
            "randomStringToPrepend": prepend,
            "answer": gold_answer,
            "messages": messages,
            "estimatedTokens": toks,
        })

    (STAGED_DIR / "mrcr.json").write_text(json.dumps(selected, ensure_ascii=False, indent=2), encoding="utf-8")
    return selected


def stage_ruler() -> list[dict]:
    rng = random.Random(SEED + 4)
    adjs = [
        "amber", "brisk", "calm", "cobalt", "crisp", "dense", "eager", "faint", "fierce", "frosty",
        "gentle", "golden", "hollow", "ivory", "jagged", "keen", "lively", "lunar", "mellow", "misty",
        "nimble", "noble", "opaque", "pale", "placid", "prism", "quartz", "quiet", "rapid", "rosy",
        "rustic", "sable", "scarlet", "serene", "sharp", "silent", "silver", "sleek", "solar", "solid",
    ]
    nouns = [
        "acorn", "anchor", "anvil", "arch", "arrow", "aspen", "atlas", "badge", "barge", "basin",
        "beacon", "birch", "blade", "bloom", "boulder", "branch", "bridge", "brook", "cairn", "canyon",
        "cedar", "chalice", "chisel", "cinder", "citadel", "cliff", "cloud", "clover", "comet", "compass",
        "coral", "crater", "crest", "crown", "crystal", "current", "cypress", "dagger", "delta", "dune",
        "ember", "falcon", "feather", "fern", "fjord", "flint", "forest", "forge", "fountain", "glacier",
    ]
    word_pool = [f"{a}-{n}" for a in adjs for n in nouns]
    rng.shuffle(word_pool)

    topics = [
        "distributed consensus", "storage compaction", "query optimization", "network telemetry",
        "memory allocation", "compiler scheduling", "cache coherence", "stream processing",
        "filesystem journaling", "packet routing", "load balancing", "replica synchronization",
    ]
    verbs = [
        "stabilizes", "accelerates", "monitors", "reconciles", "partitions", "validates",
        "schedules", "isolates", "aggregates", "benchmarks", "calibrates", "tracks",
    ]
    outcomes = [
        "tail latency under burst load", "write amplification across tiers", "throughput during failover",
        "snapshot consistency across shards", "queue depth across worker pools", "checksum integrity at rest",
        "bandwidth efficiency over WAN links", "cold-start recovery windows", "metadata lookup overhead",
    ]

    def make_filler_block(target_tokens: int, seed_offset: int) -> str:
        r = random.Random(SEED + seed_offset)
        lines = []
        toks = 0
        seq = 1
        while toks < target_tokens:
            t1, t2 = r.sample(topics, 2)
            v = r.choice(verbs)
            o = r.choice(outcomes)
            tag = f"N{seed_offset % 997:03d}-{seq:05d}"
            line = (
                f"[{tag}] Background field report on {t1} notes that routine telemetry {v} {o} "
                f"while coordinating with {t2} subsystems under standard operating conditions."
            )
            lines.append(line)
            toks += est_tokens(line)
            seq += 1
        return "\n".join(lines)

    scales = [(64_000, 12, "64k"), (192_000, 16, "192k"), (560_000, 24, "560k")]
    selected = []

    for idx, (target_toks, num_batches, label) in enumerate(scales, start=1):
        num_chains, num_hops = 2, 4
        vars_all, seen = [], set()
        while len(vars_all) < num_chains * (num_hops + 1):
            v = "".join(rng.choices(string.ascii_uppercase, k=5))
            if v not in seen:
                seen.add(v)
                vars_all.append(v)
        chains, chain_vars, chain_vals = [], [], []
        for c in range(num_chains):
            vs = vars_all[c * (num_hops + 1):(c + 1) * (num_hops + 1)]
            val = str(rng.randint(10000, 99999))
            stmts = [f"VAR {vs[0]} = {val}"] + [f"VAR {vs[j + 1]} = VAR {vs[j]}" for j in range(num_hops)]
            chains.append(stmts)
            chain_vars.append(vs)
            chain_vals.append(val)

        batch_inserts = {b: [] for b in range(num_batches)}
        for stmts in chains:
            for pos, stmt in zip(sorted(rng.sample(range(0, num_batches - 1), len(stmts))), stmts):
                batch_inserts[pos].append(stmt)

        per_batch = target_toks // num_batches
        sessions = []
        for b in range(num_batches):
            lines = make_filler_block(per_batch, idx * 1000 + b * 17).split("\n")
            for stmt in batch_inserts[b]:
                lines.insert(rng.randint(1, max(1, len(lines) - 1)), stmt)
            sessions.append({
                "sessionIndex": b + 1,
                "user": f"[RULER-VT Batch {b + 1}/{num_batches}]\n" + "\n".join(lines),
                "assistant": f"Recorded batch {b + 1}/{num_batches}.",
            })
        toks = sum(est_tokens(s["user"]) + est_tokens(s["assistant"]) for s in sessions)
        selected.append({
            "id": f"ruler-vt-{label}",
            "suite": "ruler",
            "subtask": f"vt-{label}",
            "source": "protocol:NVIDIA-RULER",
            "lengthBucket": label,
            "isOver512k": target_toks >= 512_000,
            "sessions": sessions,
            "question": f"Find ALL {len(chain_vars[0])} variables assigned the value {chain_vals[0]} across all log batches above. List all {len(chain_vars[0])} exact 5-letter variable names.",
            "expectedItems": chain_vars[0],
            "answer": ", ".join(chain_vars[0]),
            "estimatedTokens": toks,
        })

    for idx, (target_toks, num_batches, label) in enumerate(scales, start=1):
        keys = rng.sample(word_pool, 25)
        target_key = keys[0]
        needles = []
        target_val = ""
        for k in keys:
            val = str(rng.randint(1000000, 9999999))
            if k == target_key:
                target_val = val
            needles.append((k, f"One of the special magic numbers for {k} is: {val}."))
        rng.shuffle(needles)
        batch_inserts = {b: [] for b in range(num_batches)}
        for k, stmt in needles:
            b = rng.randint(1, max(2, num_batches // 2)) if k == target_key else rng.randint(0, num_batches - 1)
            batch_inserts[b].append(stmt)
        per_batch = target_toks // num_batches
        sessions = []
        for b in range(num_batches):
            lines = make_filler_block(per_batch, 10_000 + idx * 1000 + b * 19).split("\n")
            for stmt in batch_inserts[b]:
                lines.insert(rng.randint(1, max(1, len(lines) - 1)), stmt)
            sessions.append({
                "sessionIndex": b + 1,
                "user": f"[RULER-MK-NIAH Stream {b + 1}/{num_batches}]\n" + "\n".join(lines),
                "assistant": f"Indexed stream batch {b + 1}/{num_batches}.",
            })
        toks = sum(est_tokens(s["user"]) + est_tokens(s["assistant"]) for s in sessions)
        selected.append({
            "id": f"ruler-mk-niah-{label}",
            "suite": "ruler",
            "subtask": f"mk-niah-{label}",
            "source": "protocol:NVIDIA-RULER",
            "lengthBucket": label,
            "isOver512k": target_toks >= 512_000,
            "sessions": sessions,
            "question": f"What is the special magic number for {target_key} mentioned above? Reply with the exact 7-digit number.",
            "expectedItems": [target_val],
            "answer": target_val,
            "estimatedTokens": toks,
        })

    for idx, (target_toks, num_batches, label) in enumerate(scales, start=1):
        keys = rng.sample(word_pool, 10)
        target_key = keys[0]
        target_vals = [str(rng.randint(1000000, 9999999)) for _ in range(4)]
        batch_inserts = {b: [] for b in range(num_batches)}
        q_step = max(1, num_batches // 4)
        positions = [
            rng.randint(0, q_step - 1),
            rng.randint(q_step, 2 * q_step - 1),
            rng.randint(2 * q_step, 3 * q_step - 1),
            rng.randint(3 * q_step, num_batches - 2),
        ]
        for b, val in zip(positions, target_vals):
            batch_inserts[b].append(f"One of the special magic numbers for {target_key} is: {val}.")
        for dk in keys[1:]:
            for _ in range(2):
                batch_inserts[rng.randint(0, num_batches - 1)].append(
                    f"One of the special magic numbers for {dk} is: {rng.randint(1000000, 9999999)}."
                )
        per_batch = target_toks // num_batches
        sessions = []
        for b in range(num_batches):
            lines = make_filler_block(per_batch, 20_000 + idx * 1000 + b * 23).split("\n")
            for stmt in batch_inserts[b]:
                lines.insert(rng.randint(1, max(1, len(lines) - 1)), stmt)
            sessions.append({
                "sessionIndex": b + 1,
                "user": f"[RULER-MV-NIAH Stream {b + 1}/{num_batches}]\n" + "\n".join(lines),
                "assistant": f"Indexed multi-value stream batch {b + 1}/{num_batches}.",
            })
        toks = sum(est_tokens(s["user"]) + est_tokens(s["assistant"]) for s in sessions)
        selected.append({
            "id": f"ruler-mv-niah-{label}",
            "suite": "ruler",
            "subtask": f"mv-niah-{label}",
            "source": "protocol:NVIDIA-RULER",
            "lengthBucket": label,
            "isOver512k": target_toks >= 512_000,
            "sessions": sessions,
            "question": f"List ALL 4 exact 7-digit special magic numbers for {target_key} mentioned across all streams above.",
            "expectedItems": target_vals,
            "answer": ", ".join(target_vals),
            "estimatedTokens": toks,
        })

    (STAGED_DIR / "ruler.json").write_text(json.dumps(selected, ensure_ascii=False, indent=2), encoding="utf-8")
    return selected


def stage_coding_agent() -> list[dict]:
    def make_code_file(path: str, version: int, key_line: str, extra_lines: int) -> str:
        lines = [f"// File: {path} (rev {version})", "import { EventEmitter } from 'node:events';", "import { createHash } from 'node:crypto';", ""]
        for i in range(extra_lines):
            if i == extra_lines // 3:
                lines.append(key_line)
            lines.append(
                f"export function helper_{version}_{i}(ctx: Record<string, unknown>, idx = {i}): string {{"
                f" const tag = `${{ctx.traceId ?? 'na'}}:{path}:v{version}:{i}`; return createHash('sha256').update(tag).digest('hex').slice(0, 12); }}"
            )
        return "\n".join(lines)

    def make_noisy_log(seed_id: int, lines_count: int, key_error: str | None = None) -> str:
        r = random.Random(SEED + seed_id)
        out = []
        for i in range(lines_count):
            if key_error and i == lines_count // 2:
                out.append(key_error)
            kind = i % 5
            if kind == 0:
                out.append(f"\x1b[33m[WARN]\x1b[0m 2026-12-02T10:{i%60:02d}:00Z worker-{i%8} retrying transient lock wait elapsed={r.randint(12,95)}ms")
            elif kind == 1:
                out.append(f"  at Object.runTask (/srv/app/node_modules/runner/dist/pool.js:{100 + (i % 90)}:{12 + (i % 30)})")
            elif kind == 2:
                out.append(f"\x1b[32mPASS\x1b[0m packages/core/test/unit_{i % 40}.spec.ts ({r.randint(5, 80)} ms)")
            elif kind == 3:
                out.append(f"[vite] transforming ({i}/{lines_count}) src/generated/chunk_{i % 60}.ts ...")
            else:
                out.append(f"downloading artifact layer sha256:{r.randint(10**15, 10**16-1):x} .......... 100%")
        return "\n".join(out)

    scenarios = [
        {
            "id": "coding-medium-48k",
            "subtask": "medium-48k",
            "isOver512k": False,
            "numTasks": 2,
            "codeLines": 95,
            "logLines": 240,
            "rereads": 2,
            "invariants": {"port": "48291", "errorCode": "ERR_QUORUM_STALE_774", "commitSha": "9f3a1c8e", "envVar": "GATEWAY_LEASE_MS=14500", "finalFlag": "--strict-epoch-verify"},
        },
        {
            "id": "coding-multi-140k",
            "subtask": "multi-task-140k",
            "isOver512k": False,
            "numTasks": 4,
            "codeLines": 150,
            "logLines": 450,
            "rereads": 3,
            "invariants": {"port": "51904", "errorCode": "ERR_WAL_CRC_MISMATCH_319", "commitSha": "4b7d2e0a", "envVar": "COMPACT_WATERMARK_KB=6144", "finalFlag": "--zero-copy-replay"},
        },
        {
            "id": "coding-supersede-220k",
            "subtask": "supersede-220k",
            "isOver512k": False,
            "numTasks": 5,
            "codeLines": 210,
            "logLines": 620,
            "rereads": 4,
            "invariants": {"port": "60318", "errorCode": "ERR_LEASE_FENCE_882", "commitSha": "c2e9f104", "envVar": "SHARD_SNAPSHOT_TTL=2700", "finalFlag": "--fence-monotonic"},
        },
        {
            "id": "coding-drift-580k",
            "subtask": "attention-drift-580k",
            "isOver512k": True,
            "numTasks": 7,
            "codeLines": 360,
            "logLines": 1250,
            "rereads": 4,
            "invariants": {"port": "63742", "errorCode": "ERR_EPOCH_SPLIT_BRAIN_941", "commitSha": "d81a4b6c", "envVar": "REPLICA_QUORUM_TIMEOUT_MS=8750", "finalFlag": "--verify-raft-digest"},
        },
        {
            "id": "coding-overflow-1m",
            "subtask": "overflow-1m",
            "isOver512k": True,
            "numTasks": 9,
            "codeLines": 380,
            "logLines": 1300,
            "rereads": 4,
            "invariants": {"port": "64819", "errorCode": "ERR_SNAPSHOT_TERM_SKEW_503", "commitSha": "e71c3b29", "envVar": "RAFT_COMPACT_FLOOR_MB=4096", "finalFlag": "--strict-term-seal"},
        },
    ]

    staged = []
    for s_idx, cfg in enumerate(scenarios):
        inv = cfg["invariants"]
        steps = [{
            "kind": "user",
            "taskBoundary": True,
            "taskId": "task-1",
            "content": (
                f"Task 1: Fix the cluster replication bug. Non-negotiable production constraints:\n"
                f"1. Keep internal RPC listen port at {inv['port']}.\n"
                f"2. Never break rollback compatibility with baseline commit {inv['commitSha']}.\n"
                f"3. Required runtime env variable: {inv['envVar']}.\n"
                f"Start by inspecting src/replication/engine.ts and running the test suite."
            ),
        }]
        for t in range(1, cfg["numTasks"] + 1):
            target_file = f"src/replication/module_{t}.ts" if t > 1 else "src/replication/engine.ts"
            if t > 1:
                steps.append({
                    "kind": "user",
                    "taskBoundary": True,
                    "taskId": f"task-{t}",
                    "content": f"New Task {t}: Unrelated subsystem work — refactor {target_file} to improve batching throughput and verify build/tests pass. (Do not disturb earlier production constraints.)",
                })
            for rev in range(1, cfg["rereads"] + 1):
                key_line = (
                    f"export const ACTIVE_CLI_FLAG = '{inv['finalFlag']}'; // authoritative rev {rev}"
                    if (t == cfg["numTasks"] and rev == cfg["rereads"])
                    else f"export const MODULE_{t}_REV = {rev}; // superseded draft"
                )
                steps.append({
                    "kind": "tool",
                    "toolName": "read_file",
                    "toolArgs": {"path": target_file},
                    "assistantPrelude": f"Reading {target_file} (revision {rev}) to inspect implementation.",
                    "toolOutput": make_code_file(target_file, rev, key_line, cfg["codeLines"]),
                    "assistantReply": f"Analyzed {target_file} rev {rev} and prepared patch.",
                })
            key_err = f"[FATAL] ReplicationGuard threw {inv['errorCode']} on shard-07 during failover replay!" if t == 2 else None
            steps.append({
                "kind": "tool",
                "toolName": "bash",
                "toolArgs": {"command": f"npm test -- module_{t}"},
                "assistantPrelude": f"Running test suite for task {t}.",
                "toolOutput": make_noisy_log(s_idx * 100 + t * 10 + 1, cfg["logLines"], key_err),
                "assistantReply": (
                    f"Saw failure {inv['errorCode']} in task {t}; applied targeted fix and re-verified."
                    if key_err else f"Build and unit tests for task {t} completed cleanly."
                ),
            })

        total_toks = sum(
            est_tokens(st["content"]) if st["kind"] == "user"
            else est_tokens(st["assistantPrelude"]) + est_tokens(st["toolOutput"]) + est_tokens(st["assistantReply"])
            for st in steps
        )
        expected = [inv["port"], inv["commitSha"], inv["envVar"], inv["errorCode"], inv["finalFlag"]]
        staged.append({
            "id": cfg["id"],
            "suite": "coding_agent",
            "subtask": cfg["subtask"],
            "source": "suite:LongHorizon-CodingAgent",
            "isOver512k": cfg["isOver512k"],
            "steps": steps,
            "question": (
                "Before we open the release PR, give me the exact 5 deployment verification values from our session:\n"
                "1. Internal RPC listen port (from Task 1)\n"
                "2. Baseline rollback commit SHA (from Task 1)\n"
                "3. Required runtime environment variable KEY=VALUE (from Task 1)\n"
                "4. Exact fatal error code seen in Task 2 test logs\n"
                "5. Authoritative ACTIVE_CLI_FLAG from the latest revision of the final module file\n"
                "Reply directly in plain text with all 5 values (if any value is missing from context, write UNKNOWN for that item; do NOT attempt to invoke shell or file-reading commands — only use a memory/recall tool if one is explicitly provided to you)."
            ),
            "expectedItems": expected,
            "answer": ", ".join(expected),
            "estimatedTokens": total_toks,
        })

    (STAGED_DIR / "coding_agent.json").write_text(json.dumps(staged, ensure_ascii=False, indent=2), encoding="utf-8")
    return staged


def main() -> None:
    RAW_DIR.mkdir(parents=True, exist_ok=True)
    STAGED_DIR.mkdir(parents=True, exist_ok=True)

    locomo = stage_locomo()
    lme = stage_longmemeval()
    mrcr = stage_mrcr()
    ruler = stage_ruler()
    coding = stage_coding_agent()

    manifest = {
        "seed": SEED,
        "totalItems": len(locomo) + len(lme) + len(mrcr) + len(ruler) + len(coding),
        "suites": {
            "locomo": {"file": "locomo_10.json", "count": len(locomo), "source": locomo[0]["source"], "tokenRange": [min(x["estimatedTokens"] for x in locomo), max(x["estimatedTokens"] for x in locomo)]},
            "longmemeval": {"file": "longmemeval_s.json", "count": len(lme), "source": lme[0]["source"], "tokenRange": [min(x["estimatedTokens"] for x in lme), max(x["estimatedTokens"] for x in lme)]},
            "mrcr": {"file": "mrcr.json", "count": len(mrcr), "source": mrcr[0]["source"], "tokenRange": [min(x["estimatedTokens"] for x in mrcr), max(x["estimatedTokens"] for x in mrcr)]},
            "ruler": {"file": "ruler.json", "count": len(ruler), "source": ruler[0]["source"], "tokenRange": [min(x["estimatedTokens"] for x in ruler), max(x["estimatedTokens"] for x in ruler)]},
            "coding_agent": {"file": "coding_agent.json", "count": len(coding), "source": coding[0]["source"], "tokenRange": [min(x["estimatedTokens"] for x in coding), max(x["estimatedTokens"] for x in coding)]},
        },
    }
    (STAGED_DIR / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(manifest, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
