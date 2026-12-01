/**
 * Pure, framework-agnostic contracts for the dsh-autocompact algorithm module.
 *
 * Host integration (DSH Cordis/Session/UI/RPC) adapts to these interfaces;
 * algorithm code inside `src/algorithm/` must stay self-contained with zero
 * host/framework dependencies.
 */

export type CompactionMode = 'conservative' | 'balanced' | 'aggressive';

export type CompactionTrigger =
  | 'none'
  | 'task-boundary'
  | 'model-tool'
  | 'tool-prune'
  | 'pressure'
  | 'overflow'
  | 'manual'
  | 'hybrid';

export interface AlgorithmConfig {
  enabled: boolean;
  mode: CompactionMode;
  enableTaskBoundaryDetection: boolean;
  enableModelTool: boolean;
  enableToolPruning: boolean;
  enableMemoryEnhancement: boolean;
  targetPressureRatio: number;
  minTokensToCompact: number;
}

export const DEFAULT_ALGORITHM_CONFIG: Readonly<AlgorithmConfig> = Object.freeze({
  enabled: true,
  mode: 'balanced',
  enableTaskBoundaryDetection: true,
  enableModelTool: true,
  enableToolPruning: true,
  enableMemoryEnhancement: true,
  targetPressureRatio: 0.65,
  minTokensToCompact: 2500,
});

export interface SurfaceToolCall {
  callId: string;
  name: string;
  arguments: string;
}

export interface SurfaceNode {
  /** Monotonic DSH session surface sequence number. */
  seq: number;
  role: 'system' | 'user' | 'assistant' | 'tool';
  kind: 'system' | 'user' | 'assistant' | 'tool-result' | 'compaction-checkpoint';
  /** 1-based turn index when known, or 0 for pre-turn/system nodes. */
  turn: number;
  /** Estimated/priced token count of this surface node. */
  tokens: number;
  /** Flattened text view of the node content. */
  text: string;
  toolCalls?: readonly SurfaceToolCall[];
  toolCallId?: string;
  toolName?: string;
  toolArgs?: string;
  isToolError?: boolean;
  /** Optional DSH message source kind (e.g. 'user', 'agent-instructions', 'runtime-context', 'skill-catalog', 'time-context', 'tool-jobs', 'compact-checkpoint'). */
  sourceKind?: string;
  /** True iff cutting immediately before this node preserves tool-call/result pairing. */
  safeCutBefore: boolean;
  /** True iff cutting immediately after this node preserves tool-call/result pairing. */
  safeCutAfter: boolean;
  alreadyPruned?: boolean;
  timestampMs?: number;
}

export interface LlmTokenUsage {
  inputTokens: number;
  outputTokens: number;
  cachedTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
}

export interface ConversationSnapshot {
  sessionId: string;
  turn: number;
  step: number;
  /** Current active surface nodes in presentation order. Node 0 may be `system`. */
  nodes: readonly SurfaceNode[];
  systemTokens: number;
  toolsTokens: number;
  surfaceTokens: number;
  /** Total prompt pressure (surface + tool definitions). */
  totalTokens: number;
  contextWindow: number;
  pressureRatio: number;
  lastUsage?: LlmTokenUsage;
  compactionCount: number;
  turnsSinceLastCompaction: number;
}

export interface AuxLlmUsage {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
}

export const EMPTY_AUX_USAGE: Readonly<AuxLlmUsage> = Object.freeze({
  calls: 0,
  inputTokens: 0,
  outputTokens: 0,
  cachedTokens: 0,
});

export interface LlmChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface LlmCompletionRequest {
  messages: readonly LlmChatMessage[];
  maxTokens?: number;
  temperature?: number;
  purpose: 'classify' | 'summarize' | 'extract-memory' | 'other';
  /**
   * Hint to the host adapter: when true, the host may reuse the active
   * conversation's warm prefix cache if routing to the same model.
   */
  reuseConversationPrefix?: boolean;
}

