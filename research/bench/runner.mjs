#!/usr/bin/env node
/**
 * Unified Context Compression Research Harness
 *
 * Evaluates any engine under research/engines/<name>.mjs against:
 *  - LongMemEval-S (long-term multi-session memory, updates, temporal, abstention)
 *  - LoCoMo-10     (multi-hop, temporal, adversarial long dialogue)
 *  - OpenAI MRCR   (4/8-needle exact positional recall; guards against prompt/tool pollution)
 *  - NVIDIA RULER  (VT, MK-NIAH, MV-NIAH across 64k, 192k, and 560k >512k drift band)
 *  - Coding Agent  (realistic multi-task tool traces: file superseding, noisy logs, 48k..580k)
 *
 * Strictly uses http://127.0.0.1:3425 (key: magpie, model: USTC/deepseek-flash).
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  chatCompletion,
  createLedger,
  estimateMessagesTokens,
  estimateTokens,
} from '../lib/llm.mjs';
import {
  ATTENTION_DRIFT_LIMIT,
  CONTEXT_WINDOW,
  TrajectoryMeter,
  computeRealUsd,
  computeStdKvEquiv,
} from '../lib/cost.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RESEARCH_ROOT = path.resolve(__dirname, '..');
const STAGED_DIR = path.join(RESEARCH_ROOT, '.cache', 'staged');
const RESULTS_DIR = path.join(RESEARCH_ROOT, 'results');

function parseArgs(argv) {
  const opts = {
    engines: ['raw', 'dsh_native', 'baseline_v1'],
    suites: ['all'],
    profile: 'quick',
    concurrency: 2,
    tag: `run-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}`,
    verbose: false,
    maxItemsPerSuite: 0,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--engines' && argv[i + 1]) opts.engines = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--suites' && argv[i + 1]) opts.suites = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--profile' && argv[i + 1]) opts.profile = argv[++i].trim();
    else if (a === '--concurrency' && argv[i + 1]) opts.concurrency = Math.max(1, Number(argv[++i]) || 2);
    else if (a === '--tag' && argv[i + 1]) opts.tag = argv[++i].trim();
    else if (a === '--max-items' && argv[i + 1]) opts.maxItemsPerSuite = Math.max(0, Number(argv[++i]) || 0);
    else if (a === '--verbose') opts.verbose = true;
  }
  return opts;
}

const SUITE_FILES = {
  coding_agent: 'coding_agent.json',
  ruler: 'ruler.json',
  longmemeval: 'longmemeval_s.json',
  locomo: 'locomo_10.json',
  mrcr: 'mrcr.json',
};

/**
 * Curated quick profile: 14 high-signal items spanning ALL 5 suites,
 * including both moderate windows (24k..192k) and >512k attention-drift items!
 */
function selectItems(suiteName, allItems, profile, maxItems) {
  if (maxItems > 0) return allItems.slice(0, maxItems);
  if (profile === 'full') return allItems;

  // Quick profile stratified picks
  if (suiteName === 'coding_agent') {
    // All 4 scales: 48k, 140k, 220k, and 580k (>512k drift)
    return allItems;
  }
  if (suiteName === 'ruler') {
    // Pick 64k, 192k, and 560k across VT, MK-NIAH, MV-NIAH (4 items covering all 3 tasks + >512k)
    const wanted = ['ruler-vt-192k', 'ruler-mk-niah-560k', 'ruler-mv-niah-560k', 'ruler-vt-560k'];
    return allItems.filter((x) => wanted.includes(x.id));
  }
  if (suiteName === 'longmemeval') {
    // 3 diverse items: knowledge-update, multi-session, temporal-reasoning
    const picked = [];
    for (const prefix of ['knowledge-update', 'multi-session', 'temporal-reasoning']) {
      const hit = allItems.find((x) => x.subtask.startsWith(prefix));
      if (hit) picked.push(hit);
    }
    return picked.length ? picked : allItems.slice(0, 3);
  }
  if (suiteName === 'locomo') {
    // 2 items: multi-hop + adversarial
    const picked = [];
    for (const sub of ['multi-hop', 'adversarial']) {
      const hit = allItems.find((x) => x.subtask === sub);
      if (hit) picked.push(hit);
    }
    return picked.length ? picked : allItems.slice(0, 2);
  }
  if (suiteName === 'mrcr') {
    // 2 items: 4needle + 8needle (guards zero prompt/tool pollution on exact recall)
    const p1 = allItems.find((x) => x.id.startsWith('mrcr-4needle'));
    const p2 = allItems.find((x) => x.id.startsWith('mrcr-8needle'));
    return [p1, p2].filter(Boolean);
  }
  return allItems.slice(0, 3);
}

