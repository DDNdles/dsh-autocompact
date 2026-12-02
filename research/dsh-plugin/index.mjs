/**
 * Isolated DSH Research Compaction Plugin
 *
 * Switches between research algorithms via env `DSH_RESEARCH_ENGINE`:
 *   - "baseline_v1" : L0 pre-ingest RTK pruning + L1 deferred file-read superseding
 *                     + L2/L3 cold-prefix folding with mechanical anchors & summary
 *                     + L4 append-only `recall_context` tool
 *   - "candidate"   : Codex reversible TTL/task-aligned paging + bounded tool excerpts
 *                     (>120K comfort zone) + zero-hop query-time extractive recall
 *
 * Writes detailed per-step telemetry to `DSH_RESEARCH_TRACE_FILE` (JSONL) so real
 * DSH runs can be inspected alongside native DSH session JSONL logs.
 */

import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import {
  CompactionId,
  compactCheckpointSource,
  isCompactCheckpointSource,
  toolPairingBalancedAfter,
  toolPairingBalancedBefore,
} from '@deepseek-ai/dsh-compaction';
import {
  BlockAssembler,
  createUserMessage,
  freezeMessage,
} from '@deepseek-ai/dsh-llm';
import { SessionSeq } from '@deepseek-ai/dsh-session';

export const name = 'dsh-research-compactor';
export const inject = ['llm', 'tokenMeter', 'sessions', 'tools', 'agents'];

