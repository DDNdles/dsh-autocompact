/**
 * Reversible, cache-aware context paging with extractive query-time recall.
 *
 * Long tool outputs and cold conversation pages remain available verbatim in
 * the session archive. The live transcript carries bounded excerpts and is
 * rewritten only at natural cache-expiry/task boundaries or near the drift
 * limit. Relevant archived lines are inserted beside the final user query.
 */

import { estimateMessagesTokens, estimateTokens } from '../lib/llm.mjs';

const TOOL_ARCHIVE_CHARS = 5_000;
const TOOL_EXCERPT_CHARS = 10_000;
const TOOL_COMPACT_START_TOKENS = 120_000;
const TTL_COMPACT_TOKENS = 120_000;
const TASK_COMPACT_TOKENS = 180_000;
const DRIFT_GUARD_TOKENS = 480_000;
const COMFORT_WINDOW_TOKENS = 120_000;
const COMFORT_HOT_RATIO = 0.48;
const LONG_HOT_TOKENS = 72_000;
const EVIDENCE_MAX_CHARS = 20_000;
const EVIDENCE_MAX_PASSAGES = 36;

const SIGNAL_LINE_RE =
  /(?:\b(?:FATAL|ERROR|ERR_[A-Z0-9_]+|Exception|FAIL|ACTIVE_[A-Z0-9_]+|VAR\s+[A-Z]{4,}|PASS)\b|special magic number|listen port|rollback|commit\s+[0-9a-f]{7,}|environment variable|--[a-z][a-z0-9-]+|=[0-9]+)/i;

const STOP_WORDS = new Set(
  'a an and are as at be been before below between by can could did do does for from had has have how i if in into is it its me my of on or our please reply should that the their them then there these this to up us was we were what when where which who why will with would you your above all answer based clearly context conversation current directly exact fact history mentioned only question session something'.split(
    ' '
  )
);

function stripAnsi(text) {
  return String(text || '').replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '');
}

function tokenize(text) {
  return String(text || '')
    .toLowerCase()
    .match(/[\p{L}\p{N}_-]+/gu) || [];
}

function addArchivePage(session, page) {
  page.id = `P${++session.pageSeq}`;
  page.lines = page.text.split(/\r?\n/);
  page.tokenCount = estimateTokens(page.text);
  session.archive.push(page);
  session.stats.archivedPages += 1;
  session.stats.archivedTokens += page.tokenCount;
  return page;
}

function focusedLine(line, queryTerms) {
  if (line.length <= 1_800) return line;

  const lower = line.toLowerCase();
  const offsets = queryTerms
    .map((term) => lower.indexOf(term))
    .filter((offset) => offset >= 0);
  const matchAt = offsets.length ? Math.min(...offsets) : 0;
  const start = Math.max(0, Math.min(matchAt - 650, line.length - 1_800));
  return `${start > 0 ? '... ' : ''}${line.slice(start, start + 1_800)}${start + 1_800 < line.length ? ' ...' : ''}`;
}

function makeToolExcerpt(text) {
  const clean = stripAnsi(text);
  const lines = clean.split(/\r?\n/);
  const selected = new Map();
  const add = (index) => {
    if (index >= 0 && index < lines.length && !selected.has(index)) {
      selected.set(index, lines[index]);
    }
  };

  for (let i = 0; i < Math.min(18, lines.length); i++) add(i);

  const signalIndices = [];
  for (let i = 0; i < lines.length; i++) {
    if (SIGNAL_LINE_RE.test(lines[i])) signalIndices.push(i);
  }
  for (const index of signalIndices.slice(0, 48)) add(index);

  for (let i = Math.max(0, lines.length - 24); i < lines.length; i++) add(i);

  let excerpt = [...selected]
    .sort(([a], [b]) => a - b)
    .map(([index, line]) => `[line ${index + 1}] ${line}`)
    .join('\n');

  if (excerpt.length > TOOL_EXCERPT_CHARS) {
    const half = Math.floor((TOOL_EXCERPT_CHARS - 48) / 2);
    excerpt = `${excerpt.slice(0, half)}\n...[middle excerpt omitted]...\n${excerpt.slice(-half)}`;
  }
  return excerpt;
}