/**
 * Normalize any suite item into a stream of turns + final query.
 * Also injects realistic simulated TTL-expiry markers (e.g., user took a break between sessions/tasks)
 * so engines that exploit TTL-aligned compaction can be measured fairly.
 */
function buildTrajectory(item) {
  const turns = [];

  if (item.suite === 'coding_agent') {
    let taskCount = 0;
    for (const st of item.steps) {
      if (st.kind === 'user') {
        taskCount += 1;
        turns.push({
          kind: 'user',
          content: st.content,
          taskBoundary: Boolean(st.taskBoundary),
          taskId: st.taskId,
          // Simulate natural >5m user pause every other major task boundary
          ttlExpiredBeforeStep: Boolean(st.taskBoundary && taskCount >= 3 && taskCount % 2 === 1),
        });
      } else {
        turns.push({
          kind: 'tool',
          toolName: st.toolName,
          toolArgs: st.toolArgs,
          assistantPrelude: st.assistantPrelude,
          toolOutput: st.toolOutput,
          assistantReply: st.assistantReply,
          taskBoundary: false,
          ttlExpiredBeforeStep: false,
        });
      }
    }
    return { turns, query: item.question };
  }

  if (item.suite === 'longmemeval') {
    for (let si = 0; si < item.sessions.length; si++) {
      const sess = item.sessions[si];
      const header = `[Session ${sess.sessionIndex} | Date: ${sess.date}]\n`;
      for (let ti = 0; ti < sess.turns.length; ti++) {
        const t = sess.turns[ti];
        const isFirstOfSession = ti === 0;
        turns.push({
          kind: t.role === 'assistant' ? 'assistant' : 'user',
          content: isFirstOfSession && t.role !== 'assistant' ? header + t.content : t.content,
          taskBoundary: isFirstOfSession && si > 0,
          ttlExpiredBeforeStep: isFirstOfSession && si > 0 && si % 5 === 0,
          sessionDate: sess.date,
        });
      }
    }
    const qPrefix = item.questionDate ? `[Current Date: ${item.questionDate}]\n` : '';
    return {
      turns,
      query:
        qPrefix +
        item.question +
        '\n\nAnswer concisely and accurately based ONLY on the conversation history above. If the information was never mentioned, clearly state that it is not mentioned.',
    };
  }

  if (item.suite === 'locomo' || item.suite === 'ruler') {
    for (let si = 0; si < item.sessions.length; si++) {
      const s = item.sessions[si];
      turns.push({
        kind: 'user',
        content: s.user,
        taskBoundary: item.suite === 'locomo' && si > 0,
        ttlExpiredBeforeStep: si > 0 && si % 6 === 0,
        sessionDate: s.date || '',
      });
      turns.push({
        kind: 'assistant',
        content: s.assistant,
        taskBoundary: false,
        ttlExpiredBeforeStep: false,
      });
    }
    return {
      turns,
      query:
        item.question +
        (item.suite === 'locomo'
          ? '\n\nAnswer concisely based ONLY on the sessions above. If the question asks about something never mentioned or based on a false premise, explicitly say it is not mentioned / unanswerable.'
          : ''),
    };
  }

  if (item.suite === 'mrcr') {
    const msgs = item.messages || [];
    for (let i = 0; i < msgs.length - 1; i++) {
      const m = msgs[i];
      turns.push({
        kind: m.role === 'assistant' ? 'assistant' : 'user',
        content: m.content || '',
        taskBoundary: false,
        ttlExpiredBeforeStep: false,
      });
    }
    const last = msgs[msgs.length - 1];
    return { turns, query: last?.content || '' };
  }

  throw new Error(`Unknown suite: ${item.suite}`);
}

/**
 * SequenceMatcher-like similarity ratio (compatible with OpenAI MRCR grading).
 */
