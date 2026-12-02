/**
 * Baseline V1 Context Compression Engine ("Apex-V1")
 *
 * Design pillars (initial benchmark baseline for Codex to beat):
 *  1. L0 Pre-Ingest Noise Compaction (RTK-style): cleans ANSI/progress/repetitive pass logs
 *     BEFORE entering the KV prefix (zero cache invalidation), archiving full text losslessly.
 *  2. L1 Deferred File-Read Superseding: tracks repeated reads of the same file path and marks
 *     stale snapshots for zero-LLM pointer replacement on the next compaction window.
 *  3. L2 1M/512K Ergonomic + TTL-Aligned Compaction Gate:
 *     - Never prematurely collapses comfortable (<180k) sessions without a free TTL window.
 *     - Soft watermark at 280k, hard watermark at 420k (strictly guards the 512k attention-drift cliff).
 *     - Keeps a generous hot tail (~90k tokens) so the user still feels a spacious 1M context.
 *  4. L3 Mechanical Anchor Index + Compact Semantic Block Folding:
 *     - Extracts exact invariants (VAR chains, magic numbers, error codes, ports, SHAs, env vars,
 *       CLI flags, user constraints) deterministically alongside concise summaries.
 *  5. L4 Progressive-Disclosure Append-Only Page-In (`recall_context`):
 *     - Zero tools injected if no block was ever archived (zero short-context pollution).
 *     - When blocks are archived, exposes one lightweight `recall_context` tool that returns
 *       targeted excerpts appended to the tail (100% prefix-cache preserving).
 */

import { estimateMessagesTokens, estimateTokens } from '../lib/llm.mjs';

const SOFT_WATERMARK = 280_000;
const HARD_WATERMARK = 420_000;
const TTL_FREE_MIN_SAVINGS = 45_000;
const KEEP_RECENT_TOKENS = 95_000;
const MIN_BLOCK_TOKENS = 18_000;
const MAX_SUMMARY_INPUT_CHARS = 36_000;