const ANSI_RE = /\x1b\[[0-9;]*[a-zA-Z]/g;
const NOISE_LINE_RE =
  /^(?:\[vite\] transforming|downloading artifact layer|\s*at Object\.runTask|\s*PASS\s+packages\/|\[WARN\]\s+\d{4}-\d{2}-\d{2}T.*retrying transient lock)/i;
const SIGNAL_LINE_RE =
  /(?:\b(?:FATAL|ERROR|ERR_[A-Z0-9_]+|Exception|FAIL|ACTIVE_[A-Z0-9_]+|Traceback|AssertionError|FAILED)\b|listen port|rollback|commit\s+[0-9a-f]{7,}|--[a-z][a-z0-9-]+|=[0-9]+)/i;

const STOP_WORDS = new Set(
  'a an and are as at be been before below between by can could did do does for from had has have how i if in into is it its me my of on or our please reply should that the their them then there these this to up us was we were what when where which who why will with would you your above all answer based clearly context conversation current directly exact fact history mentioned only question session something'.split(
    ' '
  )
);

const INJECTED_SOURCE_KINDS = new Set([
  'agent-instructions',
  'runtime-context',
  'skill-catalog',
  'time-context',
  'tool-jobs',
]);

const PROTECTED_SOURCE_KINDS = new Set([
  'agent-instructions',
  'runtime-context',
  'skill-catalog',
]);

function stripAnsi(s) {
  return String(s || '').replace(ANSI_RE, '');
}

function estTokens(text) {
  if (!text) return 0;
  return Math.max(1, Math.ceil(String(text).length / 3.6));
}

function tokenize(text) {
  return String(text || '')
    .toLowerCase()
    .match(/[\p{L}\p{N}_-]+/gu) || [];
}

function flattenBlocks(blocks) {
  if (!Array.isArray(blocks)) return typeof blocks === 'string' ? blocks : '';
  const parts = [];
  for (const b of blocks) {
    if (!b || typeof b !== 'object') continue;
    if (b.type === 'text' && typeof b.text === 'string') parts.push(b.text);
    else if (b.type === 'tool-call') {
      parts.push(`[tool_call:${b.name}(${String(b.arguments ?? '').slice(0, 300)})]`);
    }
  }
  return parts.join('\n').trim();
}

function writeTrace(event) {
  const fp = process.env.DSH_RESEARCH_TRACE_FILE;
  if (!fp) return;
  try {
    fs.appendFileSync(fp, JSON.stringify({ ts: Date.now(), ...event }) + '\n', 'utf8');
  } catch {
    // ignore trace errors
  }
}

function inspectSurface(ctx, session) {
  const measurement = ctx.tokenMeter?.measure?.(session);
  const priced = new Map();
  for (const n of measurement?.nodes ?? []) {
    priced.set(n.seq, Number(n.tokens ?? n.heuristicTokens ?? 0));
  }

  // Map tool call metadata by callId
  const callMeta = new Map();
  const maxSeq = typeof session?.seq === 'number' ? session.seq : 0;
  for (let s = 0; s < maxSeq; s += 1) {
    const ev = session.eventAt?.(SessionSeq(s));
    if (!ev) continue;
    if (ev.type === 'tool/call') {
      const id = String(ev.data?.callId ?? '');
      const toolName = String(ev.data?.name ?? ev.data?.toolName ?? '');
      const args = typeof ev.data?.arguments === 'string' ? ev.data.arguments : JSON.stringify(ev.data?.arguments ?? {});
      if (id) callMeta.set(id, { toolName, args });
    } else if (ev.type === 'assistant/message') {
      const msg = session.deriveEventMessage?.(ev) ?? ev.data?.message ?? ev.data;
      for (const b of msg?.content ?? []) {
        if (b?.type === 'tool-call') {
          const id = String(b.callId ?? b.id ?? '');
          const toolName = String(b.name ?? '');
          const args = typeof b.arguments === 'string' ? b.arguments : JSON.stringify(b.arguments ?? {});
          if (id && !callMeta.has(id)) callMeta.set(id, { toolName, args });
        }
      }
    }
  }

  const seqs = [...(session?.surface?.nodes ?? [])];
  const nodes = [];
  for (const seq of seqs) {
    const ev = session.eventAt(seq);
    if (!ev) continue;
    const msg = session.deriveEventMessage?.(ev) ?? ev.data?.message ?? ev.data;
    const text = flattenBlocks(msg?.content ?? ev.data?.content);
    const tokens = priced.get(seq) ?? estTokens(text);

    let role = 'user';
    let kind = 'user';
    let toolCallId = '';
    let toolName = '';
    let toolArgs = '';
    let filePath = '';
    let sourceKind;

    if (ev.type === 'system/message') {
      role = 'system';
      kind = 'system';
    } else if (ev.type === 'assistant/message') {
      role = 'assistant';
      kind = 'assistant';
    } else if (ev.type === 'tool/result') {
      role = 'tool';
      kind = 'tool-result';
      toolCallId = String(ev.data?.message?.toolCallId ?? ev.data?.message?.source?.callId ?? ev.data?.callId ?? '');
      const meta = toolCallId ? callMeta.get(toolCallId) : undefined;
      toolName = String(ev.data?.message?.source?.toolName ?? ev.data?.toolName ?? '') || meta?.toolName || '';
      toolArgs = meta?.args || '';
      try {
        const parsed = JSON.parse(toolArgs || '{}');
        filePath = String(parsed.path ?? parsed.file_path ?? parsed.filePath ?? '');
      } catch {
        filePath = '';
      }
    } else if (ev.type === 'user/message') {
      role = 'user';
      const src = ev.data?.source ?? msg?.source;
      sourceKind = typeof src?.kind === 'string' ? src.kind : undefined;
      kind = src && isCompactCheckpointSource(src) ? 'compaction-checkpoint' : 'user';
    }

    nodes.push({
      seq,
      ev,
      role,
      kind,
      tokens,
      text,
      toolCallId,
      toolName,
      toolArgs,
      filePath,
      sourceKind,
      protected: kind === 'system' || Boolean(sourceKind && PROTECTED_SOURCE_KINDS.has(sourceKind)),
      injected: Boolean(sourceKind && INJECTED_SOURCE_KINDS.has(sourceKind)),
      alreadyReplaced: typeof ev.surfaceOp === 'object' && ev.surfaceOp?.op === 'replace',
      safeCutBefore: toolPairingBalancedBefore(session, seq),
      safeCutAfter: toolPairingBalancedAfter(session, seq),
    });
  }

  const surfaceTokens = Number(measurement?.surfaceTokens ?? nodes.reduce((s, n) => s + n.tokens, 0));
  return { nodes, surfaceTokens };
}

function hasActiveCompactionLock(session) {
  const maxSeq = typeof session?.seq === 'number' ? session.seq : 0;
  for (let s = maxSeq - 1; s >= 0; s -= 1) {
    const ev = session.eventAt?.(SessionSeq(s));
    if (!ev) continue;
    if (ev.type === 'session/end-seed' || ev.type === 'compaction/end') return false;
    if (ev.type === 'compaction/start') return true;
  }
  return false;
}

function findOpenTurn(session) {
  const maxSeq = typeof session?.seq === 'number' ? session.seq : 0;
  for (let s = maxSeq - 1; s >= 0; s -= 1) {
    const ev = session.eventAt?.(SessionSeq(s));
    if (!ev) continue;
    if (ev.type === 'turn/start') return typeof ev.data?.turn === 'number' ? ev.data.turn : 0;
    if (ev.type === 'turn/end') return null;
  }
  return null;
}

function replaceToolResult(ctx, session, seq, newText) {
  const ev = session.eventAt(seq);
  if (!ev || ev.type !== 'tool/result') return null;
  const original = session.deriveEventMessage(ev);
  const shadowedTokens = ctx.tokenMeter.estimateMessage(original);
  const replacementMsg = freezeMessage({
    ...original,
    content: [{ type: 'text', text: newText }],
  });
  const replacementTokens = ctx.tokenMeter.estimateMessage(replacementMsg);
  if (replacementTokens >= shadowedTokens) return null;

  session.append('compaction/prune', {
    shadowedRange: { start: seq, end: seq },
    shadowedSeqs: [seq],
    shadowedTokenCount: shadowedTokens,
  });
  session.append(
    'tool/result',
    { ...ev.data, message: replacementMsg },
    { surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq }, sourceEventSeqs: [seq] }
  );
  return { shadowedTokens, replacementTokens, freed: shadowedTokens - replacementTokens };
}

