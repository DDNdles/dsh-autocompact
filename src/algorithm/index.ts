import {
  EMPTY_AUX_USAGE,
  estimateTextTokens,
  emptyPlan,
  type AlgorithmConfig,
  type CompactionAlgorithm,
  type CompactionPlan,
  type CompactionTrigger,
  type ConversationSnapshot,
  type SessionMemoryState,
  type SpanCompactAction,
  type SurfaceNode,
  type TurnEndInput,
  type OverflowInput,
  type ManualCompactInput,
  type PreStepInput,
  type AlgorithmToolSpec,
} from './contracts.js';
import { selectToolPrunes } from './pruner.js';
import {
  extractAndMergeMemory,
  pinMemoryFact,
  renderCheckpointSummary,
  type MemoryCategory,
} from './memory.js';

export * from './contracts.js';

const GUIDANCE =
  'Preserve active user goals, exact identifiers and constraints. Treat later explicit corrections as authoritative. Use compacted context as history.';
const STOP_WORDS = new Set(
  'a an and are as at be by for from has have in into is it of on or that the their then this to was were will with'.split(' '),
);
const COMPLETION = /\b(done|completed|resolved|fixed|implemented|tests? pass(?:ed)?|all checks pass(?:ed)?|works now|shipped)\b/i;
const SWITCH = /\b(new task|different (?:task|topic|issue)|switching gears|separate (?:task|issue)|unrelated|next question|moving on|new topic)\b|现在(?:换个|另一个)|另一个问题|切换话题/i;
const CORRECTION = /\b(actually|correction|instead|rather than|do not use|don't use|change .+ from .+ to )\b/i;

interface SpanRange {
  start: number;
  end: number;
  tokens: number;
}

function lexicalTokens(text: string): Set<string> {
  return new Set(
    (text.toLowerCase().match(/[a-z0-9][a-z0-9_./:\\-]*/g) ?? [])
      .filter((token) => token.length > 1 && !STOP_WORDS.has(token)),
  );
}

function taskBoundary(snapshot: ConversationSnapshot, incoming: string): boolean {
  if (!incoming.trim()) return false;
  if (SWITCH.test(incoming)) return true;
  if (CORRECTION.test(incoming)) return false;

  const users = snapshot.nodes.filter((node) => node.role === 'user').slice(-3);
  if (users.length === 0) return false;
  const latestUser = snapshot.nodes.reduce(
    (index, node, current) => (node.role === 'user' ? current : index),
    -1,
  );
  const completed = snapshot.nodes
    .slice(latestUser + 1)
    .some((node) => node.role === 'assistant' && COMPLETION.test(node.text));
  if (!completed) return false;

  const previous = lexicalTokens(users.map((node) => node.text).join(' '));
  const next = lexicalTokens(incoming);
  if (previous.size < 2 || next.size < 2) return false;
  const common = [...next].filter((token) => previous.has(token)).length;
  return (2 * common) / (previous.size + next.size) < 0.12;
}

function oldestSafeRange(
  nodes: readonly SurfaceNode[],
  eligible: (node: SurfaceNode) => boolean,
  used: ReadonlySet<number>,
  minimumTokens: number,
): SpanRange | undefined {
  for (let start = 0; start < nodes.length; start += 1) {
    const first = nodes[start];
    if (first.kind === 'system' || used.has(first.seq) || !eligible(first) || !first.safeCutBefore) continue;
    let tokens = 0;
    for (let end = start; end < nodes.length; end += 1) {
      const node = nodes[end];
      if (node.kind === 'system' || used.has(node.seq) || !eligible(node)) break;
      tokens += node.tokens;
      if (node.safeCutAfter && tokens >= minimumTokens) return { start, end, tokens };
    }
  }
  return undefined;
}

function spanAction(
  nodes: readonly SurfaceNode[],
  range: SpanRange,
  memory: SessionMemoryState | undefined,
  trigger: CompactionTrigger,
  reason: string,
  instruction?: string,
): SpanCompactAction | undefined {
  const span = nodes.slice(range.start, range.end + 1);
  const first = span[0];
  const last = span.at(-1)!;
  if (
    !first.safeCutBefore ||
    !last.safeCutAfter ||
    span.some((node) => node.kind === 'system') ||
    estimateTextTokens(span.map((node) => node.text).join('\n')) <= 0
  ) {
    return undefined;
  }

  let summaryText = renderCheckpointSummary(span, memory);
  if (instruction?.trim()) {
    const terms = lexicalTokens(instruction);
    const lines = summaryText.split('\n');
    const heading = lines.shift() ?? '';
    lines.sort((a, b) => {
      const score = (line: string) => [...terms].filter((term) => line.toLowerCase().includes(term)).length;
      return score(b) - score(a);
    });
    summaryText = [heading, ...lines].join('\n');
  }
  const spanTokens = span.reduce((sum, node) => sum + node.tokens, 0);
  if (estimateTextTokens(summaryText) >= spanTokens) return undefined;

  return {
    startSeq: first.seq,
    endSeq: last.seq,
    summaryText,
    reason,
    trigger,
  };
}

function plan(
  trigger: CompactionTrigger,
  rationale: string,
  memoryState?: SessionMemoryState,
): CompactionPlan {
  const result = emptyPlan(trigger, rationale, { ...EMPTY_AUX_USAGE });
  if (memoryState) result.memoryState = memoryState;
  return result;
}

function updateMemory(
  snapshot: ConversationSnapshot,
  memory: SessionMemoryState | undefined,
  enabled: boolean,
  incoming = '',
): SessionMemoryState | undefined {
  if (!enabled) return memory;
  const nodes = [...snapshot.nodes];
  if (incoming.trim()) {
    const seq = nodes.reduce((max, node) => Math.max(max, node.seq), 0) + 1;
    nodes.push({
      seq,
      role: 'user',
      kind: 'user',
      turn: snapshot.turn,
      tokens: estimateTextTokens(incoming),
      text: incoming,
      safeCutBefore: true,
      safeCutAfter: true,
    });
  }
  return extractAndMergeMemory(nodes, memory);
}

function prunedSavings(
  nodes: readonly SurfaceNode[],
  prunes: CompactionPlan['pruneToolResults'],
): number {
  return prunes.reduce((sum, action) => {
    const node = nodes.find((candidate) => candidate.seq === action.seq);
    return sum + (node ? Math.max(0, node.tokens - estimateTextTokens(action.replacementText)) : 0);
  }, 0);
}

function markUsed(used: Set<number>, nodes: readonly SurfaceNode[], range: SpanRange): void {
  for (const node of nodes.slice(range.start, range.end + 1)) used.add(node.seq);
}

function historyCompactions(
  snapshot: ConversationSnapshot,
  memory: SessionMemoryState | undefined,
  targetTokens: number,
  startingTokens: number,
  trigger: CompactionTrigger,
  eligible: (node: SurfaceNode) => boolean,
  used: Set<number>,
  minTokens: number,
  instruction?: string,
): { actions: SpanCompactAction[]; projectedTokens: number } {
  const actions: SpanCompactAction[] = [];
  let projectedTokens = startingTokens;
  while (projectedTokens > targetTokens) {
    const range = oldestSafeRange(snapshot.nodes, eligible, used, minTokens);
    if (!range) break;
    const action = spanAction(
      snapshot.nodes,
      range,
      memory,
      trigger,
      instruction ? `Compacted history focused on: ${instruction}` : 'Compacted the oldest safe history span',
      instruction,
    );
    if (!action) {
      markUsed(used, snapshot.nodes, range);
      continue;
    }
    actions.push(action);
    markUsed(used, snapshot.nodes, range);
    projectedTokens -= range.tokens - estimateTextTokens(action.summaryText);
  }
  return { actions, projectedTokens };
}

function compactTool(): AlgorithmToolSpec {
  return {
    name: 'compact_context',
    description: 'Compact a safe conversation span or pin an active memory fact.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['compact', 'pin'] },
        startSeq: { type: 'number' },
        endSeq: { type: 'number' },
        key: { type: 'string' },
        value: { type: 'string' },
        category: { type: 'string', enum: ['constraints', 'decisions', 'files', 'errors', 'env', 'tasks'] },
      },
      required: ['action'],
      additionalProperties: false,
    },
    async execute(args, context) {
      if (args.action === 'pin') {
        if (typeof args.key !== 'string' || typeof args.value !== 'string') {
          return { ok: false, message: 'Pin requires string key and value.' };
        }
        const category = args.category as MemoryCategory | undefined;
        const memoryState = pinMemoryFact(context.memory, args.key, args.value, category);
        return { ok: true, message: 'Memory fact pinned.', plan: plan('model-tool', 'Pinned a memory fact', memoryState) };
      }
      if (args.action !== 'compact' || typeof args.startSeq !== 'number' || typeof args.endSeq !== 'number') {
        return { ok: false, message: 'Compact requires startSeq and endSeq.' };
      }
      const start = context.snapshot.nodes.findIndex((node) => node.seq === args.startSeq);
      const end = context.snapshot.nodes.findIndex((node) => node.seq === args.endSeq);
      if (start < 0 || end < start) return { ok: false, message: 'Invalid span sequence range.' };
      const range = { start, end, tokens: context.snapshot.nodes.slice(start, end + 1).reduce((sum, node) => sum + node.tokens, 0) };
      const memoryState = updateMemory(context.snapshot, context.memory, context.config.enableMemoryEnhancement);
      const action = spanAction(context.snapshot.nodes, range, memoryState, 'model-tool', 'Model-requested compaction');
      if (!action) return { ok: false, message: 'Span is unsafe or its checkpoint would not save tokens.' };
      const result = plan('model-tool', 'Compacted the requested safe span', memoryState);
      result.compactSpans.push(action);
      return { ok: true, message: 'Span compacted.', plan: result };
    },
  };
}