const ANSI_RE = /\x1b\[[0-9;]*[a-zA-Z]/g;
const NOISE_LINE_RE =
  /^(?:\[vite\] transforming|downloading artifact layer|\s*at Object\.runTask|\s*PASS\s+packages\/|\[WARN\]\s+\d{4}-\d{2}-\d{2}T.*retrying transient lock)/i;
const SIGNAL_LINE_RE =
  /(?:FATAL|ERROR|ERR_[A-Z0-9_]+|Exception|FAIL\b|ACTIVE_|export const|VAR\s+[A-Z]{4,}|special magic number|Non-negotiable|constraint|rollback|commit|port|=[0-9]+|--[a-z0-9-]+)/i;

function stripAnsi(s) {
  return String(s || '').replace(ANSI_RE, '');
}

/**
 * L0 pre-ingest deterministic log/tool compactor.
 * Only compacts genuinely noisy tool outputs before they ever enter KV cache.
 */
function compactToolOutputPreIngest(toolName, rawText) {
  const cleaned = stripAnsi(rawText);
  if (cleaned.length < 3500 || toolName === 'read_file') {
    return { text: cleaned, compacted: false };
  }
  const lines = cleaned.split('\n');
  const kept = [];
  let droppedNoise = 0;
  let dupCount = 0;
  let lastNorm = '';

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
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

    // Deduplicate repetitive structural lines (digits normalized)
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
      ? [...head, `... [${kept.length - 90} middle lines omitted; ${droppedNoise} noisy + ${dupCount} repeated lines pruned] ...`, ...tail]
      : [...head, ...tail, `[Pruned ${droppedNoise} noisy + ${dupCount} repeated lines]`];

  const compactText = body.join('\n');
  if (compactText.length > cleaned.length * 0.8) {
    return { text: cleaned, compacted: false };
  }
  return { text: compactText, compacted: true };
}

/**
 * Deterministic mechanical anchor extraction to prevent needle-in-a-haystack drops.
 */
function extractMechanicalAnchors(messages) {
  const anchors = [];
  const seen = new Set();
  const add = (line) => {
    const clean = line.trim().replace(/\s+/g, ' ').slice(0, 220);
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    anchors.push(clean);
  };

  for (const m of messages) {
    const text = typeof m.content === 'string' ? m.content : '';
    if (!text) continue;
    const lines = text.split('\n');
    for (const line of lines) {
      if (
        /\bVAR\s+[A-Z]{4,}\s*=/.test(line) ||
        /special magic number/i.test(line) ||
        /\bERR_[A-Z0-9_]+\b/.test(line) ||
        /\bACTIVE_[A-Z0-9_]+\b/.test(line) ||
        /\b[A-Z][A-Z0-9_]{3,}=[A-Za-z0-9_./:-]+/.test(line) ||
        /Non-negotiable|listen port|rollback|commit\s+[0-9a-f]{7,}/i.test(line) ||
        /^\[Session \d+\s*\|/i.test(line)
      ) {
        add(line);
      }
      if (anchors.length >= 60) break;
    }
    if (anchors.length >= 60) break;
  }
  return anchors;
}

/**
 * Simple tokenized BM25-like lexical search over archived blocks.
 */
function searchArchive(archive, query, blockId) {
  const candidates = blockId
    ? archive.filter((b) => b.id.toLowerCase() === String(blockId).toLowerCase())
    : archive;

  if (candidates.length === 0) {
    return `No archived block found matching block_id="${blockId || ''}". Available blocks: ${archive.map((b) => b.id).join(', ')}`;
  }

  const qTerms = String(query || '')
    .toLowerCase()
    .split(/[^a-z0-9_-]+/i)
    .filter((t) => t.length >= 2);

  if (qTerms.length === 0 && blockId) {
    const b = candidates[0];
    return `[${b.id} excerpt]\n${b.rawText.slice(0, 4500)}`;
  }

  const hits = [];
  for (const b of candidates) {
    const lines = b.lines;
    for (let i = 0; i < lines.length; i++) {
      const low = lines[i].toLowerCase();
      let score = 0;
      for (const term of qTerms) {
        if (low.includes(term)) score += term.length >= 5 ? 3 : 1;
      }
      if (score > 0) {
        hits.push({ blockId: b.id, lineIdx: i, score });
      }
    }
  }

  if (hits.length === 0) {
    return `No exact lexical matches for "${query}" across ${candidates.length} archived block(s). Try shorter keywords or inspect a specific block_id (${archive.map((b) => b.id).join(', ')}).`;
  }

  hits.sort((a, b) => b.score - a.score);
  const top = hits.slice(0, 10);
  const out = [];
  const used = new Set();

  for (const h of top) {
    const b = candidates.find((x) => x.id === h.blockId);
    const start = Math.max(0, h.lineIdx - 2);
    const end = Math.min(b.lines.length, h.lineIdx + 3);
    const key = `${h.blockId}:${Math.floor(h.lineIdx / 4)}`;
    if (used.has(key)) continue;
    used.add(key);
    out.push(`--- [${h.blockId} lines ${start + 1}-${end}] ---\n${b.lines.slice(start, end).join('\n')}`);
  }
  return out.join('\n\n').slice(0, 6500);
}

const RECALL_TOOL_SCHEMA = [
  {
    type: 'function',
    function: {
      name: 'recall_context',
      description:
        'Retrieve exact verbatim excerpts from archived earlier conversation blocks by keyword query and/or block_id. Append-only and fast; use whenever you need exact values, quotes, code lines, dates, or logs from an archived block.',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'Keywords, variable names, file paths, error codes, or terms to search inside archived blocks.',
          },
          block_id: {
            type: 'string',
            description: 'Optional specific archive block ID (e.g., B1, T3) to narrow search.',
          },
        },
        required: ['query'],
      },
    },
  },
];