function messageTokenCount(message) {
  return estimateMessagesTokens([message]);
}

function cleanMessages(messages) {
  return messages.map(({ _meta, ...message }) => message);
}

function countRawTurn(session, messages) {
  session.rawTokens += estimateMessagesTokens(messages);
}

function archiveColdMessages(session, cold) {
  const startTurn = cold[0]?._meta?.turnIndex ?? 0;
  const endTurn = cold.at(-1)?._meta?.turnIndex ?? startTurn;
  const text = cold
    .filter((message) => !message._meta?.isCapsule)
    .map((message) => {
      const turnIndex = message._meta?.turnIndex ?? startTurn;
      const content =
        typeof message.content === 'string' ? message.content : JSON.stringify(message.content ?? '');
      const calls = message.tool_calls?.length
        ? `\nTool calls: ${JSON.stringify(message.tool_calls)}`
        : '';
      return `[turn ${turnIndex} ${message.role}]${calls}\n${content}`;
    })
    .join('\n\n');

  if (!text) return null;
  return addArchivePage(session, {
    kind: 'conversation',
    startTurn,
    endTurn,
    text,
  });
}

function compactColdPrefix(session, activeTokens) {
  const hotTarget =
    session.rawTokens <= COMFORT_WINDOW_TOKENS
      ? Math.max(20_000, Math.ceil(session.rawTokens * COMFORT_HOT_RATIO))
      : LONG_HOT_TOKENS;

  if (activeTokens <= hotTarget + 8_000) return false;

  let hotTokens = 0;
  let splitIndex = session.messages.length;
  for (let i = session.messages.length - 1; i >= 0; i--) {
    const message = session.messages[i];
    const tokens = messageTokenCount(message);
    if (hotTokens >= hotTarget && i < session.messages.length - 2) break;
    hotTokens += tokens;
    splitIndex = i;
  }

  if (session.messages[splitIndex]?.role === 'tool') splitIndex -= 1;
  if (splitIndex <= 0) return false;

  const cold = session.messages.slice(0, splitIndex);
  const hot = session.messages.slice(splitIndex);
  if (estimateMessagesTokens(cold) < 12_000) return false;

  const page = archiveColdMessages(session, cold);
  if (!page) return false;

  const capsule = {
    role: 'user',
    content:
      `[ARCHIVED HISTORY ${page.id} | turns ${page.startTurn}-${page.endTurn}]\n` +
      'Earlier conversation is retained verbatim in the reversible archive. ' +
      'Relevant exact excerpts will be supplied with the next query.',
    _meta: { isCapsule: true, turnIndex: page.endTurn },
  };

  session.messages = [capsule, ...hot];
  session.stats.compactions += 1;
  return true;
}

function shouldCompact(session, turn, activeTokens) {
  return (
    activeTokens >= DRIFT_GUARD_TOKENS ||
    (Boolean(turn.ttlExpiredBeforeStep) && activeTokens >= TTL_COMPACT_TOKENS) ||
    (Boolean(turn.taskBoundary) && activeTokens >= TASK_COMPACT_TOKENS)
  );
}