function commitColdReplacement(ctx, agent, span, replacementText, auxUsage = null) {
  const session = agent.session;
  if (!span.length || hasActiveCompactionLock(session)) return null;
  const startSeq = span[0].seq;
  const endSeq = span[span.length - 1].seq;
  const surfaceNodes = [...(session.surface?.nodes ?? [])];
  const startIdx = surfaceNodes.indexOf(startSeq);
  const endIdx = surfaceNodes.indexOf(endSeq);
  if (startIdx < 0 || endIdx < startIdx) return null;

  const measurement = ctx.tokenMeter.measure(session);
  const selected = (measurement?.nodes ?? []).slice(startIdx, endIdx + 1);
  const shadowedSeqs = surfaceNodes.slice(startIdx, endIdx + 1);
  const shadowedTokens = selected.reduce((sum, n) => sum + Number(n.heuristicTokens ?? n.tokens ?? 0), 0);

  const compactionId = CompactionId(randomUUID());
  const checkpointMsg = createUserMessage({
    content: [{ type: 'text', text: replacementText }],
    source: compactCheckpointSource(compactionId),
  });
  const replacementTokens = ctx.tokenMeter.estimateMessage(checkpointMsg);
  if (replacementTokens >= shadowedTokens) return null;

  const header = session.requestHeader?.()?.config;
  const provider = header?.provider || agent?.options?.provider || 'dsh-research-compactor';
  const model = header?.model || agent?.options?.model || 'dsh-research-compactor';
  const lifecycle = { compactionId, turn: findOpenTurn(session) };

  const startEvent = session.append('compaction/start', lifecycle);
  try {
    const summaryEvent = session.append('compaction/summary', {
      compactionId,
      summary: [{ type: 'text', text: replacementText }],
      shadowedRange: { start: startSeq, end: endSeq },
      shadowedSeqs: [...shadowedSeqs],
      shadowedTokenCount: shadowedTokens,
      provider,
      model,
      ...(auxUsage ? { usage: auxUsage } : {}),
    });
    session.append('user/message', checkpointMsg, {
      surfaceOp: { op: 'replace', startSeq, endSeq },
      sourceEventSeqs: [startEvent.seq, summaryEvent.seq, ...shadowedSeqs],
    });
    session.append('compaction/end', lifecycle);
  } catch (err) {
    try {
      session.append('compaction/end', { ...lifecycle, error: String(err) });
    } catch {}
    throw err;
  }

  return { shadowedTokens, replacementTokens, freed: shadowedTokens - replacementTokens, count: shadowedSeqs.length };
}

