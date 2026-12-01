declare module '@deepseek-ai/dsh-home-paths' {
  export function resolveDshHome(): string;
}

declare module '@deepseek-ai/dsh-compaction' {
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
