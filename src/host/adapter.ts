import { randomUUID } from 'node:crypto';
import {
  CompactionId,
  compactCheckpointSource,
  isCompactCheckpointSource,
  toolPairingBalancedAfter,
  toolPairingBalancedBefore,
  type CompactionResult,
} from '@deepseek-ai/dsh-compaction';
import {
  BlockAssembler,
  createUserMessage,
  errorChain,
  freezeMessage,
} from '@deepseek-ai/dsh-llm';
import { SessionSeq } from '@deepseek-ai/dsh-session';
import {
  estimateTextTokens,
  type CompactionPlan,
  type ConversationSnapshot,
  type LlmClient,
  type LlmCompletionRequest,
  type LlmCompletionResponse,
  type LlmTokenUsage,
  type SurfaceNode,
  type SurfaceToolCall,
} from '../algorithm/contracts.js';

const DEFAULT_CONTEXT_WINDOW = 128000;

const CHECKPOINT_PREAMBLE =
  'This is an automatically generated checkpoint condensing earlier conversation context while preserving critical decisions, constraints, and state. Treat it as established background and continue seamlessly.';

export interface AppliedSpanResult {
  kind: 'compact' | 'prune';
  trigger: CompactionPlan['diagnostics']['trigger'];
  rationale: string;
  shadowedNodes: number;
  shadowedTokens: number;
  replacementTokens: number;
  startSeq: number;
  endSeq: number;
  compactionResult?: CompactionResult;
}

export interface AppliedPlanOutcome {
  applied: AppliedSpanResult[];
  skippedReasons: string[];
  totalShadowedTokens: number;
  totalReplacementTokens: number;
  netDirectReducedTokens: number;
}

export function flattenContentBlocks(blocks: readonly any[] | undefined): string {
  if (!Array.isArray(blocks) || blocks.length === 0) return '';
  const parts: string[] = [];
  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text);
    } else if (block.type === 'reasoning' && typeof block.text === 'string') {
      parts.push(block.text);
    } else if (block.type === 'tool-call') {
      parts.push(`[tool_call:${block.name}(${String(block.arguments ?? '').slice(0, 400)})]`);
    } else if (block.type === 'image') {
      parts.push('[image]');
    }
  }
  return parts.join('\n').trim();
}

function extractToolCalls(blocks: readonly any[] | undefined): SurfaceToolCall[] | undefined {
  if (!Array.isArray(blocks)) return undefined;
  const calls: SurfaceToolCall[] = [];
  for (const block of blocks) {
    if (block?.type === 'tool-call') {
      calls.push({
        callId: String(block.callId ?? block.id ?? ''),
        name: String(block.name ?? ''),
        arguments: typeof block.arguments === 'string' ? block.arguments : JSON.stringify(block.arguments ?? {}),
      });
    }
  }
  return calls.length > 0 ? calls : undefined;
}

function mapSurfaceSeqTurns(session: any): Map<number, number> {
  const map = new Map<number, number>();
  let currentTurn = 0;
  const maxSeq = typeof session?.seq === 'number' ? session.seq : 0;
  for (let s = 0; s < maxSeq; s += 1) {
    const ev = session.eventAt?.(SessionSeq(s));
    if (!ev) continue;
    if (ev.type === 'turn/start') {
      currentTurn = typeof ev.data?.turn === 'number' ? ev.data.turn : currentTurn + 1;
    }
    map.set(ev.seq, currentTurn);
  }
  return map;
}