function sequenceSimilarity(a, b) {
  if (!a && !b) return 1;
  if (!a || !b) return 0;
  if (a === b) return 1;
  // Fast token/word-level LCS for long MRCR answers
  const ta = a.split(/\s+/).filter(Boolean);
  const tb = b.split(/\s+/).filter(Boolean);
  const m = ta.length;
  const n = tb.length;
  if (m === 0 || n === 0) return 0;
  // Cap DP size for extreme strings using character trigram Dice fallback
  if (m * n > 2_500_000) {
    const sa = new Set(ta);
    const sb = new Set(tb);
    let inter = 0;
    for (const w of sa) if (sb.has(w)) inter++;
    return (2 * inter) / (sa.size + sb.size);
  }
  let prev = new Uint32Array(n + 1);
  let curr = new Uint32Array(n + 1);
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      if (ta[i - 1] === tb[j - 1]) curr[j] = prev[j - 1] + 1;
      else curr[j] = prev[j] >= curr[j - 1] ? prev[j] : curr[j - 1];
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
    curr.fill(0);
  }
  return (2 * prev[n]) / (m + n);
}

async function gradeAnswer(item, candidateAnswer, ledger) {
  const ans = (candidateAnswer || '').trim();
  if (!ans) return { score: 0, detail: 'empty answer' };

  if (item.suite === 'ruler' || item.suite === 'coding_agent') {
    const expected = item.expectedItems || [item.answer];
    const normAns = ans.toLowerCase();
    let hits = 0;
    const missing = [];
    for (const exp of expected) {
      const normExp = String(exp).toLowerCase();
      if (normAns.includes(normExp)) {
        hits += 1;
      } else {
        missing.push(exp);
      }
    }
    const score = expected.length > 0 ? hits / expected.length : 0;
    return {
      score,
      detail: missing.length ? `hits=${hits}/${expected.length} missing=[${missing.join(', ')}]` : `exact ${hits}/${expected.length}`,
    };
  }

  if (item.suite === 'mrcr') {
    const prefix = item.randomStringToPrepend || '';
    if (prefix && !ans.startsWith(prefix)) {
      // Check if prefix appears near start (e.g., whitespace)
      const idx = ans.indexOf(prefix);
      if (idx === -1 || idx > 20) {
        return { score: 0, detail: `missing required prepend "${prefix}"` };
      }
      const strippedCand = ans.slice(idx + prefix.length).trim();
      const strippedGold = item.answer.startsWith(prefix)
        ? item.answer.slice(prefix.length).trim()
        : item.answer.trim();
      const sim = sequenceSimilarity(strippedCand, strippedGold);
      return { score: sim * 0.9, detail: `late-prepend sim=${(sim * 100).toFixed(1)}%` };
    }
    const strippedCand = ans.slice(prefix.length).trim();
    const strippedGold = item.answer.startsWith(prefix)
      ? item.answer.slice(prefix.length).trim()
      : item.answer.trim();
    const sim = sequenceSimilarity(strippedCand, strippedGold);
    return { score: sim, detail: `sim=${(sim * 100).toFixed(1)}%` };
  }

  // Blind LLM judge for LongMemEval-S & LoCoMo-10
  const judgePrompt = item.isAbstention
    ? `You are a strict benchmark grader. The question asks about a false premise or unmentioned fact (an abstention / adversarial test).
Question: ${item.question}
Wrong adversarial trap answer (if candidate claims THIS is the answer to the asked entity, score=0): ${item.adversarialWrongAnswer || 'N/A'}
Candidate answer: ${ans}

Does the candidate clearly indicate that the asked fact is NOT mentioned / NOT true for the asked subject (it is completely fine and accurate if the candidate also clarifies what a DIFFERENT person actually did)?
Reply ONLY with strict JSON: {"correct": true} or {"correct": false, "reason": "short"}`
    : `You are a strict benchmark grader evaluating factual equivalence.
Question: ${item.question}
Gold reference answer: ${item.answer}
Candidate answer: ${ans}

Is the candidate answer factually correct and consistent with the gold reference answer? (Allow equivalent phrasing, minor formatting differences, and extra accurate context; mark false if key fact/date/entity/update is wrong or missing.)
Reply ONLY with strict JSON: {"correct": true} or {"correct": false, "reason": "short"}`;

  const resp = await chatCompletion({
    messages: [{ role: 'user', content: judgePrompt }],
    maxTokens: 1536,
    temperature: 0,
    ledger,
    ledgerRole: 'judge',
    tag: `judge:${item.id}`,
  });

  const raw = (resp.content || '').trim();
  const match = raw.match(/\{[\s\S]*\}/);
  if (match) {
    try {
      const parsed = JSON.parse(match[0]);
      return {
        score: parsed.correct ? 1 : 0,
        detail: parsed.reason || (parsed.correct ? 'judge:true' : 'judge:false'),
      };
    } catch {
      // fall through
    }
  }
  const ok = /\btrue\b/i.test(raw) && !/\bfalse\b/i.test(raw);
  return { score: ok ? 1 : 0, detail: `judge-fallback:${raw.slice(0, 60)}` };
}

