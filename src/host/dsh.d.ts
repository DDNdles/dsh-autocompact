declare module '@deepseek-ai/dsh-home-paths' {
  export function resolveDshHome(): string;
}

declare module '@deepseek-ai/dsh-compaction' {
  export type CompactionTrigger = 'pressure' | 'context-overflow';
  export type ManualCompactionErrorCode =
    | 'busy'
    | 'cancelled'
    | 'changed'
    | 'summary'
    | 'commit'
    | 'persistence';
  export interface CompactionResult {
    compactionId: string;
    sourceCommandId?: string;
    startSeq: number;
    summarySeq: number;
    endSeq: number;
    summary: any[];
    shadowedRange: { start: number; end: number };
    shadowedSeqs: number[];
    shadowedTokenCount: number;
  }
  export class ManualCompactionError extends Error {
    readonly code: ManualCompactionErrorCode;
    constructor(code: ManualCompactionErrorCode, message: string, options?: ErrorOptions);
  }
  export abstract class CompactionEngine {
    protected readonly ctx: any;
    constructor(ctx: any);
    abstract compactIfNeeded(
      agent: any,
      trigger: CompactionTrigger,
      signal: AbortSignal,
    ): Promise<CompactionResult | null>;
    abstract compactNow(
      agent: any,
      signal: AbortSignal,
      sourceCommandId?: string,
    ): Promise<CompactionResult | null>;
    abstract compactRegion(
      start: number,
      end: number,
      agent: any,
      signal?: AbortSignal,
    ): Promise<CompactionResult>;
  }
  export function CompactionId(id: string): string;
  export function compactCheckpointSource(
    compactionId: string,
    sourceCommandId?: string,
  ): Readonly<{ kind: 'compact-checkpoint'; compactionId: string; sourceCommandId?: string }>;
  export function isCompactCheckpointSource(source: unknown): boolean;
  export function toolPairingBalancedBefore(session: any, seq: number): boolean;
  export function toolPairingBalancedAfter(session: any, seq: number): boolean;
}

declare module '@deepseek-ai/dsh-llm' {
  export const CONTEXT_WINDOW_EXCEEDED_CODE: string;
  export class BlockAssembler {
    readonly finish: any;
    readonly usage: any;
    push(chunk: any): void;
    blocks(): any[];
  }
  export function createUserMessage(input: { content: any[]; source?: any }): any;
  export function freezeMessage<T>(message: T): T;
  export function errorChain(error: unknown): unknown;
}

declare module '@deepseek-ai/dsh-session' {
  export function SessionSeq(seq: number): number;
}