function targetPressure(config: AlgorithmConfig): number {
  const adjustment = config.mode === 'aggressive' ? -0.1 : config.mode === 'conservative' ? 0.08 : 0;
  return Math.max(0.35, Math.min(0.9, config.targetPressureRatio + adjustment));
}

export function createCompactionAlgorithm(): CompactionAlgorithm {
  return {
    name: 'epoch-memory-compactor',
    version: '2.0.0',
    getTools(config) {
      return config.enableModelTool ? [compactTool()] : [];
    },
    getSystemGuidance(_config: AlgorithmConfig) {
      return GUIDANCE;
    },
    async onPreStep(input: PreStepInput) {
      const { snapshot, config } = input;
      const memoryState = updateMemory(snapshot, input.memory, config.enableMemoryEnhancement, input.incomingUserText);
      const switched = config.enableTaskBoundaryDetection && input.isNewUserTurn &&
        taskBoundary(snapshot, input.incomingUserText);
      const pressureLimit = targetPressure(config);
      const pressure = snapshot.pressureRatio >= pressureLimit;
      const prunes = config.enableToolPruning
        ? selectToolPrunes(snapshot.nodes, config, {
            currentTurn: snapshot.turn,
            compactionEpoch: switched || pressure,
          })
        : [];
      const used = new Set<number>();
      const taskResult = switched
        ? historyCompactions(
            snapshot,
            memoryState,
            0,
            snapshot.totalTokens - prunedSavings(snapshot.nodes, prunes),
            'task-boundary',
            (node) => node.kind !== 'system' && !(node.role === 'user' && node.text.trim() === input.incomingUserText.trim()),
            used,
            config.minTokensToCompact,
          )
        : { actions: [], projectedTokens: snapshot.totalTokens - prunedSavings(snapshot.nodes, prunes) };
      const shouldCompactForPressure = pressure || taskResult.projectedTokens > snapshot.contextWindow * pressureLimit;
      const pressureResult = shouldCompactForPressure
        ? historyCompactions(
            snapshot,
            memoryState,
            snapshot.contextWindow * pressureLimit,
            taskResult.projectedTokens,
            'pressure',
            (node) => node.kind !== 'system' && (node.turn === 0 || node.turn < snapshot.turn),
            used,
            config.minTokensToCompact,
          )
        : { actions: [], projectedTokens: taskResult.projectedTokens };
      const compactSpans = [...taskResult.actions, ...pressureResult.actions];
      const activePrunes = prunes.filter((action) => !used.has(action.seq));
      const trigger: CompactionTrigger =
        switched && pressureResult.actions.length > 0 ? 'hybrid' :
        switched && taskResult.actions.length > 0 ? 'task-boundary' :
        pressureResult.actions.length > 0 ? 'pressure' :
        activePrunes.length > 0 ? 'tool-prune' : 'none';
      const result = plan(trigger, 'Deterministic memory update and safe history scheduling', memoryState);
      result.pruneToolResults = activePrunes;
      result.compactSpans = compactSpans;
      result.diagnostics.metrics = {
        pressureRatio: snapshot.pressureRatio,
        projectedTokens: pressureResult.projectedTokens,
        taskBoundary: switched,
      };
      return result;
    },
    async onTurnEnd(input: TurnEndInput) {
      return updateMemory(input.snapshot, input.memory, input.config.enableMemoryEnhancement);
    },
    async onOverflow(input: OverflowInput) {
      const { snapshot, config } = input;
      const memoryState = updateMemory(snapshot, input.memory, config.enableMemoryEnhancement);
      const aggressiveConfig = { ...config, mode: 'aggressive' as const };
      const prunes = config.enableToolPruning
        ? selectToolPrunes(snapshot.nodes, aggressiveConfig, {
            currentTurn: snapshot.turn,
            compactionEpoch: true,
          })
        : [];
      const used = new Set<number>();
      const target = snapshot.contextWindow * 0.42;
      const compacted = historyCompactions(
        snapshot,
        memoryState,
        target,
        snapshot.totalTokens - prunedSavings(snapshot.nodes, prunes),
        'overflow',
        (node) => node.kind !== 'system',
        used,
        Math.min(config.minTokensToCompact, 120),
      );
      const activePrunes = prunes.filter((action) => !used.has(action.seq));
      const result = plan('overflow', 'Aggressively reduced pressure with safe spans', memoryState);
      result.pruneToolResults = activePrunes;
      result.compactSpans = compacted.actions;
      result.diagnostics.metrics = { projectedTokens: compacted.projectedTokens, targetTokens: target };
      return result;
    },
    async onManualCompact(input: ManualCompactInput) {
      const { snapshot, config } = input;
      const memoryState = updateMemory(snapshot, input.memory, config.enableMemoryEnhancement);
      const used = new Set<number>();
      const compacted = historyCompactions(
        snapshot,
        memoryState,
        0,
        snapshot.totalTokens,
        'manual',
        (node) => node.kind !== 'system',
        used,
        config.minTokensToCompact,
        input.instruction,
      );
      const result = plan('manual', 'Compacted all eligible safe history', memoryState);
      result.compactSpans = compacted.actions;
      result.diagnostics.metrics = { projectedTokens: compacted.projectedTokens };
      return result;
    },
  };
}