async function callPrimarySummary(ctx, agent, text, signal) {
  const header = agent?.session?.requestHeader?.()?.config;
  const provider = header?.provider || agent?.options?.provider;
  const model = header?.model || agent?.options?.model;
  if (!provider || !model) return { text: '', usage: null };

  const assembler = new BlockAssembler();
  for await (const chunk of ctx.llm.stream({
    provider,
    model,
    messages: [
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text:
              'Produce a dense, factual 8-12 bullet engineering summary of this earlier agent trace. ' +
              'Preserve exact file paths, test results, constraints, commands, error messages, and decisions.\n\n' +
              text.slice(0, 32000),
          },
        ],
      },
    ],
    maxTokens: 1024,
    temperature: 0,
    sessionId: agent.session.id,
    purpose: 'compaction',
    ...(signal ? { signal } : {}),
  })) {
    assembler.push(chunk);
  }

  const out = assembler
    .blocks()
    .filter((b) => b?.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n')
    .trim();
  return { text: out, usage: assembler.usage ?? null };
}

// ============================================================================
// Baseline V1 helpers (L0 RTK + L1 file superseding + L2/L3 anchor fold + L4 recall)
// ============================================================================

function v1CompactToolOutput(toolName, rawText) {
  const cleaned = stripAnsi(rawText);
  const isRead = /read/i.test(toolName || '');
  if (cleaned.length < 3500 || isRead) return { text: cleaned, compacted: false };

  const lines = cleaned.split(/\r?\n/);
  const kept = [];
  let droppedNoise = 0;
  let dupCount = 0;
  let lastNorm = '';

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (SIGNAL_LINE_RE.test(line)) {
      kept.push(line);
      lastNorm = '';
      continue;
    }
    if (NOISE_LINE_RE.test(trimmed)) {
      droppedNoise += 1;
      continue;
    }
    const norm = trimmed.replace(/\b\d+\b/g, '#').replace(/[0-9a-f]{8,}/gi, '<hex>');
    if (norm === lastNorm) {
      dupCount += 1;
      continue;
    }
    lastNorm = norm;
    kept.push(line);
  }

  if (droppedNoise + dupCount < Math.max(15, lines.length * 0.25)) {
    return { text: cleaned, compacted: false };
  }

  const head = kept.slice(0, 60);
  const tail = kept.length > 90 ? kept.slice(-30) : kept.slice(60);
  const body =
    kept.length > 90
      ? [...head, `... [${kept.length - 90} middle lines omitted; ${droppedNoise} noisy + ${dupCount} dup pruned] ...`, ...tail]
      : [...head, ...tail, `[Pruned ${droppedNoise} noisy + ${dupCount} repeated lines]`];

  const compactText = body.join('\n');
  if (compactText.length > cleaned.length * 0.8) return { text: cleaned, compacted: false };
  return { text: compactText, compacted: true };
}

function v1ExtractAnchors(span) {
  const anchors = [];
  const seen = new Set();
  for (const n of span) {
    for (const line of n.text.split(/\r?\n/)) {
      if (SIGNAL_LINE_RE.test(line)) {
        const clean = line.trim().replace(/\s+/g, ' ').slice(0, 200);
        if (clean && !seen.has(clean)) {
          seen.add(clean);
          anchors.push(clean);
        }
      }
      if (anchors.length >= 48) break;
    }
    if (anchors.length >= 48) break;
  }
  return anchors;
}

function v1SearchArchive(archive, query, blockId) {
  const cands = blockId
    ? archive.filter((b) => b.id.toLowerCase() === String(blockId).toLowerCase())
    : archive;
  if (!cands.length) {
    return `No archive found (${blockId || 'all'}). Available: ${archive.map((b) => b.id).join(', ') || '(none)'}`;
  }
  const qTerms = tokenize(query).filter((t) => t.length >= 2 && !STOP_WORDS.has(t));
  if (!qTerms.length) {
    return `[${cands[0].id}]\n${cands[0].rawText.slice(0, 4500)}`;
  }
  const hits = [];
  for (const b of cands) {
    for (let i = 0; i < b.lines.length; i++) {
      const low = b.lines[i].toLowerCase();
      let score = 0;
      for (const t of qTerms) if (low.includes(t)) score += t.length >= 5 ? 3 : 1;
      if (score > 0) hits.push({ b, lineIdx: i, score });
    }
  }
  if (!hits.length) return `No lexical hits for "${query}" across ${cands.length} archived page(s).`;
  hits.sort((a, b) => b.score - a.score);
  const out = [];
  const used = new Set();
  for (const h of hits.slice(0, 10)) {
    const key = `${h.b.id}:${Math.floor(h.lineIdx / 4)}`;
    if (used.has(key)) continue;
    used.add(key);
    const start = Math.max(0, h.lineIdx - 2);
    const end = Math.min(h.b.lines.length, h.lineIdx + 3);
    out.push(`--- [${h.b.id} lines ${start + 1}-${end}] ---\n${h.b.lines.slice(start, end).join('\n')}`);
  }
  return out.join('\n\n').slice(0, 6500);
}

