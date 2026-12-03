/**
 * Reversible, cache-aware context paging with extractive query-time recall.
 *
 * Long tool outputs and cold conversation pages remain available verbatim in
 * the session archive. The live transcript carries bounded excerpts and is
 * rewritten only at natural cache-expiry/task boundaries or near the drift
 * limit. Relevant archived lines are inserted beside the final user query.
 */

import { estimateMessagesTokens, estimateTokens } from '../lib/llm.mjs';
import {
  candidateToolArchiveChars,
  extractCandidateEvidence,
  makeCandidateToolExcerpt,
} from '../lib/candidate-context.mjs';

const TTL_COMPACT_TOKENS = 120_000;
const TASK_COMPACT_TOKENS = 180_000;
const DRIFT_GUARD_TOKENS = 480_000;
const TOOL_COMPACT_START_TOKENS = 120_000;
const COMFORT_WINDOW_TOKENS = 120_000;
const COMFORT_HOT_RATIO = 0.48;
const LONG_HOT_TOKENS = 72_000;
const EVIDENCE_MAX_CHARS = 20_000;
const EVIDENCE_MAX_PASSAGES = 36;

function stripAnsi(text) {
  return String(text || '').replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '');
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

function renderEvidence(queryText, archive) {
  return extractCandidateEvidence(queryText, archive, {
    maxChars: EVIDENCE_MAX_CHARS,
    maxPassages: EVIDENCE_MAX_PASSAGES,
  });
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
        rawOutput.length > candidateToolArchiveChars &&
        session.rawTokens > TOOL_COMPACT_START_TOKENS
      ) {
        const pageId = `P${session.pageSeq + 1}`;
        const excerptText = makeCandidateToolExcerpt(rawOutput);
        const excerpt = `${excerptText}\n[Full tool output archived verbatim as ${pageId}.]`;
        if (excerpt.length < rawOutput.length) {
          archivePage = addArchivePage(session, {
            kind: 'tool_output',
            startTurn: turnIndex,
            endTurn: turnIndex,
            source: `${toolName}${toolArgs.path ? ` ${toolArgs.path}` : ''}`,
            text: rawOutput,
          });
          output = `${excerptText}\n[Full tool output archived verbatim as ${archivePage.id}.]`;
          session.stats.toolOutputArchives += 1;
        } else {
          output = stripAnsi(rawOutput);
        }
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
