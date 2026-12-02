/**
 * Raw baseline engine (no compression, no pruning, no tools).
 * Passes the full verbatim conversation history directly to the 1M-window model.
 */

export default {
  name: 'raw',
  description: 'Verbatim uncompacted full-context baseline (no pruning, no compaction, no extra tools).',

  createSession(meta) {
    return {
      meta,
      messages: [],
      stats: { compactions: 0, prunes: 0, recalls: 0 },
    };
  },

  async onTurn(session, turn) {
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
      session.messages.push({
        role: 'tool',
        tool_call_id: callId,
        content: turn.toolOutput || '',
      });
      if (turn.assistantReply) {
        session.messages.push({ role: 'assistant', content: turn.assistantReply });
      }
    }
    return session.messages;
  },

  async prepareInference(session, queryText) {
    return {
      messages: [...session.messages, { role: 'user', content: queryText }],
      tools: [],
    };
  },

  async executeTool() {
    return 'No tools registered in raw engine.';
  },
};
