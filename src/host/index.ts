import {
  compactWithNativeEngine,
  flattenContentBlocks,
  inspectSurface,
  reviewIsNewTask,
} from './compact.js';

export const name = 'dsh-autocompact';

export const inject = ['llm', 'tools', 'compaction'];

export function apply(ctx: any) {
  const turnBySession = new Map<string, number>();
  const busySessions = new Set<string>();

  // 1. Register model-callable `compact_context` tool (delegates to DSH native compaction)
  ctx.effect(
    () =>
      ctx.tools.register({
        name: 'compact_context',
        description:
          'Compact earlier conversation history via DSH native compaction. Only call this when explicitly finishing an unrelated task or switching topics inside one long conversation.',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            reason: { type: 'string', description: 'Short reason for compacting now.' },
          },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            required: ['ok', 'message'],
            properties: {
              ok: { type: 'boolean' },
              message: { type: 'string' },
            },
          },
          render: (_args: unknown, value: unknown) => {
            const v = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
            const text = typeof v.message === 'string' && v.message ? v.message : v.ok ? 'Compacted.' : 'Failed.';
            return [{ type: 'text', text }];
          },
        },
        async execute(_args: Record<string, unknown>, exec: any) {
          const agent = exec?.agent;
          const sessionId = String(agent?.session?.id ?? '');
          if (!agent || !sessionId) {
            return { ok: false, message: 'No active session available.' };
          }
          if (busySessions.has(sessionId)) {
            return { ok: false, message: 'Compaction already in progress.' };
          }
          busySessions.add(sessionId);
          try {
            const result = await compactWithNativeEngine(ctx, agent, {
              currentTurn: turnBySession.get(sessionId) ?? 0,
              signal: exec.signal,
            });
            return { ok: result.compacted, message: result.message };
          } catch (error) {
            return { ok: false, message: error instanceof Error ? error.message : String(error) };
          } finally {
            busySessions.delete(sessionId);
          }
        },
      }),
    'dsh-autocompact: compact_context tool',
  );

  // 2. On each new user turn, ask primary model if it starts a new task -> compact via DSH native compaction
  ctx.on('agent/pre-step', async (payload: any, next: () => Promise<any>) => {
    const agent = payload?.agent;
    const sessionId = String(agent?.session?.id ?? '');
    if (!agent || !sessionId || payload?.signal?.aborted || busySessions.has(sessionId)) {
      return next();
    }

    const turn = typeof payload.turn === 'number' ? payload.turn : (turnBySession.get(sessionId) ?? 0);
    const step = typeof payload.step === 'number' ? payload.step : 1;
    turnBySession.set(sessionId, turn);

    if (step !== 1) return next();

    const incomingMessages = Array.isArray(payload.messages) ? payload.messages : [];
    const incomingUserText = incomingMessages
      .filter((m: any) => !m?.source?.kind || m.source.kind === 'user')
      .map((m: any) => flattenContentBlocks(m?.content))
      .filter(Boolean)
      .join('\n')
      .trim();

    if (!incomingUserText) return next();

    busySessions.add(sessionId);
    try {
      const nodes = inspectSurface(agent.session, turn);
      const isNewTask = await reviewIsNewTask(ctx, agent, nodes, turn, incomingUserText, payload.signal);
      if (isNewTask) {
        const result = await compactWithNativeEngine(ctx, agent, {
          currentTurn: turn,
          excludeIncomingText: incomingUserText,
          signal: payload.signal,
        });
        if (result.compacted) {
          ctx.logger?.info?.(`[dsh-autocompact] new-task native compaction: ${result.message}`);
        }
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      ctx.logger?.warn?.(`[dsh-autocompact] new-task review/compaction skipped: ${msg}`);
    } finally {
      busySessions.delete(sessionId);
    }

    return next();
  });

  ctx.logger?.info?.('[dsh-autocompact] active (native-compaction compact_context tool + new-task review)');
}