// ============================================================================
// Candidate (Codex) helpers: comfort-guarded bounded tool excerpts + TTL paging + extractive recall
// ============================================================================

const CAND_TOOL_ARCHIVE_CHARS = 5_000;
const CAND_TOOL_EXCERPT_CHARS = 10_000;
const CAND_TOOL_COMPACT_START_TOKENS = 120_000;
const CAND_TTL_COMPACT_TOKENS = 120_000;
const CAND_TASK_COMPACT_TOKENS = 180_000;
const CAND_DRIFT_GUARD_TOKENS = 480_000;
const CAND_LONG_HOT_TOKENS = 72_000;

function candMakeToolExcerpt(text) {
  const clean = stripAnsi(text);
  const lines = clean.split(/\r?\n/);
  const selected = new Map();
  const add = (i) => {
    if (i >= 0 && i < lines.length && !selected.has(i)) selected.set(i, lines[i]);
  };
  for (let i = 0; i < Math.min(18, lines.length); i++) add(i);
  const sig = [];
  for (let i = 0; i < lines.length; i++) if (SIGNAL_LINE_RE.test(lines[i])) sig.push(i);
  for (const idx of sig.slice(0, 48)) add(idx);
  for (let i = Math.max(0, lines.length - 24); i < lines.length; i++) add(i);

  let excerpt = [...selected]
    .sort(([a], [b]) => a - b)
    .map(([i, l]) => `[line ${i + 1}] ${l}`)
    .join('\n');
  if (excerpt.length > CAND_TOOL_EXCERPT_CHARS) {
    const half = Math.floor((CAND_TOOL_EXCERPT_CHARS - 48) / 2);
    excerpt = `${excerpt.slice(0, half)}\n...[middle excerpt omitted]...\n${excerpt.slice(-half)}`;
  }
  return excerpt;
}

