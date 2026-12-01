import path from 'node:path';
import Schema from '@deepseek-ai/schemastery';
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths';
import { CONTEXT_WINDOW_EXCEEDED_CODE } from '@deepseek-ai/dsh-llm';
import {
  createCompactionAlgorithm,
  type CompactionAlgorithm,
  type CompactionPlan,
  type SessionMemoryState,
} from '../algorithm/index.js';
import {
  buildConversationSnapshot,
  createHostLlmClient,
  executeCompactionPlan,
  flattenContentBlocks,
  resolveContextWindow,
} from './adapter.js';
import { AutocompactRpcService, type AutocompactRpcResult } from './rpc.js';
import { SavingsTracker } from './savings.js';
import { SettingsStore, type AutocompactSettingsPatch } from './settings.js';

export const name = 'dsh-autocompact';

export const inject = [
  'llm',
  'tokenMeter',
  'sessions',
  'tools',
  'commands',
  'systemPrompt',
  'typertGateway',
  'agents',
];

export const Config = Schema.object({
  dataDir: Schema.string().default(''),
});

interface SessionRuntimeState {
  turn: number;
  compactionCount: number;
  turnsSinceLastCompaction: number;
  memory?: SessionMemoryState;
  overflowRetries: number;
}

function isOwnerOrLocal(peer: unknown): boolean {
  if (!peer || typeof peer !== 'object') return true;
  const principal = (peer as any).principal;
  if (!principal || typeof principal !== 'object') return true;
  return principal.kind === 'owner';
}