function mapToolCallsById(session: any): Map<string, { name: string; arguments: string }> {
  const map = new Map<string, { name: string; arguments: string }>();
  const maxSeq = typeof session?.seq === 'number' ? session.seq : 0;
  for (let s = 0; s < maxSeq; s += 1) {
    const ev = session.eventAt?.(SessionSeq(s));
    if (!ev) continue;
    if (ev.type === 'tool/call') {
      const callId = String(ev.data?.callId ?? '');
      const name = String(ev.data?.name ?? ev.data?.toolName ?? '');
      if (callId && name) {
        const args =
          typeof ev.data?.arguments === 'string'
            ? ev.data.arguments
            : JSON.stringify(ev.data?.arguments ?? {});
        map.set(callId, { name, arguments: args });
      }
    } else if (ev.type === 'assistant/message') {
      const msg = typeof session.deriveEventMessage === 'function' ? session.deriveEventMessage(ev) : ev.data?.message ?? ev.data;
      for (const block of msg?.content ?? []) {
        if (block?.type === 'tool-call') {
          const callId = String(block.callId ?? block.id ?? '');
          const name = String(block.name ?? '');
          if (callId && name && !map.has(callId)) {
            const args =
              typeof block.arguments === 'string'
                ? block.arguments
                : JSON.stringify(block.arguments ?? {});
            map.set(callId, { name, arguments: args });
          }
        }
      }
    }
  }
  return map;
}

function extractLastUsage(session: any): LlmTokenUsage | undefined {
  const maxSeq = typeof session?.seq === 'number' ? session.seq : 0;
  for (let s = maxSeq - 1; s >= 0; s -= 1) {
    const ev = session.eventAt?.(SessionSeq(s));
    if (ev?.type === 'assistant/message' && ev.data?.usage) {
      const u = ev.data.usage;
      return {
        inputTokens: Number(u.inputTokens ?? 0),
        outputTokens: Number(u.outputTokens ?? 0),
        cachedTokens: Number(u.cacheReadTokens ?? u.cachedTokens ?? 0),
        cacheWriteTokens: Number(u.cacheWriteTokens ?? 0),
        reasoningTokens: Number(u.reasoningTokens ?? 0),
      };
    }
  }
  return undefined;
}

export async function resolveContextWindow(ctx: any, agent: any, signal?: AbortSignal): Promise<number> {
  const header = agent?.session?.requestHeader?.();
  const provider = header?.config?.provider || agent?.options?.provider;
  const model = header?.config?.model || agent?.options?.model;
  if (provider && model && typeof ctx?.llm?.resolveModelInfo === 'function') {
    try {
      const info = await ctx.llm.resolveModelInfo(provider, model, signal);
      const cw = info?.context?.contextWindow;
      if (typeof cw === 'number' && Number.isFinite(cw) && cw > 0) return cw;
    } catch {
      // Fall through to tokenMeter / default when model metadata is unavailable.
    }
  }
  try {
    const pressure = ctx?.tokenMeter?.contextPressure?.(agent.session);
    if (typeof pressure?.contextWindow === 'number' && pressure.contextWindow > 0) {
      return pressure.contextWindow;
    }
  } catch {
    // Ignore when pressure projection is not populated yet.
  }
  return DEFAULT_CONTEXT_WINDOW;
}