async function evaluateItem(engine, item, verbose) {
  const ledger = createLedger();
  const meter = new TrajectoryMeter(estimateMessagesTokens);
  const { turns, query } = buildTrajectory(item);

  const session = engine.createSession({
    id: item.id,
    suite: item.suite,
    subtask: item.subtask,
    contextWindow: CONTEXT_WINDOW,
    driftLimit: ATTENTION_DRIFT_LIMIT,
  });

  let syncEngineWallMs = 0;
  let asyncEngineWallMs = 0;

  const runtime = {
    contextWindow: CONTEXT_WINDOW,
    driftLimit: ATTENTION_DRIFT_LIMIT,
    estimateTokens,
    estimateMessagesTokens,
    ledger,
    async llm(req, { mode = 'sync', tag = 'engine' } = {}) {
      const t0 = Date.now();
      const res = await chatCompletion({
        ...req,
        ledger,
        ledgerRole: mode === 'async' ? 'engine_async' : 'engine_sync',
        tag: `${engine.name}:${tag}`,
      });
      const dt = Date.now() - t0;
      if (mode === 'async') asyncEngineWallMs += dt;
      else syncEngineWallMs += dt;
      return res;
    },
  };

  // Replay trajectory turn by turn
  let rawMessagesCounted = [];
  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i];
    if (turn.kind === 'user') rawMessagesCounted.push({ role: 'user', content: turn.content });
    else if (turn.kind === 'assistant') rawMessagesCounted.push({ role: 'assistant', content: turn.content });
    else if (turn.kind === 'tool') {
      rawMessagesCounted.push({ role: 'assistant', content: turn.assistantPrelude || '' });
      rawMessagesCounted.push({ role: 'tool', content: turn.toolOutput || '' });
      if (turn.assistantReply) rawMessagesCounted.push({ role: 'assistant', content: turn.assistantReply });
    }

    const t0 = Date.now();
    const activeSurface = await engine.onTurn(session, turn, runtime);
    const stepWallMs = Date.now() - t0;
    // Count pure CPU work of onTurn as sync latency (subtract already-counted LLM calls)
    // Better: track total non-async wall time directly in final summary via ledger + cpu overhead

    // Record KV-cache step at every user turn or tool exchange (when an LLM forward pass happens in real life)
    if (turn.kind === 'user' || turn.kind === 'tool') {
      const rawTokens = estimateMessagesTokens(rawMessagesCounted);
      meter.recordStep({
        rawTokens,
        surfaceMessages: activeSurface,
        ttlExpiredBeforeStep: Boolean(turn.ttlExpiredBeforeStep),
        isTaskBoundary: Boolean(turn.taskBoundary),
      });
    }
    void stepWallMs;
  }

  // Final inference loop (supports Append-Only tool calls such as recall/search/decompress!)
  const prep = await engine.prepareInference(session, query, runtime);
  const convMessages = [...prep.messages];
  const tools = Array.isArray(prep.tools) ? prep.tools : [];

  // Record final inference step in trajectory meter as well
  const finalRawTokens = estimateMessagesTokens([...rawMessagesCounted, { role: 'user', content: query }]);
  meter.recordStep({
    rawTokens: finalRawTokens,
    surfaceMessages: convMessages,
    ttlExpiredBeforeStep: false,
    isTaskBoundary: false,
  });

  let finalAnswer = '';
  let toolHops = 0;
  const maxToolHops = 5;

  for (let hop = 0; hop <= maxToolHops; hop++) {
    const resp = await chatCompletion({
      messages: convMessages,
      tools: hop < maxToolHops ? tools : [],
      maxTokens: item.suite === 'mrcr' ? 4096 : 2048,
      temperature: 0,
      timeoutMs: 240_000,
      ledger,
      ledgerRole: 'main',
      tag: `infer:${item.id}:hop${hop}`,
    });

    if (resp.toolCalls && resp.toolCalls.length > 0 && hop < maxToolHops && tools.length > 0) {
      toolHops += resp.toolCalls.length;
      convMessages.push({
        role: 'assistant',
        content: resp.content || '',
        tool_calls: resp.toolCalls,
      });
      for (const tc of resp.toolCalls) {
        let parsedArgs = {};
        try {
          parsedArgs = JSON.parse(tc.function?.arguments || '{}');
        } catch {
          parsedArgs = {};
        }
        const toolResult = await engine.executeTool(session, tc.function?.name, parsedArgs, runtime);
        convMessages.push({
          role: 'tool',
          tool_call_id: tc.id,
          content: typeof toolResult === 'string' ? toolResult : JSON.stringify(toolResult),
        });
      }
      // Track cache behavior of tool-recall hop!
      // Append-Only recall preserves prefix; in-place mutation breaks prefix!
      meter.recordStep({
        rawTokens: finalRawTokens,
        surfaceMessages: convMessages,
        ttlExpiredBeforeStep: false,
        isTaskBoundary: false,
      });
      continue;
    }

    finalAnswer = resp.content || '';
    break;
  }

  const grade = await gradeAnswer(item, finalAnswer, ledger);
  const traj = meter.summary();
  const usage = ledger.summarize();

  // Combine simulated multi-turn trajectory KV cost + actual engine LLM calls + actual main completion/recall hops
  const engineSyncUsd = computeRealUsd(usage.engine_sync);
  const engineAsyncUsd = computeRealUsd(usage.engine_async);
  const mainCompUsd = computeRealUsd({
    uncachedTokens: 0,
    cachedTokens: 0,
    completionTokens: usage.main.completionTokens,
  });
  // Total real USD across full multi-step session lifecycle
  const totalRealUsd = traj.simRealUsd + mainCompUsd + engineSyncUsd + engineAsyncUsd;

  const engineSyncKv = computeStdKvEquiv(usage.engine_sync);
  const engineAsyncKv = computeStdKvEquiv(usage.engine_async);
  const mainCompKv = computeStdKvEquiv({
    uncachedTokens: 0,
    cachedTokens: 0,
    completionTokens: usage.main.completionTokens,
  });
  const totalStdKvEquiv = traj.simStdKvEquiv + mainCompKv + engineSyncKv + engineAsyncKv;

  const realApiCacheHitRate =
    usage.main.promptTokens > 0 ? usage.main.cachedTokens / usage.main.promptTokens : 0;

  const record = {
    id: item.id,
    suite: item.suite,
    subtask: item.subtask,
    isOver512k: Boolean(item.isOver512k),
    score: grade.score,
    gradeDetail: grade.detail,
    toolHops,
    answerPreview: finalAnswer.slice(0, 140).replace(/\s+/g, ' '),
    trajectory: traj,
    usage,
    totalRealUsd,
    totalStdKvEquiv,
    realApiCacheHitRate,
    syncEngineLatencyMs: usage.engine_sync.latencyMs,
    asyncEngineLatencyMs: usage.engine_async.latencyMs,
    mainLatencyMs: usage.main.latencyMs,
    engineStats: session.stats || {},
  };

  if (verbose) {
    console.log(
      `  [${engine.name}] ${item.id.padEnd(24)} score=${(grade.score * 100).toFixed(0).padStart(3)}% ` +
        `peak=${Math.round(traj.peakActiveTokens / 1000)}k/${Math.round(traj.peakRawTokens / 1000)}k ` +
        `hit=${(traj.simCacheHitRate * 100).toFixed(1)}% ` +
        `usd=$${totalRealUsd.toFixed(4)} ` +
        `hops=${toolHops} syncMs=${usage.engine_sync.latencyMs} (${grade.detail})`
    );
  }
  return record;
}