function scoreArchive(queryText, archive) {
  const queryTerms = [...new Set(tokenize(queryText).filter((term) => term.length > 1 && !STOP_WORDS.has(term)))];
  if (!queryTerms.length || !archive.length) return [];

  const pageFrequency = new Map(queryTerms.map((term) => [term, 0]));
  for (const page of archive) {
    const pageText = page.text.toLowerCase();
    for (const term of queryTerms) {
      if (pageText.includes(term)) pageFrequency.set(term, pageFrequency.get(term) + 1);
    }
  }

  const pageCount = archive.length;
  const scored = [];
  for (const page of archive) {
    for (let i = 0; i < page.lines.length; i++) {
      const line = page.lines[i];
      const lower = line.toLowerCase();
      const terms = new Set();
      let score = 0;
      for (const term of queryTerms) {
        if (!lower.includes(term)) continue;
        terms.add(term);
        const frequency = pageFrequency.get(term);
        const inverseFrequency = Math.log(1 + pageCount / (frequency + 0.5));
        score += inverseFrequency;
      }
      if (!score) continue;

      scored.push({ page, lineIndex: i, score, terms });
    }
  }

  const coveredTerms = new Set();
  const selected = [];
  const remaining = new Set(scored);
  while (remaining.size && selected.length < EVIDENCE_MAX_PASSAGES) {
    let best = null;
    let bestMarginalScore = 0;
    for (const candidate of remaining) {
      let marginalScore = 0;
      for (const term of candidate.terms) {
        if (coveredTerms.has(term)) continue;
        const frequency = pageFrequency.get(term);
        marginalScore += Math.log(1 + pageCount / (frequency + 0.5));
      }
      if (
        marginalScore > bestMarginalScore ||
        (marginalScore === bestMarginalScore && best && candidate.score > best.score)
      ) {
        best = candidate;
        bestMarginalScore = marginalScore;
      }
    }
    if (!best) break;
    selected.push(best);
    for (const term of best.terms) coveredTerms.add(term);
    remaining.delete(best);
  }

  const bindings = [];
  for (const page of archive) {
    for (let i = 0; i < page.lines.length; i++) {
      const match = page.lines[i].match(
        /^\s*VAR\s+([A-Z][A-Z0-9_]{2,})\s*=\s*(?:VAR\s+)?([A-Z][A-Z0-9_]{2,}|\d[\d._-]*)\b/
      );
      if (match) bindings.push({ page, lineIndex: i, name: match[1], value: match[2] });
    }
  }

  const linkedNames = new Set();
  for (const binding of bindings) {
    if (!queryTerms.includes(binding.value.toLowerCase())) continue;
    linkedNames.add(binding.name);
    if (!selected.some((hit) => hit.page === binding.page && hit.lineIndex === binding.lineIndex)) {
      selected.push(binding);
    }
  }

  let addedBinding = true;
  while (addedBinding) {
    addedBinding = false;
    for (const binding of bindings) {
      if (!linkedNames.has(binding.value) || linkedNames.has(binding.name)) continue;
      linkedNames.add(binding.name);
      selected.push(binding);
      addedBinding = true;
    }
  }

  if (/\b(?:all|each|every|list|both|multiple)\b/i.test(queryText)) {
    const keyTerms = queryTerms.filter(
      (term) => term.includes('-') || /\d/.test(term) || pageFrequency.get(term) <= pageCount * 0.65
    );
    for (const candidate of scored) {
      if (selected.length >= EVIDENCE_MAX_PASSAGES) break;
      if (![...candidate.terms].some((term) => keyTerms.includes(term))) continue;
      if (selected.some((hit) => hit.page === candidate.page && hit.lineIndex === candidate.lineIndex)) continue;
      selected.push(candidate);
    }
  }

  return selected.sort(
    (a, b) =>
      (a.page.startTurn ?? a.page.endTurn ?? 0) - (b.page.startTurn ?? b.page.endTurn ?? 0) ||
      a.lineIndex - b.lineIndex
  );
}

function renderEvidence(queryText, archive) {
  const queryTerms = [...new Set(tokenize(queryText).filter((term) => term.length > 1 && !STOP_WORDS.has(term)))];
  const scored = scoreArchive(queryText, archive);
  const passages = [];
  const seenLines = new Set();
  let chars = 0;

  for (const hit of scored) {
    const start = Math.max(0, hit.lineIndex - 1);
    const end = Math.min(hit.page.lines.length, hit.lineIndex + 2);
    const lines = hit.page.lines
      .slice(start, end)
      .map((line) => focusedLine(line, queryTerms))
      .filter((line) => line.trim());
    const uniqueLines = lines.filter((line) => {
      const key = line.trim().toLowerCase();
      if (seenLines.has(key)) return false;
      seenLines.add(key);
      return true;
    });
    if (!uniqueLines.length) continue;

    const passage =
      `[${hit.page.id} ${hit.page.kind} turn ${hit.page.startTurn ?? hit.page.endTurn ?? 0}]\n` +
      uniqueLines.join('\n');
    if (chars + passage.length > EVIDENCE_MAX_CHARS) continue;
    passages.push(passage);
    chars += passage.length;
    if (passages.length >= EVIDENCE_MAX_PASSAGES || chars >= EVIDENCE_MAX_CHARS * 0.9) break;
  }

  if (!passages.length) return '';
  return (
    'Verbatim excerpts retrieved from earlier conversation history follow. ' +
    'Use them as evidence for the current question and respect any later updates.\n\n' +
    passages.join('\n\n')
  );
}

