export class ManualCompactionError extends Error {
  override readonly name = 'ManualCompactionError';
  constructor(
    readonly code: string,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

export abstract class CompactionEngine {
  protected readonly ctx: any;
  constructor(ctx: any) {
    this.ctx = ctx;
    if (ctx && typeof ctx === 'object') {
      ctx.compaction = this;
    }
  }
}

export function CompactionId(id: string): string {
  return id;
}

export function compactCheckpointSource(compactionId: string, sourceCommandId?: string) {
  return Object.freeze({
    kind: 'compact-checkpoint' as const,
    compactionId,
    ...(sourceCommandId === undefined ? {} : { sourceCommandId }),
  });
}

export function isCompactCheckpointSource(source: unknown): boolean {
  return Boolean(source && typeof source === 'object' && (source as any).kind === 'compact-checkpoint');
}

function computeBalances(session: any) {
  const nodes: number[] = session?.surface?.nodes ?? [];
  const cuts: boolean[] = [true];
  const indexBySeq = new Map<number, number>();
  let open = 0;
  nodes.forEach((seq, idx) => {
    indexBySeq.set(seq, idx);
    const ev = session.eventAt(seq);
    if (ev?.type === 'assistant/message') {
      const blocks = ev.data?.message?.content ?? [];
      open += blocks.filter((b: any) => b?.type === 'tool-call').length;
    } else if (ev?.type === 'tool/result') {
      open -= 1;
    }
    cuts.push(open === 0);
  });
  return { cuts, indexBySeq };
}

export function toolPairingBalancedBefore(session: any, seq: number): boolean {
  const { cuts, indexBySeq } = computeBalances(session);
  const idx = indexBySeq.get(seq);
  if (idx === undefined) throw new Error(`seq ${seq} not found`);
  return cuts[idx];
}

export function toolPairingBalancedAfter(session: any, seq: number): boolean {
  const { cuts, indexBySeq } = computeBalances(session);
  const idx = indexBySeq.get(seq);
  if (idx === undefined) throw new Error(`seq ${seq} not found`);
  return cuts[idx + 1];
}