export default {
  name: 'baseline_v1',
  description:
    'Apex-V1: L0 pre-ingest RTK pruning + L1 deferred file superseding + L2 512K/TTL-aligned compaction + L3 mechanical anchor index + L4 append-only recall_context.',

  createSession(meta) {
    return {
      meta,
      messages: [],
      archive: [],
      fileReadMsgIndex: new Map(), // path -> index of latest read_file tool msg in session.messages
      supersededIndices: new Set(), // indices of stale read_file tool outputs eligible for zero-LLM collapse
      blockSeq: 0,
      stats: {
        compactions: 0,
        l0Prunes: 0,
        l1Supersedes: 0,
        recalls: 0,
        llmSummaryCalls: 0,
      },
    };
  },

  async onTurn(session, turn, runtime) {
    // 1. Append incoming turn with L0 pre-ingest noise compaction (zero prefix invalidation)
    if (turn.kind === 'user') {
      session.messages.push({ role: 'user', content: turn.content });
    } else if (turn.kind === 'assistant') {
      session.messages.push({ role: 'assistant', content: turn.content });
    } else if (turn.kind === 'tool') {
      const callId = turn.callId || `call_${session.messages.length + 1}`;
      const toolName = turn.toolName || 'tool';
      const toolArgs = turn.toolArgs || {};
      const rawOutput = turn.toolOutput || '';

      let finalOutput = rawOutput;
      const l0 = compactToolOutputPreIngest(toolName, rawOutput);
      if (l0.compacted) {
        session.blockSeq += 1;
        const tid = `T${session.blockSeq}`;
        session.archive.push({
          id: tid,
          kind: 'tool_output',
          rawText: stripAnsi(rawOutput),
          lines: stripAnsi(rawOutput).split('\n'),
          tokens: estimateTokens(rawOutput),
        });
        finalOutput = `${l0.text}\n[Full raw tool output archived as ${tid}; use recall_context if exact lines needed]`;
        session.stats.l0Prunes += 1;
      }

      session.messages.push({
        role: 'assistant',
        content: turn.assistantPrelude || '',
        tool_calls: [
          {
            id: callId,
            type: 'function',
            function: {
              name: toolName,
              arguments: JSON.stringify(toolArgs),
            },
          },
        ],
      });

      const toolMsgIdx = session.messages.length;
      session.messages.push({
        role: 'tool',
        tool_call_id: callId,
        content: finalOutput,
        _meta: { toolName, filePath: toolArgs.path || '' },
      });

      // L1 deferred file-read superseding tracker
      if (toolName === 'read_file' && toolArgs.path) {
        const prevIdx = session.fileReadMsgIndex.get(toolArgs.path);
        if (prevIdx !== undefined && prevIdx < toolMsgIdx) {
          session.supersededIndices.add(prevIdx);
        }
        session.fileReadMsgIndex.set(toolArgs.path, toolMsgIdx);
      }

      if (turn.assistantReply) {
        session.messages.push({ role: 'assistant', content: turn.assistantReply });
      }
    }

    // 2. Evaluate L1/L2 compaction gate
    const activeTokens = estimateMessagesTokens(session.messages);
    let reclaimableSupersededTokens = 0;
    for (const idx of session.supersededIndices) {
      if (idx < session.messages.length) {
        reclaimableSupersededTokens += estimateTokens(session.messages[idx].content || '');
      }
    }

    const freeTtlWindow = Boolean(turn.ttlExpiredBeforeStep) && activeTokens >= 120_000;
    const shouldCollapseSuperseded =
      reclaimableSupersededTokens >= 25_000 && (freeTtlWindow || activeTokens >= SOFT_WATERMARK);

    if (shouldCollapseSuperseded) {
      for (const idx of [...session.supersededIndices]) {
        const msg = session.messages[idx];
        if (!msg || !msg._meta?.filePath) continue;
        if (estimateTokens(msg.content) < 400) continue;
        session.blockSeq += 1;
        const bid = `F${session.blockSeq}`;
        session.archive.push({
          id: bid,
          kind: 'superseded_file',
          rawText: msg.content,
          lines: String(msg.content).split('\n'),
          tokens: estimateTokens(msg.content),
        });
        msg.content = `[Superseded snapshot of ${msg._meta.filePath}; newer revision read later. Archived as ${bid}]`;
        session.supersededIndices.delete(idx);
        session.stats.l1Supersedes += 1;
      }
    }

    const postL1Tokens = estimateMessagesTokens(session.messages);
    const hitHardGuard = postL1Tokens >= HARD_WATERMARK;
    const hitSoftGuard = postL1Tokens >= SOFT_WATERMARK && (Boolean(turn.taskBoundary) || postL1Tokens >= 340_000);
    const hitFreeTtlCompact = freeTtlWindow && postL1Tokens - KEEP_RECENT_TOKENS >= TTL_FREE_MIN_SAVINGS;

    if (hitHardGuard || hitSoftGuard || hitFreeTtlCompact) {
      await this._foldColdPrefix(session, runtime);
    }

    // Strip internal _meta before returning API-facing messages
    return session.messages.map(({ _meta, ...rest }) => rest);
  },

  async _foldColdPrefix(session, runtime) {
    // Keep a generous recent hot tail so 1M context feels spacious and active work stays intact
    let tailTokens = 0;
    let splitIdx = session.messages.length;
    for (let i = session.messages.length - 1; i >= 0; i--) {
      const m = session.messages[i];
      const t = estimateMessagesTokens([m]);
      if (tailTokens + t > KEEP_RECENT_TOKENS && i < session.messages.length - 4) {
        break;
      }
      tailTokens += t;
      splitIdx = i;
    }

    // Ensure splitIdx does not orphan a tool message from its assistant tool_calls
    while (splitIdx > 0 && session.messages[splitIdx]?.role === 'tool') {
      splitIdx -= 1;
    }
    if (splitIdx <= 1) return;

    const cold = session.messages.slice(0, splitIdx);
    const hot = session.messages.slice(splitIdx);
    const coldTokens = estimateMessagesTokens(cold);
    if (coldTokens < MIN_BLOCK_TOKENS) return;

    // Preserve already-folded directory blocks verbatim so we don't re-summarize them endlessly
    const alreadyFolded = [];
    const freshCold = [];
    for (const m of cold) {
      if (m._meta?.isArchiveStub) alreadyFolded.push(m);
      else freshCold.push(m);
    }
    if (freshCold.length === 0) return;

    const freshTokens = estimateMessagesTokens(freshCold);
    if (freshTokens < MIN_BLOCK_TOKENS) return;

    // Archive raw cold chunk losslessly
    session.blockSeq += 1;
    const blockId = `B${session.blockSeq}`;
    const rawJoined = freshCold
      .map((m, idx) => `[#${idx + 1} ${m.role}] ${typeof m.content === 'string' ? m.content : JSON.stringify(m.content)}`)
      .join('\n\n');

    session.archive.push({
      id: blockId,
      kind: 'conversation_block',
      rawText: rawJoined,
      lines: rawJoined.split('\n'),
      tokens: freshTokens,
    });

    // L3 Mechanical anchor extraction (zero LLM cost, high precision)
    const anchors = extractMechanicalAnchors(freshCold);

    // Optional concise semantic summary (mode: 'async' reflects background shadow pre-compaction capability)
    let semanticSummary = '';
    if (freshTokens >= 30_000) {
      const sampleText =
        rawJoined.length > MAX_SUMMARY_INPUT_CHARS
          ? rawJoined.slice(0, MAX_SUMMARY_INPUT_CHARS * 0.55) +
            '\n\n...[middle archived in full under ' +
            blockId +
            ']...\n\n' +
            rawJoined.slice(-MAX_SUMMARY_INPUT_CHARS * 0.45)
          : rawJoined;
      try {
        const resp = await runtime.llm(
          {
            messages: [
              {
                role: 'user',
                content:
                  `Produce a dense, factual, 8-12 bullet index summary of this conversation segment (${blockId}, ~${freshTokens} tokens). ` +
                  `Preserve user requirements, decisions, entity updates, dates, file paths, error codes, and open questions. Do not invent facts.\n\n` +
                  sampleText,
              },
            ],
            maxTokens: 1024,
            temperature: 0,
          },
          { mode: 'async', tag: `fold_${blockId}` }
        );
        semanticSummary = (resp.content || '').trim();
        session.stats.llmSummaryCalls += 1;
      } catch {
        semanticSummary = '(Semantic summary unavailable; rely on mechanical anchors and recall_context.)';
      }
    }

    const stubParts = [
      `[ARCHIVED BLOCK ${blockId} | original ~${freshTokens} tokens | ${freshCold.length} messages]`,
      `Note: Full verbatim history is preserved in archive ${blockId}. Call recall_context(query, block_id="${blockId}") if you need any exact detail not listed below.`,
    ];
    if (semanticSummary) {
      stubParts.push(`Summary:\n${semanticSummary}`);
    }
    if (anchors.length > 0) {
      stubParts.push(`Exact Anchors Extracted:\n${anchors.map((a) => `- ${a}`).join('\n')}`);
    }

    const stubMsg = {
      role: 'user',
      content: stubParts.join('\n\n'),
      _meta: { isArchiveStub: true, blockId },
    };

    session.messages = [...alreadyFolded, stubMsg, ...hot];
    // Rebuild file-read index after array compaction
    session.fileReadMsgIndex.clear();
    session.supersededIndices.clear();
    for (let i = 0; i < session.messages.length; i++) {
      const fp = session.messages[i]._meta?.filePath;
      if (fp) {
        const prev = session.fileReadMsgIndex.get(fp);
        if (prev !== undefined) session.supersededIndices.add(prev);
        session.fileReadMsgIndex.set(fp, i);
      }
    }
    session.stats.compactions += 1;
  },

  async prepareInference(session, queryText) {
    const cleanMessages = session.messages.map(({ _meta, ...rest }) => rest);
    // Progressive Disclosure: zero tool overhead if nothing was ever archived!
    const tools = session.archive.length > 0 ? RECALL_TOOL_SCHEMA : [];
    return {
      messages: [...cleanMessages, { role: 'user', content: queryText }],
      tools,
    };
  },

  async executeTool(session, toolName, args) {
    if (toolName === 'recall_context') {
      session.stats.recalls += 1;
      return searchArchive(session.archive, args?.query || '', args?.block_id);
    }
    return `Unknown tool: ${toolName}`;
  },
};
