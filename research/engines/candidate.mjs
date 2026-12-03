/**
 * Reversible, cache-aware context paging with extractive query-time recall.
 *
 * Original tool results and cold pages remain in a per-session archive.
 * Log reduction happens on ingress. Paging is reserved for idle cache
 * boundaries or pressure near the drift limit.
 */

import { estimateTokens } from '../lib/llm.mjs';
import { compactCandidateToolOutput, extractCandidateEvidence } from '../lib/candidate-context.mjs';
import {
  CANDIDATE_COMFORT_TOKENS,
  canTrimIdleTask,
  candidatePagingReason,
  candidateRecallBudget,
  estimateCandidateText,
  selectCandidatePage,
} from '../lib/candidate-policy.mjs';

function addArchivePage(session, page) {
  page.id = `P${++session.pageSeq}`;
  page.lines = page.text.split(/\r?\n/);
  page.tokenCount = estimateTokens(page.text);
  session.archive.push(page);
  session.stats.archivedPages += 1;
  session.stats.archivedTokens += page.tokenCount;
  return page;
}

function pricedMessage(message, turnIndex) {
  const text = typeof message.content === 'string' ? message.content : JSON.stringify(message.content ?? '');
  const calls = message.tool_calls ? JSON.stringify(message.tool_calls) : '';
  return {
    ...message,
    _meta: {
      turnIndex,
      tokens: 6 + estimateCandidateText(text) + estimateCandidateText(calls),
      nominalTokens: 6 + estimateTokens(text) + estimateTokens(calls),
      safeBefore: message.role !== 'tool',
      safeAfter: !message.tool_calls?.length,
    },
  };
}

function cleanMessages(messages) {
  return messages.map(({ _meta, ...message }) => message);
}

function nominalHistoryTokens(session) {
  return session.messages.reduce((total, message) => total + message._meta.nominalTokens, 0);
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

function compactColdPrefix(session, reason) {
  const range = reason === 'task-boundary'
    ? { start: 0, end: session.messages.length }
    : selectCandidatePage(session.messages.map((message) => message._meta), reason, session.meta.driftLimit);
  if (!range) return false;

  const page = archiveColdMessages(session, session.messages.slice(range.start, range.end));
  if (!page) return false;

  const capsule = pricedMessage({
    role: 'user',
    content:
      `[ARCHIVED HISTORY ${page.id} | turns ${page.startTurn}-${page.endTurn}]\n` +
      'Relevant excerpts from this earlier conversation may appear with a later question.',
  }, page.endTurn);
  capsule._meta.isCapsule = true;

  session.messages.splice(range.start, range.end - range.start, capsule);
  session.stats.compactions += 1;
  return true;
}

function activePromptTokens(session) {
  return session.messages.reduce((total, message) => total + message._meta.tokens, 0);
}

function fitHistory(session, { cacheCold = false, idleTask = false, pendingTokens = 0 } = {}) {
  const driftLimit = session.meta.driftLimit;
  let active = activePromptTokens(session);
  if (cacheCold && candidatePagingReason(active + pendingTokens, false, driftLimit) !== 'pressure') {
    const nominal = nominalHistoryTokens(session);
    if (candidatePagingReason(nominal, true, driftLimit) === 'cache-idle') {
      compactColdPrefix(session, 'cache-idle');
      active = activePromptTokens(session);
    } else if (idleTask && canTrimIdleTask(nominal, session.stepsSinceExpiry)) {
      // A long stretch of cached requests makes retaining every completed task
      // expensive even at 50:1. Only a known idle boundary permits this trim.
      compactColdPrefix(session, 'idle-task');
      active = activePromptTokens(session);
    }
  }
  while (candidatePagingReason(active + pendingTokens, false, driftLimit) === 'pressure' &&
         compactColdPrefix(session, 'pressure')) {
    active = activePromptTokens(session);
  }
  return active;
}

export default {
  name: 'candidate',
  description:
    'Reversible history paging with ingress log reduction and extractive query-time recall.',

  createSession(meta) {
    return {
      meta,
      messages: [],
      archive: [],
      pageSeq: 0,
      turnIndex: 0,
      admittedTokens: 0,
      stepsSinceExpiry: 0,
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
    const push = (message) => {
      const priced = pricedMessage(message, turnIndex);
      session.admittedTokens += priced._meta.nominalTokens;
      session.messages.push(priced);
    };

    if (turn.kind === 'user' || turn.kind === 'assistant') {
      // A declared new task has no live suffix to reprice. Its short archive
      // checkpoint is the only warm-cache miss caused by retiring completed work.
      if (turn.kind === 'user' && turn.taskBoundary &&
          session.admittedTokens >= CANDIDATE_COMFORT_TOKENS && nominalHistoryTokens(session) >= 20_000) {
        compactColdPrefix(session, 'task-boundary');
      }
      push({ role: turn.kind, content: turn.content });
    } else if (turn.kind === 'tool') {
      const callId = turn.callId || `call_${turnIndex + 1}`;
      const toolName = turn.toolName || 'tool';
      const toolArgs = turn.toolArgs || {};
      const rawOutput = turn.toolOutput || '';
      const reduced = compactCandidateToolOutput({
        toolName,
        toolArgs,
        text: rawOutput,
        isError: turn.isError,
        archiveId: `P${session.pageSeq + 1}`,
      });
      if (reduced) {
        addArchivePage(session, { kind: `tool_output:${toolName}`, startTurn: turnIndex, endTurn: turnIndex, text: rawOutput });
        session.stats.toolOutputArchives += 1;
      }

      push({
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
      push({
        role: 'tool',
        tool_call_id: callId,
        content: reduced?.text ?? rawOutput,
      });
      if (turn.assistantReply) {
        push({ role: 'assistant', content: turn.assistantReply });
      }
    }

    fitHistory(session, {
      cacheCold: Boolean(turn.ttlExpiredBeforeStep),
      idleTask: Boolean(turn.taskBoundary),
    });
    if (turn.ttlExpiredBeforeStep) session.stepsSinceExpiry = 0;
    if (turn.kind === 'user' || turn.kind === 'tool') session.stepsSinceExpiry += 1;
    return cleanMessages(session.messages);
  },

  async prepareInference(session, queryText) {
    const queryTokens = 12 + estimateCandidateText(queryText);
    const active = fitHistory(session, { pendingTokens: queryTokens });
    const maxChars = candidateRecallBudget(active + queryTokens, 20_000, session.meta.driftLimit);
    const evidence = extractCandidateEvidence(queryText, session.archive, { maxChars });
    if (evidence) {
      session.stats.retrievalPassages = evidence.match(/^\[P\d+ /gm)?.length ?? 0;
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
