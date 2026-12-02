import path from 'node:path';
import Schema from '@deepseek-ai/schemastery';
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths';
import { SessionSeq } from '@deepseek-ai/dsh-session';
import {
  applyRtkPrunes,
  compactHistory,
  flattenContentBlocks,
  inspectSurface,
  reviewIsNewTask,
} from './compact.js';
import { AutocompactRpcService, type AutocompactRpcResult } from './rpc.js';
import { SavingsTracker } from './savings.js';
import { SettingsStore, type AutocompactSettingsPatch } from './settings.js';

export const name = 'dsh-autocompact';

export const inject = ['llm', 'tokenMeter', 'sessions', 'tools', 'typertGateway', 'agents'];

export const Config = Schema.object({
  dataDir: Schema.string().default(''),
});

function isOwnerOrLocal(peer: unknown): boolean {
  if (!peer || typeof peer !== 'object') return true;
  const principal = (peer as any).principal;
  if (!principal || typeof principal !== 'object') return true;
  return principal.kind === 'owner';
}

export async function apply(ctx: any, config: { dataDir?: string } = {}) {
  const dataDir = path.join(config.dataDir || resolveDshHome(), 'dsh-autocompact');
  const settingsStore = new SettingsStore(dataDir);
  const savings = new SavingsTracker(dataDir);
  await settingsStore.load();
  await savings.load();

  const turnBySession = new Map<string, number>();
  const activeAgents = new Map<string, any>();
  const busySessions = new Set<string>();
  const hydratedSessions = new Set<string>();

  ctx.effect(() => () => savings.close(), 'dsh-autocompact: close savings');

  function hydrateSession(session: any): void {
    const sessionId = String(session?.id ?? '');
    if (!sessionId || savings.hasSession(sessionId) || hydratedSessions.has(sessionId)) return;
    if (typeof session?.eventAt !== 'function') return;
    const maxSeq = typeof session?.seq === 'number' ? session.seq : 0;
    if (maxSeq <= 0) return;
    hydratedSessions.add(sessionId);

    let compactionCount = 0;
    let pruneCount = 0;
    let directTokensReduced = 0;
    let activeReducedTokensPerStep = 0;
    let auxTokensSpent = 0;
    let observedInputTokens = 0;
    let cumulativeInputTokensSaved = 0;
    let lastTime = Date.now();

    const estimateReplacement = (startSeq: number, expectedType: 'tool/result' | 'user/message'): number => {
      const limit = Math.min(maxSeq, startSeq + 4);
      for (let probe = startSeq + 1; probe < limit; probe += 1) {
        const nextEv = session.eventAt(SessionSeq(probe));
        if (nextEv?.type === expectedType && nextEv.surfaceOp?.op === 'replace') {
          const msg = typeof session.deriveEventMessage === 'function' ? session.deriveEventMessage(nextEv) : nextEv.data?.message ?? nextEv.data;
          if (msg && typeof ctx.tokenMeter?.estimateMessage === 'function') {
            return Number(ctx.tokenMeter.estimateMessage(msg)) || 0;
          }
        }
      }
      return 0;
    };

    for (let s = 0; s < maxSeq; s += 1) {
      const ev = session.eventAt(SessionSeq(s));
      if (!ev) continue;
      if (typeof ev.time === 'number' && ev.time > 0) lastTime = ev.time;

      if (ev.type === 'compaction/prune') {
        const direct = Math.max(0, Number(ev.data?.shadowedTokenCount ?? 0) - estimateReplacement(s, 'tool/result'));
        pruneCount += 1;
        directTokensReduced += direct;
        activeReducedTokensPerStep += direct;
      } else if (ev.type === 'compaction/summary') {
        const direct = Math.max(0, Number(ev.data?.shadowedTokenCount ?? 0) - estimateReplacement(s, 'user/message'));
        const u = ev.data?.usage;
        if (u && typeof u === 'object') {
          auxTokensSpent += Math.max(
            0,
            Number(u.inputTokens ?? 0) + Number(u.cacheReadTokens ?? 0) + Number(u.cacheWriteTokens ?? 0) + Number(u.outputTokens ?? 0),
          );
        }
        compactionCount += 1;
        directTokensReduced += direct;
        activeReducedTokensPerStep += direct;
      } else if (ev.type === 'assistant/message') {
        const u = ev.data?.usage;
        const stepIn = Number(u?.inputTokens ?? 0) + Number(u?.cacheReadTokens ?? 0) + Number(u?.cacheWriteTokens ?? 0);
        if (stepIn > 0) {
          observedInputTokens += stepIn;
          if (activeReducedTokensPerStep > 0) cumulativeInputTokensSaved += activeReducedTokensPerStep;
        }
      }
    }

    if (compactionCount > 0 || pruneCount > 0 || observedInputTokens > 0) {
      const m = ctx.tokenMeter?.measure?.(session);
      const p = ctx.tokenMeter?.contextPressure?.(session);
      savings.hydrateSession({
        sessionId,
        compactionCount,
        pruneCount,
        directTokensReduced,
        cumulativeInputTokensSaved,
        auxTokensSpent,
        observedInputTokens,
        activeReducedTokensPerStep,
        currentSurfaceTokens: Number(m?.surfaceTokens ?? 0),
        contextWindow: Number(p?.contextWindow ?? 0),
        updatedAt: lastTime,
      });
    }
  }

  function updateContextMetrics(session: any): void {
    const sessionId = String(session?.id ?? '');
    if (!sessionId) return;
    const m = ctx.tokenMeter?.measure?.(session);
    const p = ctx.tokenMeter?.contextPressure?.(session);
    savings.updateSessionContext(sessionId, Number(m?.surfaceTokens ?? 0), Number(p?.contextWindow ?? 0));
  }

  ctx.on('agent/created', ({ agent }: { agent: any }) => {
    const sessionId = String(agent?.session?.id ?? agent?.id ?? '');
    if (!sessionId) return;
    activeAgents.set(sessionId, agent);
    if (agent?.session) hydrateSession(agent.session);
    agent.ctx?.effect?.(() => () => {
      if (activeAgents.get(sessionId) === agent) activeAgents.delete(sessionId);
    });
  });

  // Feature 2: Register model-facing `compact_context` tool
  ctx.effect(
    () =>
      ctx.tools.register({
        name: 'compact_context',
        description:
          'Compact earlier conversation history into a concise checkpoint to free context space. Call this when finishing a distinct subtask, switching topics, or after bulky exploration.',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            reason: { type: 'string', description: 'Short reason for compacting now.' },
            focus: { type: 'string', description: 'Optional key facts, files, or constraints to preserve.' },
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
              directTokensReduced: { type: 'integer' },
            },
          },
          render: (_args: unknown, value: unknown) => {
            const v = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
            const text = typeof v.message === 'string' && v.message ? v.message : v.ok ? 'Compacted.' : 'Failed.';
            return [{ type: 'text', text }];
          },
        },
        async execute(args: Record<string, unknown>, exec: any) {
          const settings = settingsStore.get();
          if (!settings.enabled || !settings.enableCompactTool) {
            return { ok: false, message: 'compact_context is disabled in settings.' };
          }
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
            activeAgents.set(sessionId, agent);
            const focus = typeof args?.focus === 'string' ? args.focus : undefined;
            const result = await compactHistory(ctx, agent, {
              currentTurn: turnBySession.get(sessionId) ?? 0,
              focus,
              signal: exec.signal,
            });
            if (result.compacted) {
              savings.recordReduction({
                sessionId,
                kind: 'compact',
                shadowedTokens: result.shadowedTokens,
                replacementTokens: result.replacementTokens,
                auxUsage: result.auxUsage,
              });
            } else if (result.auxUsage.inputTokens + result.auxUsage.outputTokens > 0) {
              savings.recordAuxOverheadOnly(sessionId, result.auxUsage);
            }
            updateContextMetrics(agent.session);
            return {
              ok: result.compacted,
              message: result.message,
              directTokensReduced: result.directReducedTokens,
            };
          } catch (error) {
            return { ok: false, message: error instanceof Error ? error.message : String(error) };
          } finally {
            busySessions.delete(sessionId);
          }
        },
      }),
    'dsh-autocompact: compact_context tool',
  );

  // Features 1 & 3: Pre-step RTK tool pruning + new-user-message new-task review & compaction
  ctx.on('agent/pre-step', async (payload: any, next: () => Promise<any>) => {
    const settings = settingsStore.get();
    const agent = payload?.agent;
    const sessionId = String(agent?.session?.id ?? '');
    if (!settings.enabled || !agent || !sessionId || payload?.signal?.aborted || busySessions.has(sessionId)) {
      return next();
    }

    activeAgents.set(sessionId, agent);
    hydrateSession(agent.session);
    const turn = typeof payload.turn === 'number' ? payload.turn : (turnBySession.get(sessionId) ?? 0);
    const step = typeof payload.step === 'number' ? payload.step : 1;
    turnBySession.set(sessionId, turn);

    const incomingMessages = Array.isArray(payload.messages) ? payload.messages : [];
    const incomingUserText = incomingMessages
      .filter((m: any) => !m?.source?.kind || m.source.kind === 'user')
      .map((m: any) => flattenContentBlocks(m?.content))
      .filter(Boolean)
      .join('\n')
      .trim();

    busySessions.add(sessionId);
    try {
      const { nodes } = inspectSurface(ctx, agent.session, turn);

      // 1. RTK tool output pruning
      if (settings.enableRtk) {
        const pruned = applyRtkPrunes(ctx, agent, nodes, turn);
        for (const item of pruned.applied) {
          savings.recordReduction({
            sessionId,
            kind: 'prune',
            shadowedTokens: item.shadowedTokens,
            replacementTokens: item.replacementTokens,
          });
        }
        if (pruned.applied.length > 0) {
          ctx.logger?.info?.(
            `[dsh-autocompact] rtk pruned ${pruned.applied.length} tool result(s), freed ${pruned.totalReducedTokens} tokens`,
          );
        }
      }

      // 3. New user message -> primary model reviews whether it is a new task -> compact if true
      if (settings.enableNewTaskReview && step === 1 && incomingUserText) {
        const refreshed = inspectSurface(ctx, agent.session, turn).nodes;
        const review = await reviewIsNewTask(ctx, agent, refreshed, turn, incomingUserText, payload.signal);
        if (review.usage.inputTokens + review.usage.outputTokens > 0) {
          savings.recordAuxOverheadOnly(sessionId, review.usage);
        }
        if (review.isNewTask) {
          const result = await compactHistory(ctx, agent, {
            currentTurn: turn,
            excludeIncomingText: incomingUserText,
            signal: payload.signal,
          });
          if (result.compacted) {
            savings.recordReduction({
              sessionId,
              kind: 'compact',
              shadowedTokens: result.shadowedTokens,
              replacementTokens: result.replacementTokens,
              auxUsage: result.auxUsage,
            });
            ctx.logger?.info?.(`[dsh-autocompact] new-task compaction: ${result.message}`);
          } else if (result.auxUsage.inputTokens + result.auxUsage.outputTokens > 0) {
            savings.recordAuxOverheadOnly(sessionId, result.auxUsage);
          }
        }
      }

      updateContextMetrics(agent.session);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      ctx.logger?.warn?.(`[dsh-autocompact] pre-step failed: ${msg}; continuing turn`);
    } finally {
      busySessions.delete(sessionId);
    }

    return next();
  });

  // Track compounding savings across assistant steps
  ctx.on('session/event', (session: any, event: any) => {
    const sessionId = String(session?.id ?? '');
    if (!sessionId || !event) return;
    hydrateSession(session);
    if (event.type === 'assistant/message') {
      const u = event.data?.usage;
      const observedIn = Number(u?.inputTokens ?? 0) + Number(u?.cacheReadTokens ?? 0) + Number(u?.cacheWriteTokens ?? 0);
      const m = ctx.tokenMeter?.measure?.(session);
      const p = ctx.tokenMeter?.contextPressure?.(session);
      savings.recordModelStepCompleted(sessionId, observedIn, Number(m?.surfaceTokens ?? 0), Number(p?.contextWindow ?? 0));
    }
  });

  // Host <-> Client RPC
  const rpcHandler = async (
    endpoint: string,
    payload: Record<string, unknown>,
    signal: AbortSignal,
    peer?: unknown,
  ): Promise<AutocompactRpcResult> => {
    try {
      const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId : '';
      switch (endpoint) {
        case 'getSessionStats': {
          if (sessionId && !savings.hasSession(sessionId)) {
            const live = activeAgents.get(sessionId)?.session ?? ctx.sessions?.get?.(sessionId);
            if (live) hydrateSession(live);
          }
          return {
            ok: true,
            value: {
              cursor: savings.getCursor(),
              session: savings.getSessionSnapshot(sessionId),
              global: savings.getGlobalSummary(),
              settings: settingsStore.get(),
            },
          };
        }
        case 'getGlobalStats':
          return {
            ok: true,
            value: { cursor: savings.getCursor(), global: savings.getGlobalSummary() },
          };
        case 'getSettings':
          return { ok: true, value: settingsStore.get() };
        case 'updateSettings': {
          if (!isOwnerOrLocal(peer)) {
            return { ok: false, error: { code: 'autocompact/unauthorized', message: 'Only the owner can update settings.' } };
          }
          const patch = (payload?.patch ?? payload) as AutocompactSettingsPatch;
          const updated = await settingsStore.update(patch);
          return { ok: true, value: updated };
        }
        case 'wait': {
          const nextCursor = await savings.waitForChange(Number(payload?.cursor ?? 0), signal);
          return { ok: true, value: { cursor: nextCursor } };
        }
        default:
          return { ok: false, error: { code: 'autocompact/not-found', message: `Unknown endpoint: ${endpoint}` } };
      }
    } catch (error) {
      return { ok: false, error: { code: 'autocompact/error', message: error instanceof Error ? error.message : String(error) } };
    }
  };

  ctx.plugin(AutocompactRpcService, rpcHandler);
  ctx.logger?.info?.('[dsh-autocompact] active (rtk + compact_context + new-task review)');
}
