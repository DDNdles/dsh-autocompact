/**
 * Faithful reproduction of DSH Native Compaction:
 *   - @deepseek-ai/dsh-compaction-tool-result-pruner
 *       thresholdChars = 8192, headChars = 4096, tailChars = 1024
 *       marker = "\n\n[... tool result middle pruned ...]\n\n"
 *   - @deepseek-ai/dsh-compaction-basic
 *       thresholdRatio = 0.80, retainRatio = 0.16, headroomTokens = 65536
 *       cache-reusing summarization (replays prefix + appends COMPACTION_INSTRUCTION as final user message)
 *       replaces cold span with <compacted-summary>...</compacted-summary>
 */

import { estimateMessagesTokens } from '../lib/llm.mjs';

const PRUNE_MARKER = '\n\n[... tool result middle pruned ...]\n\n';
const PRUNE_THRESHOLD_CHARS = 8192;
const PRUNE_HEAD_CHARS = 4096;
const PRUNE_TAIL_CHARS = 1024;

const DEFAULT_THRESHOLD_RATIO = 0.8;
const DEFAULT_RETAIN_RATIO = 0.16;
const HEADROOM_TOKENS = 65536;

const SUMMARY_OPEN_TAG = '<compacted-summary>';
const SUMMARY_CLOSE_TAG = '</compacted-summary>';

const COMPACTION_INSTRUCTION = [
  'You are now acting as a compaction engine for this AI coding assistant. Condense the conversation ABOVE into a structured checkpoint that lets another model resume the work with no loss of essential context.',
  '',
  'Output EXACTLY the Markdown structure below: keep every section, in order. Use terse bullets, not prose paragraphs. Write "(none)" for an empty section — never drop a section.',
  '',
  '## Primary Request and Intent',
  '- [the user\'s original and evolving goals; quote verbatim where the exact wording matters]',
  '',
  '## Key Technical Concepts',
  '- [technologies, frameworks, patterns, and conventions in play]',
  '',
  '## Files and Code',
  '- [exact path: why it matters, key changes or snippets]',
  '',
  '## Errors and Fixes',
  '- [error: how it was resolved, plus any related user feedback]',
  '',
  '## Pending Jobs',
  '- [explicitly requested work not yet completed]',
  '',
  '## Current Work',
  '- [precisely what was in progress at this checkpoint]',
  '',
  '## Next Step',
  '- [the single next action, directly in line with the most recent request, or "(none)"]',
  '',
  '## Critical Context',
  '- [decisions and their rationale, constraints, user preferences, open questions, data needed to continue]',
  '',
  'Rules:',
  '- Write concise English engineering prose. Preserve exact file paths, commands, error strings, identifiers, numeric values, function signatures, and syntax fragments.',
  '- Capture user feedback and explicit instructions faithfully, especially corrections.',
  '- Do NOT mention this summarization request or that the context was compacted.',
  '- Output only the checkpoint text: do not call any tool or take any other action.',
  `- If the conversation already contains a ${SUMMARY_OPEN_TAG} block, it is a PRIOR checkpoint. Do not copy it forward verbatim: preserve still-true facts, drop stale ones, and merge newer information into a single consolidated summary under the same structure.`,
].join('\n');

const CHECKPOINT_PREAMBLE =
  'This is an automatically generated checkpoint condensing an earlier span of the conversation to free up context. Treat the captured context as established background and build on it without restating it. Continue the task directly from the messages that follow, without acknowledging this checkpoint.';

function dshPruneToolResult(text) {
  const pts = Array.from(String(text || ''));
  if (pts.length <= PRUNE_THRESHOLD_CHARS) return { text: String(text || ''), pruned: false };
  const head = pts.slice(0, PRUNE_HEAD_CHARS).join('');
  const tail = pts.slice(pts.length - PRUNE_TAIL_CHARS).join('');
  return { text: head + PRUNE_MARKER + tail, pruned: true };
}