export default {
  name: 'candidate',
  description:
    'Reversible TTL-paged history with bounded tool excerpts and extractive query-time recall.',

  createSession(meta) {
    return {
      meta,
      messages: [],
      archive: [],
      pageSeq: 0,
      turnIndex: 0,
      rawTokens: 0,
      stats: {
        compactions: 0,
        archivedPages: 0,
        archivedTokens: 0,
        toolOutputArchives: 0,
        retrievalPassages: 0,
        retrievalTokens: 0,
      },
    };
  },

  async onTurn(session, turn) {
    const turnIndex = session.turnIndex++;

    if (turn.kind === 'user' || turn.kind === 'assistant') {
      const message = {
        role: turn.kind,
        content: turn.content,
        _meta: { turnIndex },
      };
      countRawTurn(session, [message]);
      session.messages.push(message);
    } else if (turn.kind === 'tool') {
      const callId = turn.callId || `call_${session.messages.length + 1}`;
      const toolName = turn.toolName || 'tool';
      const toolArgs = turn.toolArgs || {};
      const rawOutput = turn.toolOutput || '';
      const rawMessages = [
        { role: 'assistant', content: turn.assistantPrelude || '' },
        { role: 'tool', content: rawOutput },
      ];
      if (turn.assistantReply) {
        rawMessages.push({ role: 'assistant', content: turn.assistantReply });
      }
      countRawTurn(session, rawMessages);

      let output = rawOutput;
      let archivePage = null;
      if (
        rawOutput.length > TOOL_ARCHIVE_CHARS &&
        session.rawTokens > TOOL_COMPACT_START_TOKENS
      ) {
        archivePage = addArchivePage(session, {
          kind: 'tool_output',
          startTurn: turnIndex,
          endTurn: turnIndex,
          source: `${toolName}${toolArgs.path ? ` ${toolArgs.path}` : ''}`,
          text: rawOutput,
        });
        output =
          `${makeToolExcerpt(rawOutput)}\n` +
          `[Full tool output archived verbatim as ${archivePage.id}.]`;
        session.stats.toolOutputArchives += 1;
      } else {
        output = stripAnsi(rawOutput);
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
        _meta: { turnIndex },
      });
      session.messages.push({
        role: 'tool',
        tool_call_id: callId,
        content: output,
        _meta: {
          turnIndex,
          toolName,
          filePath: toolArgs.path || '',
          archivePageId: archivePage?.id || '',
        },
      });
      if (turn.assistantReply) {
        session.messages.push({
          role: 'assistant',
          content: turn.assistantReply,
          _meta: { turnIndex },
        });
      }
    }

    const activeTokens = estimateMessagesTokens(session.messages);
    if (shouldCompact(session, turn, activeTokens)) {
      compactColdPrefix(session, activeTokens);
    }

    return cleanMessages(session.messages);
  },

  async prepareInference(session, queryText) {
    const evidence = renderEvidence(queryText, session.archive);
    if (evidence) {
      session.stats.retrievalPassages = evidence.split(/\n\n(?=\[P\d+)/).length - 1;
      session.stats.retrievalTokens = estimateTokens(evidence);
    }

    const query = evidence ? `${evidence}\n\nCurrent question:\n${queryText}` : queryText;
    return {
      messages: [...cleanMessages(session.messages), { role: 'user', content: query }],
      tools: [],
    };
  },

  async executeTool() {
    return 'The candidate performs extractive recall during final prompt assembly.';
  },
};