function candExtractEvidence(queryText, archive) {
  if (!archive.length || !queryText) return '';
  const queryTerms = [...new Set(tokenize(queryText).filter((t) => t.length > 1 && !STOP_WORDS.has(t)))];
  if (!queryTerms.length) return '';

  const pageFreq = new Map(queryTerms.map((t) => [t, 0]));
  for (const p of archive) {
    const low = p.rawText.toLowerCase();
    for (const t of queryTerms) if (low.includes(t)) pageFreq.set(t, pageFreq.get(t) + 1);
  }
  const pageCount = archive.length;
  const scored = [];
  for (const p of archive) {
    for (let i = 0; i < p.lines.length; i++) {
      const low = p.lines[i].toLowerCase();
      const terms = new Set();
      let score = 0;
      for (const t of queryTerms) {
        if (!low.includes(t)) continue;
        terms.add(t);
        score += Math.log(1 + pageCount / ((pageFreq.get(t) || 0) + 0.5));
      }
      if (score > 0) scored.push({ page: p, lineIdx: i, score, terms });
    }
  }
  if (!scored.length) return '';

  const covered = new Set();
  const chosen = [];
  const rem = new Set(scored);
  while (rem.size && chosen.length < 24) {
    let best = null;
    let bestMarg = 0;
    for (const c of rem) {
      let marg = 0;
      for (const t of c.terms) {
        if (!covered.has(t)) marg += Math.log(1 + pageCount / ((pageFreq.get(t) || 0) + 0.5));
      }
      if (marg > bestMarg || (marg === bestMarg && best && c.score > best.score)) {
        best = c;
        bestMarg = marg;
      }
    }
    if (!best) break;
    chosen.push(best);
    for (const t of best.terms) covered.add(t);
    rem.delete(best);
  }

  const passages = [];
  const seen = new Set();
  let chars = 0;
  for (const h of chosen) {
    const slice = h.page.lines.slice(Math.max(0, h.lineIdx - 1), Math.min(h.page.lines.length, h.lineIdx + 2));
    const uniq = slice.filter((l) => {
      const k = l.trim().toLowerCase();
      if (!k || seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    if (!uniq.length) continue;
    const block = `[${h.page.id} ${h.page.kind}]\n${uniq.join('\n')}`;
    if (chars + block.length > 16000) break;
    passages.push(block);
    chars += block.length;
  }
  if (!passages.length) return '';
  return `[Retrieved archived excerpts]\n${passages.join('\n\n')}`;
}

// ============================================================================
// Plugin Entry
// ============================================================================

export async function apply(ctx) {
  const engineMode = (process.env.DSH_RESEARCH_ENGINE || 'candidate').trim();
  const stateBySession = new Map();
  const busySessions = new Set();

  function getState(sessionId) {
    let st = stateBySession.get(sessionId);
    if (!st) {
      st = {
        archive: [],
        seqCounter: 0,
        processedToolSeqs: new Set(),
        rawTokensSeen: 0,
        lastStepTs: 0,
        stats: { prunes: 0, supersedes: 0, compactions: 0, recalls: 0, freedTokens: 0 },
      };
      stateBySession.set(sessionId, st);
    }
    return st;
  }

  writeTrace({ event: 'plugin_mounted', engine: engineMode });

  // Register recall_context tool ONLY for baseline_v1 (candidate uses zero-tool extractive recall)
  if (engineMode === 'baseline_v1') {
    ctx.effect(
      () =>
        ctx.tools.register({
          name: 'recall_context',
          description:
            'Retrieve exact verbatim excerpts from archived earlier tool outputs or compacted blocks by keyword query and/or block_id. Append-only and prefix-cache safe.',
          parameters: {
            type: 'object',
            additionalProperties: false,
            required: ['query'],
            properties: {
              query: { type: 'string', description: 'Keywords, file paths, identifiers, or error strings to search.' },
              block_id: { type: 'string', description: 'Optional archive block ID (e.g., T1, F2, B3).' },
            },
          },
          output: {
            schema: {
              type: 'object',
              additionalProperties: false,
              required: ['text'],
              properties: { text: { type: 'string' } },
            },
            render: (_args, val) => [{ type: 'text', text: String(val?.text ?? '') }],
          },
          async execute(args, exec) {
            const sid = String(exec?.agent?.session?.id ?? '');
            const st = getState(sid);
            st.stats.recalls += 1;
            const text = v1SearchArchive(st.archive, args?.query || '', args?.block_id);
            writeTrace({ event: 'recall_tool', engine: engineMode, sessionId: sid, query: args?.query, blockId: args?.block_id, chars: text.length });
            return { text };
          },
        }),
      'dsh-research-compactor: recall_context tool'
    );
  }

  ctx.on('agent/pre-step', async (payload, next) => {
    const agent = payload?.agent;
    const session = agent?.session;
    const sessionId = String(session?.id ?? '');
    if (!agent || !session || !sessionId || payload?.signal?.aborted || busySessions.has(sessionId)) {
      return next();
    }

    busySessions.add(sessionId);
    const t0 = Date.now();
    try {
      const st = getState(sessionId);
      const now = Date.now();
      const ttlExpired = st.lastStepTs > 0 && now - st.lastStepTs > 5 * 60 * 1000;
      st.lastStepTs = now;

      const { nodes, surfaceTokens } = inspectSurface(ctx, session);

      // Accumulate raw tokens from newly seen tool results
      const newToolNodes = nodes.filter(
        (n) => n.kind === 'tool-result' && !n.alreadyReplaced && !st.processedToolSeqs.has(n.seq)
      );
      for (const n of newToolNodes) {
        st.rawTokensSeen += n.tokens;
      }
      const effectiveRawTokens = Math.max(surfaceTokens, st.rawTokensSeen);

      if (engineMode === 'baseline_v1') {
        // L0: Pre-ingest noise pruning on newly arrived unread tool results
        for (const n of newToolNodes) {
          st.processedToolSeqs.add(n.seq);
          const pr = v1CompactToolOutput(n.toolName, n.text);
          if (pr.compacted) {
            st.seqCounter += 1;
            const tid = `T${st.seqCounter}`;
            const rawClean = stripAnsi(n.text);
            st.archive.push({ id: tid, kind: 'tool_output', rawText: rawClean, lines: rawClean.split(/\r?\n/) });
            const repText = `${pr.text}\n[Full raw tool output archived as ${tid}; call recall_context if exact lines needed]`;
            const res = replaceToolResult(ctx, session, n.seq, repText);
            if (res) {
              st.stats.prunes += 1;
              st.stats.freedTokens += res.freed;
              writeTrace({ event: 'prune_l0', engine: engineMode, sessionId, seq: n.seq, toolName: n.toolName, ...res });
            }
          }
        }

        // L1: Deferred file-read superseding once surface crosses soft watermark or TTL expired
        const { nodes: postL0Nodes, surfaceTokens: postL0Tokens } = inspectSurface(ctx, session);
        if (postL0Tokens >= 280_000 || (ttlExpired && postL0Tokens >= 120_000)) {
          const latestByPath = new Map();
          for (const n of postL0Nodes) {
            if (n.kind === 'tool-result' && /read/i.test(n.toolName) && n.filePath) {
              latestByPath.set(n.filePath, n.seq);
            }
          }
          for (const n of postL0Nodes) {
            if (
              n.kind === 'tool-result' &&
              /read/i.test(n.toolName) &&
              n.filePath &&
              !n.alreadyReplaced &&
              latestByPath.get(n.filePath) !== n.seq &&
              n.tokens >= 400
            ) {
              st.seqCounter += 1;
              const fid = `F${st.seqCounter}`;
              st.archive.push({ id: fid, kind: 'superseded_file', rawText: n.text, lines: n.text.split(/\r?\n/) });
              const res = replaceToolResult(
                ctx,
                session,
                n.seq,
                `[Superseded read of ${n.filePath}; newer read appears later. Archived verbatim as ${fid}]`
              );
              if (res) {
                st.stats.supersedes += 1;
                st.stats.freedTokens += res.freed;
                writeTrace({ event: 'supersede_l1', engine: engineMode, sessionId, seq: n.seq, filePath: n.filePath, ...res });
              }
            }
          }
        }

        // L2/L3: Cold prefix compaction near 512K drift guard
        const { nodes: postL1Nodes, surfaceTokens: postL1Tokens } = inspectSurface(ctx, session);
        if (postL1Tokens >= 340_000 || (ttlExpired && postL1Tokens >= 160_000)) {
          const compactable = postL1Nodes.filter((n) => !n.protected && n.kind !== 'compaction-checkpoint');
          let tailTok = 0;
          let split = compactable.length;
          for (let i = compactable.length - 1; i >= 0; i--) {
            if (tailTok + compactable[i].tokens > 95_000 && i < compactable.length - 4) break;
            tailTok += compactable[i].tokens;
            split = i;
          }
          while (split > 0 && !compactable[split - 1].safeCutAfter) split -= 1;
          const span = compactable.slice(0, split);
          if (span.length >= 2 && span[0].safeCutBefore && span[span.length - 1].safeCutAfter) {
            st.seqCounter += 1;
            const bid = `B${st.seqCounter}`;
            const rawJoined = span.map((n) => `[${n.role}${n.toolName ? `:${n.toolName}` : ''}]\n${n.text}`).join('\n\n');
            st.archive.push({ id: bid, kind: 'conversation_block', rawText: rawJoined, lines: rawJoined.split(/\r?\n/) });
            const anchors = v1ExtractAnchors(span);
            const sumRes = await callPrimarySummary(ctx, agent, rawJoined, payload.signal);
            const stub = [
              `[ARCHIVED BLOCK ${bid} | ${span.length} messages] Call recall_context(query, block_id="${bid}") for exact verbatim lines.`,
              sumRes.text ? `Summary:\n${sumRes.text}` : '',
              anchors.length ? `Exact Anchors:\n${anchors.map((a) => `- ${a}`).join('\n')}` : '',
            ]
              .filter(Boolean)
              .join('\n\n');
            const committed = commitColdReplacement(ctx, agent, span, stub, sumRes.usage);
            if (committed) {
              st.stats.compactions += 1;
              st.stats.freedTokens += committed.freed;
              writeTrace({ event: 'compact_l2', engine: engineMode, sessionId, blockId: bid, ...committed });
            }
          }
        }
      } else if (engineMode === 'candidate') {
        // Codex Candidate: comfort-guarded tool archiving (>120K raw) + reversible TTL/drift paging + zero-hop extractive recall
        for (const n of newToolNodes) {
          st.processedToolSeqs.add(n.seq);
          if (n.text.length > CAND_TOOL_ARCHIVE_CHARS && effectiveRawTokens > CAND_TOOL_COMPACT_START_TOKENS) {
            st.seqCounter += 1;
            const pid = `P${st.seqCounter}`;
            const rawClean = stripAnsi(n.text);
            st.archive.push({ id: pid, kind: 'tool_output', rawText: rawClean, lines: rawClean.split(/\r?\n/) });
            const excerpt = `${candMakeToolExcerpt(n.text)}\n[Full tool output archived verbatim as ${pid}.]`;
            const res = replaceToolResult(ctx, session, n.seq, excerpt);
            if (res) {
              st.stats.prunes += 1;
              st.stats.freedTokens += res.freed;
              writeTrace({ event: 'cand_tool_excerpt', engine: engineMode, sessionId, seq: n.seq, toolName: n.toolName, ...res });
            }
          }
        }

        const { nodes: postNodes, surfaceTokens: postTokens } = inspectSurface(ctx, session);
        const shouldPage =
          postTokens >= CAND_DRIFT_GUARD_TOKENS ||
          (ttlExpired && postTokens >= CAND_TTL_COMPACT_TOKENS) ||
          (payload.step === 1 && postTokens >= CAND_TASK_COMPACT_TOKENS);

        if (shouldPage) {
          const compactable = postNodes.filter((n) => !n.protected && n.kind !== 'compaction-checkpoint');
          let hotTok = 0;
          let split = compactable.length;
          for (let i = compactable.length - 1; i >= 0; i--) {
            if (hotTok >= CAND_LONG_HOT_TOKENS && i < compactable.length - 2) break;
            hotTok += compactable[i].tokens;
            split = i;
          }
          while (split > 0 && !compactable[split - 1].safeCutAfter) split -= 1;
          const span = compactable.slice(0, split);
          if (span.length >= 2 && span[0].safeCutBefore && span[span.length - 1].safeCutAfter) {
            st.seqCounter += 1;
            const pid = `P${st.seqCounter}`;
            const rawJoined = span.map((n) => `[${n.role}${n.toolName ? `:${n.toolName}` : ''}]\n${n.text}`).join('\n\n');
            st.archive.push({ id: pid, kind: 'conversation', rawText: rawJoined, lines: rawJoined.split(/\r?\n/) });
            const capsule =
              `[ARCHIVED HISTORY ${pid} | ${span.length} messages]\n` +
              'Earlier conversation is retained verbatim in the reversible archive. Relevant exact excerpts will be supplied on demand.';
            const committed = commitColdReplacement(ctx, agent, span, capsule, null);
            if (committed) {
              st.stats.compactions += 1;
              st.stats.freedTokens += committed.freed;
              writeTrace({ event: 'cand_page', engine: engineMode, sessionId, pageId: pid, ...committed });
            }
          }
        }

        // Append-only query-time extractive evidence on new user turn if archive is non-empty
        if (payload.step === 1 && st.archive.length > 0 && Array.isArray(payload.messages) && payload.messages.length > 0) {
          const incomingText = payload.messages.map((m) => flattenBlocks(m?.content)).filter(Boolean).join('\n');
          const evidence = candExtractEvidence(incomingText, st.archive);
          if (evidence) {
            session.append(
              'user/message',
              createUserMessage({ content: [{ type: 'text', text: evidence }] })
            );
            st.stats.recalls += 1;
            writeTrace({ event: 'cand_extractive_recall', engine: engineMode, sessionId, chars: evidence.length });
          }
        }
      }

      const after = inspectSurface(ctx, session);
      writeTrace({
        event: 'pre_step',
        engine: engineMode,
        sessionId,
        turn: payload.turn ?? 0,
        step: payload.step ?? 0,
        surfaceTokensBefore: surfaceTokens,
        surfaceTokensAfter: after.surfaceTokens,
        archivePages: st.archive.length,
        syncMs: Date.now() - t0,
      });
    } catch (err) {
      writeTrace({ event: 'error', engine: engineMode, sessionId, message: err instanceof Error ? err.message : String(err) });
    } finally {
      busySessions.delete(sessionId);
    }

    return next();
  });

  ctx.on('session/event', (session, event) => {
    if (event?.type === 'assistant/message') {
      const u = event.data?.usage;
      writeTrace({
        event: 'assistant_step',
        engine: engineMode,
        sessionId: String(session?.id ?? ''),
        usage: u ?? null,
      });
    }
  });
}