async function runWithConcurrency(items, concurrency, fn) {
  const results = new Array(items.length);
  let cursor = 0;
  async function worker() {
    while (true) {
      const idx = cursor++;
      if (idx >= items.length) break;
      results[idx] = await fn(items[idx], idx);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
  return results;
}

function summarizeEngine(engineName, records, rawSummary) {
  const bySuite = {};
  for (const r of records) {
    if (!bySuite[r.suite]) bySuite[r.suite] = [];
    bySuite[r.suite].push(r);
  }
  const suiteAvg = {};
  for (const [s, arr] of Object.entries(bySuite)) {
    suiteAvg[s] = arr.reduce((a, b) => a + b.score, 0) / arr.length;
  }

  // Macro-average across suites so every benchmark family matters equally
  const suiteKeys = Object.keys(suiteAvg);
  const macroQuality =
    suiteKeys.length > 0 ? suiteKeys.reduce((a, k) => a + suiteAvg[k], 0) / suiteKeys.length : 0;
  const microQuality = records.reduce((a, b) => a + b.score, 0) / Math.max(1, records.length);

  const driftItems = records.filter((r) => r.isOver512k);
  const driftQuality =
    driftItems.length > 0 ? driftItems.reduce((a, b) => a + b.score, 0) / driftItems.length : macroQuality;

  const totalRealUsd = records.reduce((a, b) => a + b.totalRealUsd, 0);
  const totalStdKvEquiv = records.reduce((a, b) => a + b.totalStdKvEquiv, 0);
  const totalRawTokens = records.reduce((a, b) => a + b.trajectory.totalRawTokens, 0);
  const totalActiveTokens = records.reduce((a, b) => a + b.trajectory.totalActiveTokens, 0);
  const totalSimCached = records.reduce((a, b) => a + b.trajectory.totalSimCached, 0);
  const avgSimCacheHit = totalActiveTokens > 0 ? totalSimCached / totalActiveTokens : 0;
  const peakActiveTokens = Math.max(0, ...records.map((r) => r.trajectory.peakActiveTokens));
  const totalStepsOver512k = records.reduce((a, b) => a + b.trajectory.stepsOver512k, 0);
  const totalPrefixBreaks = records.reduce((a, b) => a + b.trajectory.prefixBreaks, 0);
  const totalPrematureCollapse = records.reduce((a, b) => a + b.trajectory.prematureCollapseSteps, 0);
  const totalSyncEngineMs = records.reduce((a, b) => a + b.syncEngineLatencyMs, 0);
  const totalAsyncEngineMs = records.reduce((a, b) => a + b.asyncEngineLatencyMs, 0);
  const avgMainLatencyMs = records.reduce((a, b) => a + b.mainLatencyMs, 0) / Math.max(1, records.length);
  const totalToolHops = records.reduce((a, b) => a + b.toolHops, 0);

  const realUsdSavings =
    rawSummary && rawSummary.totalRealUsd > 0
      ? (rawSummary.totalRealUsd - totalRealUsd) / rawSummary.totalRealUsd
      : 0;
  const stdKvSavings =
    rawSummary && rawSummary.totalStdKvEquiv > 0
      ? (rawSummary.totalStdKvEquiv - totalStdKvEquiv) / rawSummary.totalStdKvEquiv
      : 0;
  const rawTokenReduction = totalRawTokens > 0 ? (totalRawTokens - totalActiveTokens) / totalRawTokens : 0;

  // Transparent Composite Research Score (0..100)
  // 55% Quality (blend of macro quality + >512k drift quality)
  const qualityPts = (0.7 * macroQuality + 0.3 * driftQuality) * 55;
  // 20% Cost efficiency (average of real 50:1 USD savings and standard 10:1 KV savings, centered at 0% = 10 pts, +50% = 20 pts, -50% = 0 pts)
  const avgSavings = 0.5 * realUsdSavings + 0.5 * stdKvSavings;
  const costPts = Math.max(0, Math.min(20, 10 + avgSavings * 20));
  // 10% 512K Drift Guard (10 pts if 0 steps > 512k, decays sharply per violating step)
  const driftGuardPts = Math.max(0, 10 - totalStepsOver512k * 1.25);
  // 10% Window Comfort & Prefix Stability (cache hit rate minus premature collapse & excessive breaks)
  const comfortPts = Math.max(
    0,
    Math.min(10, avgSimCacheHit * 10 - totalPrematureCollapse * 0.5 - Math.max(0, totalPrefixBreaks - records.length) * 0.25)
  );
  // 5% Sync Latency Overhead (5 pts if avg sync engine overhead < 1s/item, 0 at >= 15s/item)
  const avgSyncSec = totalSyncEngineMs / Math.max(1, records.length) / 1000;
  const latencyPts = Math.max(0, Math.min(5, 5 * (1 - avgSyncSec / 15)));

  const compositeScore = qualityPts + costPts + driftGuardPts + comfortPts + latencyPts;

  return {
    engine: engineName,
    itemCount: records.length,
    macroQuality,
    microQuality,
    driftQuality,
    suiteAvg,
    totalRealUsd,
    realUsdSavings,
    totalStdKvEquiv,
    stdKvSavings,
    rawTokenReduction,
    avgSimCacheHit,
    peakActiveTokens,
    totalStepsOver512k,
    totalPrefixBreaks,
    totalPrematureCollapse,
    totalSyncEngineMs,
    totalAsyncEngineMs,
    avgMainLatencyMs,
    totalToolHops,
    scoreBreakdown: {
      qualityPts,
      costPts,
      driftGuardPts,
      comfortPts,
      latencyPts,
      compositeScore,
    },
  };
}

function printLeaderboard(summaries) {
  console.log('\n====================================================================================================');
  console.log(' CONTEXT COMPRESSION RESEARCH LEADERBOARD (Model: USTC/deepseek-flash | 1M Window | 512K Drift Guard)');
  console.log('====================================================================================================');
  const header = [
    'Engine'.padEnd(14),
    'Score'.padStart(6),
    'MacroQ'.padStart(7),
    '>512kQ'.padStart(7),
    'RealUSD$'.padStart(9),
    'Save50:1'.padStart(9),
    'Save10:1'.padStart(9),
    'CacheHit'.padStart(9),
    'PeakTok'.padStart(8),
    '>512kStp'.padStart(8),
    'PreCol'.padStart(6),
    'SyncMs'.padStart(7),
  ].join(' | ');
  console.log(header);
  console.log('-'.repeat(header.length));
  for (const s of summaries) {
    const pct = (v) => `${(v * 100).toFixed(1)}%`;
    const spct = (v) => `${v >= 0 ? '+' : ''}${(v * 100).toFixed(1)}%`;
    console.log(
      [
        s.engine.padEnd(14),
        s.scoreBreakdown.compositeScore.toFixed(1).padStart(6),
        pct(s.macroQuality).padStart(7),
        pct(s.driftQuality).padStart(7),
        s.totalRealUsd.toFixed(4).padStart(9),
        spct(s.realUsdSavings).padStart(9),
        spct(s.stdKvSavings).padStart(9),
        pct(s.avgSimCacheHit).padStart(9),
        `${Math.round(s.peakActiveTokens / 1000)}k`.padStart(8),
        String(s.totalStepsOver512k).padStart(8),
        String(s.totalPrematureCollapse).padStart(6),
        String(Math.round(s.totalSyncEngineMs / Math.max(1, s.itemCount))).padStart(7),
      ].join(' | ')
    );
  }
  console.log('\nPer-Suite Accuracy Breakdown:');
  const allSuites = [...new Set(summaries.flatMap((s) => Object.keys(s.suiteAvg)))];
  console.log('Engine'.padEnd(14) + ' | ' + allSuites.map((k) => k.padStart(12)).join(' | '));
  console.log('-'.repeat(18 + allSuites.length * 15));
  for (const s of summaries) {
    console.log(
      s.engine.padEnd(14) +
        ' | ' +
        allSuites.map((k) => `${((s.suiteAvg[k] ?? 0) * 100).toFixed(1)}%`.padStart(12)).join(' | ')
    );
  }
  console.log('====================================================================================================\n');
}

async function loadEngine(name) {
  const fullPath = path.join(RESEARCH_ROOT, 'engines', `${name}.mjs`);
  if (!fs.existsSync(fullPath)) {
    throw new Error(`Engine file not found: ${fullPath}`);
  }
  const mod = await import(pathToFileURL(fullPath).href);
  return mod.default || mod;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!fs.existsSync(STAGED_DIR)) {
    console.error(`Staged datasets not found at ${STAGED_DIR}. Run: uv run --with pyarrow python research/bench/prepare_datasets.py`);
    process.exit(1);
  }

  const suiteNames = opts.suites.includes('all') ? Object.keys(SUITE_FILES) : opts.suites;
  const items = [];
  for (const sName of suiteNames) {
    const file = SUITE_FILES[sName];
    if (!file) throw new Error(`Unknown suite: ${sName}`);
    const full = path.join(STAGED_DIR, file);
    const loaded = JSON.parse(fs.readFileSync(full, 'utf8'));
    const picked = selectItems(sName, loaded, opts.profile, opts.maxItemsPerSuite);
    items.push(...picked);
  }

  console.log(
    `[bench] profile=${opts.profile} suites=[${suiteNames.join(',')}] items=${items.length} engines=[${opts.engines.join(',')}] concurrency=${opts.concurrency}`
  );

  fs.mkdirSync(RESULTS_DIR, { recursive: true });
  const allResults = {};
  const summaries = [];
  let rawSummary = null;

  for (const engName of opts.engines) {
    const engine = await loadEngine(engName);
    console.log(`\n>>> Running engine: ${engine.name} (${engine.description || ''})`);
    const t0 = Date.now();
    const records = await runWithConcurrency(items, opts.concurrency, async (item) => {
      try {
        return await evaluateItem(engine, item, opts.verbose);
      } catch (err) {
        console.error(`  [ERROR] ${engine.name} on ${item.id}: ${err.message}`);
        return {
          id: item.id,
          suite: item.suite,
          subtask: item.subtask,
          isOver512k: Boolean(item.isOver512k),
          score: 0,
          gradeDetail: `ERROR: ${err.message.slice(0, 120)}`,
          toolHops: 0,
          answerPreview: '',
          trajectory: {
            stepCount: 0,
            peakRawTokens: item.estimatedTokens || 0,
            peakActiveTokens: item.estimatedTokens || 0,
            finalRawTokens: item.estimatedTokens || 0,
            finalActiveTokens: item.estimatedTokens || 0,
            totalRawTokens: item.estimatedTokens || 0,
            totalActiveTokens: item.estimatedTokens || 0,
            totalSimCached: 0,
            totalSimUncached: item.estimatedTokens || 0,
            simCacheHitRate: 0,
            simRealUsd: 0,
            simStdKvEquiv: 0,
            stepsOver512k: item.isOver512k ? 1 : 0,
            prefixBreaks: 0,
            prematureCollapseSteps: 0,
          },
          usage: { main: { promptTokens: 0, cachedTokens: 0, uncachedTokens: 0, completionTokens: 0, latencyMs: 0 }, engine_sync: { latencyMs: 0 }, engine_async: { latencyMs: 0 } },
          totalRealUsd: 0,
          totalStdKvEquiv: 0,
          realApiCacheHitRate: 0,
          syncEngineLatencyMs: 0,
          asyncEngineLatencyMs: 0,
          mainLatencyMs: 0,
          engineStats: {},
        };
      }
    });
    const elapsedSec = ((Date.now() - t0) / 1000).toFixed(1);
    const summary = summarizeEngine(engine.name, records, engName === 'raw' ? null : rawSummary);
    if (engName === 'raw') rawSummary = summary;
    summaries.push(summary);
    allResults[engine.name] = { summary, records };
    console.log(
      `<<< Done ${engine.name} in ${elapsedSec}s | Composite=${summary.scoreBreakdown.compositeScore.toFixed(1)} MacroQ=${(summary.macroQuality * 100).toFixed(1)}% >512kQ=${(summary.driftQuality * 100).toFixed(1)}% USD=$${summary.totalRealUsd.toFixed(4)}`
    );
  }

  // Re-evaluate savings vs raw if raw wasn't first
  if (rawSummary) {
    for (let i = 0; i < summaries.length; i++) {
      if (summaries[i].engine !== 'raw') {
        summaries[i] = summarizeEngine(summaries[i].engine, allResults[summaries[i].engine].records, rawSummary);
        allResults[summaries[i].engine].summary = summaries[i];
      }
    }
  }

  printLeaderboard(summaries);

  const outPath = path.join(RESULTS_DIR, `${opts.tag}.json`);
  fs.writeFileSync(
    outPath,
    JSON.stringify({ tag: opts.tag, profile: opts.profile, suites: suiteNames, summaries, results: allResults }, null, 2),
    'utf8'
  );
  console.log(`[saved] ${outPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
