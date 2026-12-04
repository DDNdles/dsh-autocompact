declare module '@deepseek-ai/dsh-compaction' {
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
  export function isCompactCheckpointSource(source: unknown): boolean;
  export function toolPairingBalancedBefore(session: any, seq: number): boolean;
  export function toolPairingBalancedAfter(session: any, seq: number): boolean;
}

declare module '@deepseek-ai/dsh-llm' {
  export class BlockAssembler {
    readonly finish: any;
    readonly usage: any;
    push(chunk: any): void;
    blocks(): any[];
  }
}

declare module '@deepseek-ai/dsh-session' {
  export function SessionSeq(seq: number): number;
}