export async function buildConversationSnapshot(
  ctx: any,
  agent: any,
  meta: {
    turn: number;
    step: number;
    compactionCount: number;
    turnsSinceLastCompaction: number;
  },
  signal?: AbortSignal,
): Promise<ConversationSnapshot> {
  const session = agent.session;
  const measurement = ctx.tokenMeter.measure(session);
  const pricedBySeq = new Map<number, { tokens: number; heuristicTokens: number }>();
  for (const node of measurement?.nodes ?? []) {
    pricedBySeq.set(node.seq, {
      tokens: Number(node.tokens ?? node.heuristicTokens ?? 0),
      heuristicTokens: Number(node.heuristicTokens ?? node.tokens ?? 0),
    });
  }

  const turnBySeq = mapSurfaceSeqTurns(session);
  const toolCallById = mapToolCallsById(session);
  const surfaceSeqs: number[] = [...(session?.surface?.nodes ?? [])];
  const nodes: SurfaceNode[] = [];

  for (const seq of surfaceSeqs) {
    const ev = session.eventAt(seq);
    if (!ev) continue;
    const msg = typeof session.deriveEventMessage === 'function' ? session.deriveEventMessage(ev) : ev.data?.message ?? ev.data;
    const contentBlocks = msg?.content ?? ev.data?.content;
    const text = flattenContentBlocks(contentBlocks);
    const priced = pricedBySeq.get(seq);
    const tokens = priced?.tokens ?? estimateTextTokens(text);

    let role: SurfaceNode['role'] = 'user';
    let kind: SurfaceNode['kind'] = 'user';
    let toolCalls: SurfaceToolCall[] | undefined;
    let toolCallId: string | undefined;
    let toolName: string | undefined;
    let toolArgs: string | undefined;
    let isToolError: boolean | undefined;
    let sourceKind: string | undefined;

    if (ev.type === 'system/message') {
      role = 'system';
      kind = 'system';
    } else if (ev.type === 'assistant/message') {
      role = 'assistant';
      kind = 'assistant';
      toolCalls = extractToolCalls(contentBlocks);
    } else if (ev.type === 'tool/result') {
      role = 'tool';
      kind = 'tool-result';
      toolCallId = String(
        ev.data?.message?.toolCallId ?? ev.data?.message?.source?.callId ?? ev.data?.callId ?? '',
      );
      const matchedCall = toolCallId ? toolCallById.get(toolCallId) : undefined;
      toolName =
        String(ev.data?.message?.source?.toolName ?? ev.data?.toolName ?? '') ||
        matchedCall?.name ||
        '';
      toolArgs = matchedCall?.arguments;
      isToolError = Boolean(ev.data?.message?.isError ?? ev.data?.isError ?? ev.data?.error);
    } else if (ev.type === 'user/message') {
      role = 'user';
      const source = ev.data?.source ?? msg?.source;
      sourceKind = typeof source?.kind === 'string' ? source.kind : undefined;
      kind = source && isCompactCheckpointSource(source) ? 'compaction-checkpoint' : 'user';
    } else {
      role = msg?.role === 'assistant' ? 'assistant' : msg?.role === 'system' ? 'system' : 'user';
      kind = role === 'assistant' ? 'assistant' : role === 'system' ? 'system' : 'user';
    }

    const safeCutBefore = toolPairingBalancedBefore(session, seq);
    const safeCutAfter = toolPairingBalancedAfter(session, seq);

    nodes.push({
      seq,
      role,
      kind,
      turn: turnBySeq.get(seq) ?? meta.turn,
      tokens,
      text,
      ...(toolCalls ? { toolCalls } : {}),
      ...(toolCallId ? { toolCallId } : {}),
      ...(toolName ? { toolName } : {}),
      ...(toolArgs ? { toolArgs } : {}),
      ...(isToolError !== undefined ? { isToolError } : {}),
      ...(sourceKind ? { sourceKind } : {}),
      safeCutBefore,
      safeCutAfter,
      alreadyPruned:
        (typeof ev.surfaceOp === 'object' && ev.surfaceOp?.op === 'replace') ||
        /\[(?:\.\.\.\s*tool result|pruned\s+(?:\d+\s+noisy lines|tool result)|condensed\s+by\s+dsh-autocompact)/i.test(text),
      timestampMs: typeof ev.time === 'number' ? ev.time : undefined,
    });
  }

  const contextWindow = await resolveContextWindow(ctx, agent, signal);
  const systemTokens = nodes[0]?.kind === 'system' ? nodes[0].tokens : 0;
  const surfaceTokens = Number(measurement?.surfaceTokens ?? nodes.reduce((s, n) => s + n.tokens, 0));
  const totalTokens = Number(measurement?.totalTokens ?? surfaceTokens);
  const toolsTokens = Math.max(0, totalTokens - surfaceTokens);

  return {
    sessionId: String(session.id),
    turn: meta.turn,
    step: meta.step,
    nodes,
    systemTokens,
    toolsTokens,
    surfaceTokens,
    totalTokens,
    contextWindow,
    pressureRatio: contextWindow > 0 ? totalTokens / contextWindow : 0,
    lastUsage: extractLastUsage(session),
    compactionCount: meta.compactionCount,
    turnsSinceLastCompaction: meta.turnsSinceLastCompaction,
  };
}

export function createHostLlmClient(ctx: any, agent: any): LlmClient {
  return {
    async complete(req: LlmCompletionRequest, signal?: AbortSignal): Promise<LlmCompletionResponse> {
      const headerConfig = agent?.session?.requestHeader?.()?.config;
      const provider = headerConfig?.provider || agent?.options?.provider;
      const model = headerConfig?.model || agent?.options?.model;
      if (!provider || !model) {
        throw new Error('dsh-autocompact: no routed provider/model available for auxiliary LLM call');
      }

      const dshMessages = req.messages.map((m) => ({
        role: m.role,
        content: [{ type: 'text', text: m.content }],
      }));

      const assembler = new BlockAssembler();
      const streamOptions: Record<string, unknown> = {
        provider,
        model,
        messages: dshMessages,
        maxTokens: req.maxTokens ?? 1024,
        sessionId: agent.session.id,
        purpose: 'compaction',
        ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
        ...(signal ? { signal } : {}),
      };

      for await (const chunk of ctx.llm.stream(streamOptions)) {
        assembler.push(chunk);
      }

      const finish = assembler.finish;
      if (finish?.kind === 'error' || finish?.kind === 'aborted') {
        throw new Error(finish.failure?.message ?? `compaction LLM call ${finish.kind}`);
      }

      const text = assembler
        .blocks()
        .filter((b: any) => b?.type === 'text' && typeof b.text === 'string')
        .map((b: any) => b.text)
        .join('\n')
        .trim();

      const rawUsage = assembler.usage ?? {};
      const inputTokens =
        Number.isFinite(rawUsage.inputTokens)
          ? rawUsage.inputTokens
          : req.messages.reduce((sum, m) => sum + estimateTextTokens(m.content), 0);
      const outputTokens =
        Number.isFinite(rawUsage.outputTokens) ? rawUsage.outputTokens : estimateTextTokens(text);

      return {
        text,
        usage: {
          inputTokens,
          outputTokens,
          cachedTokens: Number(rawUsage.cacheReadTokens ?? rawUsage.cachedTokens ?? 0),
          cacheWriteTokens: Number(rawUsage.cacheWriteTokens ?? 0),
          reasoningTokens: Number(rawUsage.reasoningTokens ?? 0),
        },
      };
    },
  };
}

function findOpenTurn(session: any): number | null {
  const maxSeq = typeof session?.seq === 'number' ? session.seq : 0;
  for (let s = maxSeq - 1; s >= 0; s -= 1) {
    const ev = session.eventAt?.(SessionSeq(s));
    if (!ev) continue;
    if (ev.type === 'turn/start') return typeof ev.data?.turn === 'number' ? ev.data.turn : 0;
    if (ev.type === 'turn/end') return null;
  }
  return null;
}

function hasActiveCompactionLock(session: any): boolean {
  const maxSeq = typeof session?.seq === 'number' ? session.seq : 0;
  for (let s = maxSeq - 1; s >= 0; s -= 1) {
    const ev = session.eventAt?.(SessionSeq(s));
    if (!ev) continue;
    if (ev.type === 'session/end-seed' || ev.type === 'compaction/end') return false;
    if (ev.type === 'compaction/start') return true;
  }
  return false;
}

function frameCheckpointSummary(summaryText: string): any[] {
  const trimmed = summaryText.trim();
  const hasTags = /<compacted-summary(?:\s|>)/i.test(trimmed);
  if (hasTags) {
    return [{ type: 'text', text: `${CHECKPOINT_PREAMBLE}\n\n${trimmed}` }];
  }
  return [
    { type: 'text', text: `${CHECKPOINT_PREAMBLE}\n\n<compacted-summary>` },
    { type: 'text', text: trimmed },
    { type: 'text', text: '</compacted-summary>' },
  ];
}

/**
 * Execute a validated CompactionPlan natively onto a DSH Session using the
 * exact `compaction/prune` and `compaction/start -> compaction/summary -> user/message(surfaceOp:replace) -> compaction/end`
 * protocol expected by `dsh-token-meter` and DSH's chat UI.
 */
export function executeCompactionPlan(
  ctx: any,
  agent: any,
  plan: CompactionPlan,
  options: { manual?: boolean; sourceCommandId?: string } = {},
): AppliedPlanOutcome {
  const session = agent.session;
  const applied: AppliedSpanResult[] = [];
  const skippedReasons: string[] = [];
  let totalShadowedTokens = 0;
  let totalReplacementTokens = 0;
  const prunedSeqMap = new Map<number, number>();

  // 1. Native tool-result prunes (strictly compatible with dsh-token-meter claim protocol)
  for (const prune of plan.pruneToolResults ?? []) {
    const nodes: number[] = [...(session.surface?.nodes ?? [])];
    if (!nodes.includes(prune.seq)) {
      skippedReasons.push(`prune seq ${prune.seq} no longer on surface`);
      continue;
    }
    const ev = session.eventAt(prune.seq);
    if (!ev || ev.type !== 'tool/result') {
      skippedReasons.push(`prune seq ${prune.seq} is not a tool/result`);
      continue;
    }
    const original = session.deriveEventMessage(ev);
    const shadowedTokens = ctx.tokenMeter.estimateMessage(original);
    const replacementMsg = freezeMessage({
      ...original,
      content: [{ type: 'text', text: prune.replacementText }],
    });
    const replacementTokens = ctx.tokenMeter.estimateMessage(replacementMsg);
    if (replacementTokens >= shadowedTokens) {
      skippedReasons.push(`prune seq ${prune.seq} did not reduce tokens (${replacementTokens} >= ${shadowedTokens})`);
      continue;
    }

    session.append('compaction/prune', {
      shadowedRange: { start: prune.seq, end: prune.seq },
      shadowedSeqs: [prune.seq],
      shadowedTokenCount: shadowedTokens,
    });
    const replacementEv = session.append(
      'tool/result',
      {
        ...ev.data,
        message: replacementMsg,
      },
      {
        surfaceOp: { op: 'replace', startSeq: prune.seq, endSeq: prune.seq },
        sourceEventSeqs: [prune.seq],
      },
    );
    if (typeof replacementEv?.seq === 'number') {
      prunedSeqMap.set(prune.seq, replacementEv.seq);
    }

    applied.push({
      kind: 'prune',
      trigger: 'tool-prune',
      rationale: prune.reason,
      shadowedNodes: 1,
      shadowedTokens,
      replacementTokens,
      startSeq: prune.seq,
      endSeq: prune.seq,
    });
    totalShadowedTokens += shadowedTokens;
    totalReplacementTokens += replacementTokens;
  }

  // 2. Native span compactions
  for (const span of plan.compactSpans ?? []) {
    if (hasActiveCompactionLock(session)) {
      skippedReasons.push('compaction lock already active');
      break;
    }
    const resolvedStart = prunedSeqMap.get(span.startSeq) ?? span.startSeq;
    const resolvedEnd = prunedSeqMap.get(span.endSeq) ?? span.endSeq;
    const surfaceNodes: number[] = [...(session.surface?.nodes ?? [])];
    const startIdx = surfaceNodes.indexOf(resolvedStart);
    const endIdx = surfaceNodes.indexOf(resolvedEnd);
    if (startIdx === -1 || endIdx === -1 || startIdx > endIdx) {
      skippedReasons.push(`span ${resolvedStart}-${resolvedEnd} not valid on current surface`);
      continue;
    }
    const firstEvent = session.eventAt(surfaceNodes[startIdx]);
    if (firstEvent?.type === 'system/message') {
      skippedReasons.push(`span ${span.startSeq}-${span.endSeq} cannot shadow system/message`);
      continue;
    }
    if (!toolPairingBalancedBefore(session, surfaceNodes[startIdx])) {
      skippedReasons.push(`span start ${span.startSeq} is not tool-pairing balanced`);
      continue;
    }
    if (!toolPairingBalancedAfter(session, surfaceNodes[endIdx])) {
      skippedReasons.push(`span end ${span.endSeq} is not tool-pairing balanced`);
      continue;
    }
    if (!span.summaryText || !span.summaryText.trim()) {
      skippedReasons.push(`span ${span.startSeq}-${span.endSeq} has empty summary`);
      continue;
    }

    const measurement = ctx.tokenMeter.measure(session);
    const selectedNodes = (measurement?.nodes ?? []).slice(startIdx, endIdx + 1);
    const shadowedSeqs = surfaceNodes.slice(startIdx, endIdx + 1);
    const shadowedHeuristicTokens = selectedNodes.reduce(
      (sum: number, n: any) => sum + Number(n.heuristicTokens ?? n.tokens ?? 0),
      0,
    );
    const shadowedRouteTokens = selectedNodes.reduce(
      (sum: number, n: any) => sum + Number(n.tokens ?? n.heuristicTokens ?? 0),
      0,
    );

    const compactionId = CompactionId(randomUUID());
    const checkpointMessage = createUserMessage({
      content: frameCheckpointSummary(span.summaryText),
      source: compactCheckpointSource(compactionId, options.sourceCommandId),
    });
    const replacementTokens = ctx.tokenMeter.estimateMessage(checkpointMessage);
    if (replacementTokens >= shadowedRouteTokens || replacementTokens >= shadowedHeuristicTokens) {
      skippedReasons.push(
        `span ${span.startSeq}-${span.endSeq} summary (${replacementTokens}) did not shrink below shadowed (${shadowedHeuristicTokens})`,
      );
      continue;
    }

    const ownerTurn = options.manual ? null : findOpenTurn(session);
    const lifecycle = {
      compactionId,
      ...(options.sourceCommandId ? { sourceCommandId: options.sourceCommandId } : {}),
      turn: ownerTurn,
    };

    const headerConfig = session.requestHeader?.()?.config;
    const provider = headerConfig?.provider || agent?.options?.provider || 'dsh-autocompact';
    const model = headerConfig?.model || agent?.options?.model || 'dsh-autocompact';

    const startEvent = session.append('compaction/start', lifecycle);
    let summaryEvent: any;
    let endEvent: any;
    const summaryBlocks = [{ type: 'text', text: span.summaryText.trim() }];
    const auxUsage = plan.auxUsage;
    const summaryUsage =
      auxUsage && (auxUsage.inputTokens > 0 || auxUsage.outputTokens > 0)
        ? {
            inputTokens: auxUsage.inputTokens,
            outputTokens: auxUsage.outputTokens,
            ...(auxUsage.cachedTokens > 0 ? { cacheReadTokens: auxUsage.cachedTokens } : {}),
          }
        : undefined;
    try {
      summaryEvent = session.append('compaction/summary', {
        compactionId,
        ...(options.sourceCommandId ? { sourceCommandId: options.sourceCommandId } : {}),
        summary: summaryBlocks,
        shadowedRange: { start: resolvedStart, end: resolvedEnd },
        shadowedSeqs: [...shadowedSeqs],
        shadowedTokenCount: shadowedHeuristicTokens,
        provider,
        model,
        ...(summaryUsage ? { usage: summaryUsage } : {}),
      });

      session.append('user/message', checkpointMessage, {
        surfaceOp: { op: 'replace', startSeq: resolvedStart, endSeq: resolvedEnd },
        sourceEventSeqs: [startEvent.seq, summaryEvent.seq, ...shadowedSeqs],
      });

      endEvent = session.append('compaction/end', lifecycle);
    } catch (error) {
      try {
        session.append('compaction/end', {
          ...lifecycle,
          error: errorChain(error),
        });
      } catch {
        // Leave unmatched start detectable if closing itself fails.
      }
      throw error;
    }

    applied.push({
      kind: 'compact',
      trigger: span.trigger,
      rationale: span.reason,
      shadowedNodes: shadowedSeqs.length,
      shadowedTokens: shadowedHeuristicTokens,
      replacementTokens,
      startSeq: span.startSeq,
      endSeq: span.endSeq,
      compactionResult: {
        compactionId,
        ...(options.sourceCommandId ? { sourceCommandId: options.sourceCommandId } : {}),
        startSeq: startEvent.seq,
        summarySeq: summaryEvent.seq,
        endSeq: endEvent.seq,
        summary: summaryBlocks,
        shadowedRange: { start: resolvedStart, end: resolvedEnd },
        shadowedSeqs: [...shadowedSeqs],
        shadowedTokenCount: shadowedHeuristicTokens,
      },
    });
    totalShadowedTokens += shadowedHeuristicTokens;
    totalReplacementTokens += replacementTokens;
  }

  return {
    applied,
    skippedReasons,
    totalShadowedTokens,
    totalReplacementTokens,
    netDirectReducedTokens: Math.max(0, totalShadowedTokens - totalReplacementTokens),
  };
}