export interface LlmCompletionResponse {
  text: string;
  usage: LlmTokenUsage;
}

export interface LlmClient {
  complete(request: LlmCompletionRequest, signal?: AbortSignal): Promise<LlmCompletionResponse>;
}

/**
 * Serializable per-session memory & algorithmic state persisted by the host.
 * `promptSection` is rendered into the system prompt when memory enhancement is enabled.
 */
export interface SessionMemoryState {
  version: number;
  promptSection: string;
  data: Record<string, unknown>;
}

export interface ToolPruneAction {
  seq: number;
  replacementText: string;
  reason: string;
}

export interface SpanCompactAction {
  /** Inclusive first surface node seq to replace (must have safeCutBefore === true and kind !== 'system'). */
  startSeq: number;
  /** Inclusive last surface node seq to replace (must have safeCutAfter === true and >= startSeq). */
  endSeq: number;
  /** Replacement checkpoint summary text (must be strictly smaller in tokens than the replaced span). */
  summaryText: string;
  reason: string;
  trigger: CompactionTrigger;
}

export interface CompactionPlan {
  pruneToolResults: ToolPruneAction[];
  compactSpans: SpanCompactAction[];
  memoryState?: SessionMemoryState;
  auxUsage: AuxLlmUsage;
  diagnostics: {
    trigger: CompactionTrigger;
    rationale: string;
    metrics?: Record<string, number | string | boolean>;
  };
}

export interface PreStepInput {
  snapshot: ConversationSnapshot;
  /** Newly submitted user message text(s) for this step, empty if tool-continuation step. */
  incomingUserText: string;
  isNewUserTurn: boolean;
  memory?: SessionMemoryState;
  config: AlgorithmConfig;
  llm: LlmClient;
  signal?: AbortSignal;
}

export interface TurnEndInput {
  snapshot: ConversationSnapshot;
  memory?: SessionMemoryState;
  config: AlgorithmConfig;
  llm: LlmClient;
  signal?: AbortSignal;
}

export interface OverflowInput {
  snapshot: ConversationSnapshot;
  memory?: SessionMemoryState;
  config: AlgorithmConfig;
  llm: LlmClient;
  signal?: AbortSignal;
}

export interface ManualCompactInput {
  snapshot: ConversationSnapshot;
  instruction?: string;
  memory?: SessionMemoryState;
  config: AlgorithmConfig;
  llm: LlmClient;
  signal?: AbortSignal;
}

export interface AlgorithmToolContext {
  snapshot: ConversationSnapshot;
  memory?: SessionMemoryState;
  config: AlgorithmConfig;
  llm: LlmClient;
  signal?: AbortSignal;
}

export interface AlgorithmToolResult {
  ok: boolean;
  message: string;
  plan?: CompactionPlan;
}

export interface AlgorithmToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  execute(args: Record<string, unknown>, ctx: AlgorithmToolContext): Promise<AlgorithmToolResult>;
}

export interface CompactionAlgorithm {
  readonly name: string;
  readonly version: string;
  getTools(config: AlgorithmConfig): readonly AlgorithmToolSpec[];
  getSystemGuidance(config: AlgorithmConfig, memory?: SessionMemoryState): string;
  onPreStep(input: PreStepInput): Promise<CompactionPlan>;
  onTurnEnd?(input: TurnEndInput): Promise<SessionMemoryState | undefined>;
  onOverflow(input: OverflowInput): Promise<CompactionPlan>;
  onManualCompact(input: ManualCompactInput): Promise<CompactionPlan>;
}

/** Deterministic token estimator aligned with DSH's token-meter heuristic (~4 chars/token + framing). */
export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 4) + 4;
}

export function emptyPlan(
  trigger: CompactionTrigger = 'none',
  rationale = 'No compaction needed',
  auxUsage: AuxLlmUsage = { ...EMPTY_AUX_USAGE },
): CompactionPlan {
  return {
    pruneToolResults: [],
    compactSpans: [],
    auxUsage,
    diagnostics: { trigger, rationale },
  };
}