export default {
  name: 'dsh_native',
  description:
    'Faithful DSH built-in baseline: tool-result-pruner (8192->4096+1024 head/tail cut) + compaction-basic (80% threshold, 16% tail retain, cache-reusing 8-section summary).',

  createSession(meta) {
    const contextWindow = meta.contextWindow || 1_000_000;
    const messageBudget = contextWindow - 16384;
    const pressureBudget = messageBudget - HEADROOM_TOKENS;
    const thresholdTokens = Math.floor(Math.min(contextWindow * DEFAULT_THRESHOLD_RATIO, pressureBudget));
    const retainTokens = Math.floor(messageBudget * DEFAULT_RETAIN_RATIO);

    return {
      meta,
      thresholdTokens,
      retainTokens,
      messages: [],
      stats: {
        prunes: 0,
        compactions: 0,
      },
    };
  },

  async onTurn(session, turn, runtime) {
    if (turn.kind === 'user') {
      session.messages.push({ role: 'user', content: turn.content });
    } else if (turn.kind === 'assistant') {
      session.messages.push({ role: 'assistant', content: turn.content });
    } else if (turn.kind === 'tool') {
      const callId = turn.callId || `call_${session.messages.length + 1}`;
      session.messages.push({
        role: 'assistant',
        content: turn.assistantPrelude || '',
        tool_calls: [
          {
            id: callId,
            type: 'function',
            function: {
              name: turn.toolName || 'tool',
              arguments: JSON.stringify(turn.toolArgs || {}),
            },
          },
        ],
      });
      const pr = dshPruneToolResult(turn.toolOutput || '');
      if (pr.pruned) session.stats.prunes += 1;
      session.messages.push({
        role: 'tool',
        tool_call_id: callId,
        content: pr.text,
      });
      if (turn.assistantReply) {
        session.messages.push({ role: 'assistant', content: turn.assistantReply });
      }
    }

    // DSH compaction-basic pressure trigger (default 80% of 1M = 800k)
    const activeTokens = estimateMessagesTokens(session.messages);
    if (activeTokens >= session.thresholdTokens) {
      await this._compactBasic(session, runtime);
    }

    return session.messages;
  },

  async _compactBasic(session, runtime) {
    // Retain ~16% verbatim tail
    let tailTokens = 0;
    let splitIdx = session.messages.length;
    for (let i = session.messages.length - 1; i >= 0; i--) {
      const t = estimateMessagesTokens([session.messages[i]]);
      if (tailTokens + t > session.retainTokens && i < session.messages.length - 2) break;
      tailTokens += t;
      splitIdx = i;
    }
    while (splitIdx > 0 && session.messages[splitIdx]?.role === 'tool') {
      splitIdx -= 1;
    }
    if (splitIdx <= 1) return;

    const toCompact = session.messages.slice(0, splitIdx);
    const tail = session.messages.slice(splitIdx);

    // DSH cache-reusing summarization: replay prefix + append COMPACTION_INSTRUCTION
    const resp = await runtime.llm(
      {
        messages: [...toCompact, { role: 'user', content: COMPACTION_INSTRUCTION }],
        maxTokens: 4096,
        temperature: 0,
      },
      { mode: 'sync', tag: 'dsh_basic_compact' }
    );

    const summary = (resp.content || '').trim();
    if (!summary) return;

    const replacement = {
      role: 'user',
      content: `${CHECKPOINT_PREAMBLE}\n\n${SUMMARY_OPEN_TAG}\n${summary}\n${SUMMARY_CLOSE_TAG}`,
    };
    session.messages = [replacement, ...tail];
    session.stats.compactions += 1;
  },

  async prepareInference(session, queryText) {
    return {
      messages: [...session.messages, { role: 'user', content: queryText }],
      tools: [],
    };
  },

  async executeTool() {
    return 'No tools registered in dsh_native engine.';
  },
};