function formatCompactNumber(n: number): string {
  const abs = Math.abs(n);
  if (abs >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

export async function apply(ctx: any, config: { dataDir?: string } = {}) {
  const dshHome = config.dataDir || resolveDshHome();
  const dataDir = path.join(dshHome, 'dsh-autocompact');

  const settingsStore = new SettingsStore(dataDir);
  const savings = new SavingsTracker(dataDir);
  await settingsStore.load();
  await savings.load();

  const algorithm: CompactionAlgorithm = createCompactionAlgorithm();
  const runtimeBySession = new Map<string, SessionRuntimeState>();
  const activeAgentsBySessionId = new Map<string, any>();
  const busySessions = new Set<string>();

  ctx.effect(() => () => {
    savings.close();
  }, 'dsh-autocompact: close savings tracker');

  function getRuntime(sessionId: string): SessionRuntimeState {
    let state = runtimeBySession.get(sessionId);
    if (!state) {
      state = {
        turn: 0,
        compactionCount: 0,
        turnsSinceLastCompaction: 0,
        overflowRetries: 0,
      };
      runtimeBySession.set(sessionId, state);
    }
    return state;
  }

  function applyPlanAndRecord(
    agent: any,
    plan: CompactionPlan,
    options: { manual?: boolean; sourceCommandId?: string } = {},
  ) {
    const sessionId = String(agent.session.id);
    const rt = getRuntime(sessionId);
    if (plan.memoryState) {
      rt.memory = plan.memoryState;
    }

    const outcome = executeCompactionPlan(ctx, agent, plan, options);

    if (outcome.applied.length > 0) {
      const totalItems = outcome.applied.length;
      for (let i = 0; i < totalItems; i += 1) {
        const item = outcome.applied[i];
        // Attribute aux usage once on the first applied action in this plan to avoid double counting.
        const attributedAux =
          i === 0
            ? plan.auxUsage
            : { calls: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0 };
        savings.recordReduction({
          sessionId,
          turn: rt.turn,
          kind: item.kind,
          trigger: item.trigger,
          rationale: item.rationale,
          shadowedNodes: item.shadowedNodes,
          shadowedTokens: item.shadowedTokens,
          replacementTokens: item.replacementTokens,
          auxUsage: attributedAux,
        });
        if (item.kind === 'compact') {
          rt.compactionCount += 1;
          rt.turnsSinceLastCompaction = 0;
        }
      }
    } else if (plan.auxUsage.inputTokens + plan.auxUsage.outputTokens > 0) {
      savings.recordAuxOverheadOnly(sessionId, plan.auxUsage);
    }

    const measurement = ctx.tokenMeter.measure(agent.session);
    const surfaceTokens = Number(measurement?.surfaceTokens ?? 0);
    const pressure = ctx.tokenMeter.contextPressure?.(agent.session);
    savings.updateSessionContext(
      sessionId,
      surfaceTokens,
      Number(pressure?.contextWindow ?? 0),
      rt.memory?.promptSection ?? '',
    );

    return outcome;
  }

  // Track live agents by session ID for RPC manual compact & prompt scope lookups
  ctx.on('agent/created', ({ agent }: { agent: any }) => {
    const sessionId = String(agent?.session?.id ?? agent?.id ?? '');
    if (!sessionId) return;
    activeAgentsBySessionId.set(sessionId, agent);
    agent.ctx?.effect?.(() => () => {
      if (activeAgentsBySessionId.get(sessionId) === agent) {
        activeAgentsBySessionId.delete(sessionId);
      }
    });
  });

  // 1. System prompt injection: memory enhancement + model tool guidance
  ctx.effect(() => {
    if (typeof ctx.systemPrompt?.section !== 'function') return undefined;
    const baseOrder =
      typeof ctx.systemPrompt.getSectionOrder === 'function'
        ? (ctx.systemPrompt.getSectionOrder('MEMORY') ?? 80) + 5
        : 85;
    return ctx.systemPrompt.section({
      name: 'dsh-autocompact',
      order: baseOrder,
      text: (promptCtx: any) => {
        const settings = settingsStore.get();
        if (!settings.enabled) return '';
        const sessionId = String(
          promptCtx?.session?.id ?? promptCtx?.agent?.session?.id ?? promptCtx?.sessionId ?? '',
        );
        const rt = sessionId ? runtimeBySession.get(sessionId) : undefined;
        return algorithm.getSystemGuidance(settings, rt?.memory) || '';
      },
    });
  }, 'dsh-autocompact: system prompt section');

  // 2. Model-facing tools exported by the algorithm (e.g. compact_context / memory tools)
  const algoToolOutputSchema = {
    type: 'object',
    additionalProperties: false,
    required: ['ok', 'message'],
    properties: {
      ok: { type: 'boolean' },
      message: { type: 'string' },
      applied: { type: 'integer' },
      directTokensReduced: { type: 'integer' },
      skipped: { type: 'array', items: { type: 'string' } },
    },
  };
  const renderAlgoToolOutput = (_args: unknown, value: unknown) => {
    const v = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
    const parts = [typeof v.message === 'string' && v.message ? v.message : v.ok ? 'OK' : 'Failed'];
    if (typeof v.applied === 'number' && v.applied > 0) {
      parts.push(`applied=${v.applied}`);
    }
    if (typeof v.directTokensReduced === 'number' && v.directTokensReduced > 0) {
      parts.push(`reduced=${v.directTokensReduced} tokens`);
    }
    if (Array.isArray(v.skipped) && v.skipped.length > 0) {
      parts.push(`skipped=${v.skipped.join('; ')}`);
    }
    return [{ type: 'text', text: parts.join(' | ') }];
  };
  const algoTools = algorithm.getTools(settingsStore.get());
  for (const spec of algoTools) {
    ctx.effect(
      () =>
        ctx.tools.register({
          name: spec.name,
          description: spec.description,
          parameters: spec.parameters,
          output: {
            schema: algoToolOutputSchema,
            render: renderAlgoToolOutput,
          },
          async execute(args: Record<string, unknown>, exec: any) {
            const settings = settingsStore.get();
            if (!settings.enabled || !settings.enableModelTool) {
              return { ok: false, message: 'dsh-autocompact model tool is disabled in settings' };
            }
            const agent = exec?.agent;
            const sessionId = String(agent?.session?.id ?? '');
            if (!agent || !sessionId) {
              return { ok: false, message: 'No active session available for compaction' };
            }
            if (busySessions.has(sessionId)) {
              return { ok: false, message: 'Compaction already in progress for this session' };
            }
            busySessions.add(sessionId);
            try {
              activeAgentsBySessionId.set(sessionId, agent);
              const rt = getRuntime(sessionId);
              const snapshot = await buildConversationSnapshot(
                ctx,
                agent,
                {
                  turn: rt.turn,
                  step: 1,
                  compactionCount: rt.compactionCount,
                  turnsSinceLastCompaction: rt.turnsSinceLastCompaction,
                },
                exec.signal,
              );
              const llm = createHostLlmClient(ctx, agent);
              const result = await spec.execute(args, {
                snapshot,
                memory: rt.memory,
                config: settings,
                llm,
                signal: exec.signal,
              });
              if (result.plan) {
                const outcome = applyPlanAndRecord(agent, result.plan);
                return {
                  ok: result.ok,
                  message: result.message,
                  applied: outcome.applied.length,
                  directTokensReduced: outcome.netDirectReducedTokens,
                  skipped: outcome.skippedReasons,
                };
              }
              return { ok: result.ok, message: result.message };
            } finally {
              busySessions.delete(sessionId);
            }
          },
        }),
      `dsh-autocompact: tool ${spec.name}`,
    );
  }

  // 3. Proactive pre-step hook (task boundary detection, tool pruning, cache-aware scheduling)
  ctx.on('agent/pre-step', async (payload: any, next: () => Promise<any>) => {
    const settings = settingsStore.get();
    const agent = payload?.agent;
    const sessionId = String(agent?.session?.id ?? '');
    if (!settings.enabled || !agent || !sessionId || payload?.signal?.aborted || busySessions.has(sessionId)) {
      return next();
    }

    activeAgentsBySessionId.set(sessionId, agent);
    const rt = getRuntime(sessionId);
    const turn = typeof payload.turn === 'number' ? payload.turn : rt.turn;
    const step = typeof payload.step === 'number' ? payload.step : 1;
    const incomingMessages = Array.isArray(payload.messages) ? payload.messages : [];
    const incomingUserText = incomingMessages
      .map((m: any) => flattenContentBlocks(m?.content))
      .filter(Boolean)
      .join('\n')
      .trim();
    const isNewUserTurn = step === 1 && incomingUserText.length > 0;

    if (turn !== rt.turn) {
      rt.turn = turn;
      rt.turnsSinceLastCompaction += 1;
    }

    busySessions.add(sessionId);
    try {
      const snapshot = await buildConversationSnapshot(
        ctx,
        agent,
        {
          turn,
          step,
          compactionCount: rt.compactionCount,
          turnsSinceLastCompaction: rt.turnsSinceLastCompaction,
        },
        payload.signal,
      );
      savings.updateSessionContext(
        sessionId,
        snapshot.surfaceTokens,
        snapshot.contextWindow,
        rt.memory?.promptSection ?? '',
      );
      const llm = createHostLlmClient(ctx, agent);
      const plan = await algorithm.onPreStep({
        snapshot,
        incomingUserText,
        isNewUserTurn,
        memory: rt.memory,
        config: settings,
        llm,
        signal: payload.signal,
      });
      const outcome = applyPlanAndRecord(agent, plan);
      if (outcome.applied.length > 0) {
        ctx.logger?.info?.(
          `[dsh-autocompact] pre-step (${plan.diagnostics.trigger}): applied=${outcome.applied.length} reduced=${outcome.netDirectReducedTokens} tokens`,
        );
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      ctx.logger?.warn?.(`[dsh-autocompact] pre-step failed: ${message}; continuing turn`);
    } finally {
      busySessions.delete(sessionId);
    }

    return next();
  });

  // 4. Context-overflow recovery waterfall
  ctx.on('agent/request-error', async (payload: any, next: () => Promise<any>) => {
    const settings = settingsStore.get();
    const agent = payload?.agent;
    const sessionId = String(agent?.session?.id ?? '');
    if (
      !settings.enabled ||
      !agent ||
      !sessionId ||
      payload?.signal?.aborted ||
      payload?.failure?.code !== CONTEXT_WINDOW_EXCEEDED_CODE ||
      busySessions.has(sessionId)
    ) {
      return next();
    }

    const rt = getRuntime(sessionId);
    if (rt.overflowRetries >= 2) return next();

    const genBefore = Number(agent.session?.surface?.replaceGeneration ?? 0);
    busySessions.add(sessionId);
    try {
      const snapshot = await buildConversationSnapshot(
        ctx,
        agent,
        {
          turn: rt.turn,
          step: 1,
          compactionCount: rt.compactionCount,
          turnsSinceLastCompaction: rt.turnsSinceLastCompaction,
        },
        payload.signal,
      );
      const llm = createHostLlmClient(ctx, agent);
      const plan = await algorithm.onOverflow({
        snapshot,
        memory: rt.memory,
        config: settings,
        llm,
        signal: payload.signal,
      });
      applyPlanAndRecord(agent, plan);
      const genAfter = Number(agent.session?.surface?.replaceGeneration ?? 0);
      if (genAfter > genBefore) {
        rt.overflowRetries += 1;
        return { kind: 'retry' };
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      ctx.logger?.warn?.(`[dsh-autocompact] overflow recovery failed: ${message}`);
    } finally {
      busySessions.delete(sessionId);
    }

    return next();
  });

  // 5. Observe durable session events to track compounding savings & optional onTurnEnd memory update
  ctx.on('session/event', (session: any, event: any) => {
    const sessionId = String(session?.id ?? '');
    if (!sessionId || !event) return;
    const rt = getRuntime(sessionId);

    if (event.type === 'assistant/message') {
      rt.overflowRetries = 0;
      const usage = event.data?.usage;
      const observedInput = Number(usage?.inputTokens ?? 0);
      const measurement = ctx.tokenMeter.measure(session);
      const surfaceTokens = Number(measurement?.surfaceTokens ?? 0);
      const pressure = ctx.tokenMeter.contextPressure?.(session);
      savings.recordModelStepCompleted(
        sessionId,
        observedInput,
        surfaceTokens,
        Number(pressure?.contextWindow ?? 0),
      );
    } else if (event.type === 'turn/end' && typeof algorithm.onTurnEnd === 'function') {
      const settings = settingsStore.get();
      const agent = activeAgentsBySessionId.get(sessionId);
      if (!settings.enabled || !agent || busySessions.has(sessionId)) return;
      void (async () => {
        try {
          const snapshot = await buildConversationSnapshot(ctx, agent, {
            turn: rt.turn,
            step: 1,
            compactionCount: rt.compactionCount,
            turnsSinceLastCompaction: rt.turnsSinceLastCompaction,
          });
          const llm = createHostLlmClient(ctx, agent);
          const nextMem = await algorithm.onTurnEnd!({
            snapshot,
            memory: rt.memory,
            config: settings,
            llm,
          });
          if (nextMem) {
            rt.memory = nextMem;
            savings.updateSessionContext(
              sessionId,
              snapshot.surfaceTokens,
              snapshot.contextWindow,
              nextMem.promptSection,
            );
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          ctx.logger?.warn?.(`[dsh-autocompact] onTurnEnd memory update failed: ${message}`);
        }
      })();
    }
  });

  async function runManualCompact(
    agent: any,
    instruction: string | undefined,
    signal?: AbortSignal,
    sourceCommandId?: string,
  ) {
    const sessionId = String(agent.session.id);
    if (busySessions.has(sessionId)) {
      throw new Error('Compaction is already running for this session.');
    }
    busySessions.add(sessionId);
    try {
      const rt = getRuntime(sessionId);
      const settings = settingsStore.get();
      const snapshot = await buildConversationSnapshot(
        ctx,
        agent,
        {
          turn: rt.turn,
          step: 1,
          compactionCount: rt.compactionCount,
          turnsSinceLastCompaction: rt.turnsSinceLastCompaction,
        },
        signal,
      );
      const llm = createHostLlmClient(ctx, agent);
      const plan = await algorithm.onManualCompact({
        snapshot,
        instruction,
        memory: rt.memory,
        config: settings,
        llm,
        signal,
      });
      const outcome = applyPlanAndRecord(agent, plan, { manual: true, sourceCommandId });
      if (typeof ctx.sessions?.flush === 'function') {
        await ctx.sessions.flush(agent.session);
      }
      return { plan, outcome };
    } finally {
      busySessions.delete(sessionId);
    }
  }

  // 6. Human slash command `/autocompact`
  ctx.effect(
    () =>
      ctx.commands.register({
        name: 'autocompact',
        description: 'Inspect token savings or trigger smart auto-compaction',
        input: { hint: '[status | reset | <focus instruction>]' },
        handler: async (invocation: any) => {
          const raw = String(invocation.rawInput ?? '').trim();
          const agent = invocation.agent;
          const sessionId = String(agent?.session?.id ?? '');
          if (raw === 'status') {
            const snap = savings.getSessionSnapshot(sessionId);
            const global = savings.getGlobalSummary();
            return {
              kind: 'success',
              text:
                `Session net saved: ${formatCompactNumber(snap.netTokensSaved)} tokens ` +
                `(${snap.savingsRatePct}% | direct -${formatCompactNumber(snap.directTokensReduced)}, ` +
                `compounded ${formatCompactNumber(snap.cumulativeInputTokensSaved)}, aux ${formatCompactNumber(snap.auxTokensSpent)}, ` +
                `compactions=${snap.compactionCount}, prunes=${snap.pruneCount}). ` +
                `Lifetime saved: ${formatCompactNumber(global.totalNetTokensSaved)} tokens.`,
            };
          }
          if (raw === 'reset') {
            savings.resetSession(sessionId);
            return { kind: 'success', text: 'Reset session auto-compact savings stats.' };
          }
          try {
            const { outcome } = await runManualCompact(
              agent,
              raw || undefined,
              invocation.signal,
              invocation.commandId,
            );
            if (outcome.applied.length === 0) {
              return {
                kind: 'success',
                text: `Nothing compactable right now.${outcome.skippedReasons.length ? ` (${outcome.skippedReasons.join('; ')})` : ''}`,
              };
            }
            return {
              kind: 'success',
              text: `Compacted ${outcome.applied.length} item(s), directly freed ${formatCompactNumber(outcome.netDirectReducedTokens)} tokens.`,
            };
          } catch (error) {
            return {
              kind: 'error',
              text: error instanceof Error ? error.message : String(error),
            };
          }
        },
      }),
    'dsh-autocompact: /autocompact command',
  );

  // 7. Host <-> Client RPC service
  const rpcHandler = async (
    endpoint: string,
    payload: Record<string, unknown>,
    signal: AbortSignal,
    peer?: unknown,
  ): Promise<AutocompactRpcResult> => {
    try {
      const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId : '';
      switch (endpoint) {
        case 'getSessionStats':
          return {
            ok: true,
            value: {
              cursor: savings.getCursor(),
              session: savings.getSessionSnapshot(sessionId),
              global: savings.getGlobalSummary(),
              settings: settingsStore.get(),
              algorithm: { name: algorithm.name, version: algorithm.version },
            },
          };
        case 'getGlobalStats':
          return {
            ok: true,
            value: {
              cursor: savings.getCursor(),
              global: savings.getGlobalSummary(),
              algorithm: { name: algorithm.name, version: algorithm.version },
            },
          };
        case 'getSettings':
          return { ok: true, value: settingsStore.get() };
        case 'updateSettings': {
          if (!isOwnerOrLocal(peer)) {
            return {
              ok: false,
              error: { code: 'autocompact/unauthorized', message: 'Only the owner can update settings.' },
            };
          }
          const patch = (payload?.patch ?? payload) as AutocompactSettingsPatch;
          const updated = await settingsStore.update(patch);
          return { ok: true, value: updated };
        }
        case 'compactNow': {
          if (!isOwnerOrLocal(peer)) {
            return {
              ok: false,
              error: { code: 'autocompact/unauthorized', message: 'Only the owner can trigger manual compaction.' },
            };
          }
          const agent = activeAgentsBySessionId.get(sessionId);
          if (!agent) {
            return {
              ok: false,
              error: { code: 'autocompact/not-found', message: 'Active session agent not found.' },
            };
          }
          const instruction = typeof payload?.instruction === 'string' ? payload.instruction : undefined;
          const { outcome } = await runManualCompact(agent, instruction, signal);
          return {
            ok: true,
            value: {
              applied: outcome.applied.length,
              directTokensReduced: outcome.netDirectReducedTokens,
              skippedReasons: outcome.skippedReasons,
              session: savings.getSessionSnapshot(sessionId),
              global: savings.getGlobalSummary(),
            },
          };
        }
        case 'resetStats': {
          if (!isOwnerOrLocal(peer)) {
            return {
              ok: false,
              error: { code: 'autocompact/unauthorized', message: 'Only the owner can reset stats.' },
            };
          }
          if (sessionId) savings.resetSession(sessionId);
          return { ok: true, value: { cursor: savings.getCursor() } };
        }
        case 'wait': {
          const sinceCursor = Number(payload?.cursor ?? 0);
          const nextCursor = await savings.waitForChange(sinceCursor, signal);
          return { ok: true, value: { cursor: nextCursor } };
        }
        default:
          return {
            ok: false,
            error: { code: 'autocompact/not-found', message: `Unknown endpoint: ${endpoint}` },
          };
      }
    } catch (error) {
      return {
        ok: false,
        error: {
          code: 'autocompact/error',
          message: error instanceof Error ? error.message : String(error),
        },
      };
    }
  };

  ctx.plugin(AutocompactRpcService, rpcHandler);
  ctx.logger?.info?.(`[dsh-autocompact] active (algorithm=${algorithm.name}@${algorithm.version})`);
}
