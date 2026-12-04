import {
  isCompactCheckpointSource,
  toolPairingBalancedAfter,
  toolPairingBalancedBefore,
  type CompactionResult,
} from '@deepseek-ai/dsh-compaction';
import { BlockAssembler } from '@deepseek-ai/dsh-llm';
import { SessionSeq } from '@deepseek-ai/dsh-session';

const INJECTED_SOURCE_KINDS = new Set([
  'agent-instructions',
  'runtime-context',
  'skill-catalog',
  'time-context',
  'tool-jobs',
]);

const PROTECTED_SOURCE_KINDS = new Set([
  'agent-instructions',
  'runtime-context',
  'skill-catalog',
]);

const REVIEW_EXCERPT_CHARS = 1200;
const REVIEW_MAX_TOKENS = 256;

export interface SurfaceItem {
  seq: number;
  role: 'system' | 'user' | 'assistant' | 'tool';
  kind: 'system' | 'user' | 'assistant' | 'tool-result' | 'compaction-checkpoint';
  turn: number;
  text: string;
  sourceKind?: string;
  safeCutBefore: boolean;
  safeCutAfter: boolean;
}

export interface CompactOutcome {
  compacted: boolean;
  shadowedCount: number;
  shadowedTokens: number;
  message: string;
}

export function flattenContentBlocks(blocks: readonly any[] | undefined): string {
  if (!Array.isArray(blocks) || blocks.length === 0) return '';
  const parts: string[] = [];
  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text);
    } else if (block.type === 'tool-call') {
      parts.push(`[tool_call:${block.name}(${String(block.arguments ?? '').slice(0, 400)})]`);
    } else if (block.type === 'image') {
      parts.push('[image]');
    }
  }
  return parts.join('\n').trim();
}

function isInjected(node: SurfaceItem): boolean {
  return Boolean(node.sourceKind && INJECTED_SOURCE_KINDS.has(node.sourceKind));
}

function isProtected(node: SurfaceItem): boolean {
  return node.kind === 'system' || Boolean(node.sourceKind && PROTECTED_SOURCE_KINDS.has(node.sourceKind));
}

function isHumanUser(node: SurfaceItem): boolean {
  return node.role === 'user' && node.kind !== 'compaction-checkpoint' && !isInjected(node);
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

export function inspectSurface(session: any, currentTurn: number): SurfaceItem[] {
  const turnBySeq = mapSurfaceSeqTurns(session);
  const seqs: number[] = [...(session?.surface?.nodes ?? [])];
  const nodes: SurfaceItem[] = [];

  for (const seq of seqs) {
    const ev = session.eventAt(seq);
    if (!ev) continue;
    const msg = typeof session.deriveEventMessage === 'function' ? session.deriveEventMessage(ev) : ev.data?.message ?? ev.data;
    const blocks = msg?.content ?? ev.data?.content;
    const text = flattenContentBlocks(blocks);

    let role: SurfaceItem['role'] = 'user';
    let kind: SurfaceItem['kind'] = 'user';
    let sourceKind: string | undefined;

    if (ev.type === 'system/message') {
      role = 'system';
      kind = 'system';
    } else if (ev.type === 'assistant/message') {
      role = 'assistant';
      kind = 'assistant';
    } else if (ev.type === 'tool/result') {
      role = 'tool';
      kind = 'tool-result';
    } else if (ev.type === 'user/message') {
      role = 'user';
      const source = ev.data?.source ?? msg?.source;
      sourceKind = typeof source?.kind === 'string' ? source.kind : undefined;
      kind = source && isCompactCheckpointSource(source) ? 'compaction-checkpoint' : 'user';
    } else {
      role = msg?.role === 'assistant' ? 'assistant' : msg?.role === 'system' ? 'system' : 'user';
      kind = role;
    }

    nodes.push({
      seq,
      role,
      kind,
      turn: turnBySeq.get(seq) ?? currentTurn,
      text,
      ...(sourceKind ? { sourceKind } : {}),
      safeCutBefore: toolPairingBalancedBefore(session, seq),
      safeCutAfter: toolPairingBalancedAfter(session, seq),
    });
  }

  return nodes;
}

function findIncomingUserSeq(nodes: readonly SurfaceItem[], currentTurn: number, incomingText: string): number | undefined {
  const trimmed = incomingText.trim();
  if (!trimmed) return undefined;
  return [...nodes]
    .reverse()
    .find((n) => isHumanUser(n) && n.turn === currentTurn && n.text.trim() === trimmed)
    ?.seq;
}

function selectCompactableSpan(
  nodes: readonly SurfaceItem[],
  excludeSeq?: number,
): SurfaceItem[] | undefined {
  const candidates = nodes.filter((n) => !isProtected(n) && n.seq !== excludeSeq);
  if (candidates.length === 0) return undefined;

  const start = candidates.findIndex((n) => n.safeCutBefore);
  if (start < 0) return undefined;

  let end = candidates.length - 1;
  while (end >= start && !candidates[end].safeCutAfter) end -= 1;
  if (end < start) return undefined;

  const span = candidates.slice(start, end + 1);
  if (span.length === 1 && span[0].kind === 'compaction-checkpoint') return undefined;
  return span;
}

function excerpt(text: string, maxChars: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxChars) return clean;
  const head = Math.ceil(maxChars * 0.65);
  const tail = Math.max(0, maxChars - head - 5);
  return `${clean.slice(0, head)} ... ${clean.slice(-tail)}`;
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

/**
 * Ask the active primary model whether a new incoming user message starts
 * a distinct new task so prior history should be compacted first.
 */
export async function reviewIsNewTask(
  ctx: any,
  agent: any,
  nodes: readonly SurfaceItem[],
  currentTurn: number,
  incomingText: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const incomingSeq = findIncomingUserSeq(nodes, currentTurn, incomingText);
  const prior = nodes.filter((n) => !isProtected(n) && n.seq !== incomingSeq);
  if (!prior.some(isHumanUser)) return false;
  if (!selectCompactableSpan(nodes, incomingSeq)) return false;

  const header = agent?.session?.requestHeader?.()?.config;
  const provider = header?.provider || agent?.options?.provider;
  const model = header?.model || agent?.options?.model;
  if (!provider || !model) return false;

  const recentPrior = prior
    .filter((n) => !isInjected(n))
    .slice(-8)
    .map((n) => `[${n.kind === 'compaction-checkpoint' ? 'checkpoint' : n.role}] ${excerpt(n.text, REVIEW_EXCERPT_CHARS)}`)
    .join('\n');

  const prompt = [
    'Decide whether the incoming user message starts a NEW, unrelated task (or clearly closes the previous task) so prior conversation history should be compacted first.',
    'Return {"newTask":false} if the incoming message is a follow-up, clarification, correction, or continuation of the current task.',
    'Reply ONLY with valid JSON: {"newTask":true} or {"newTask":false}.',
    '',
    '<recent-history>',
    recentPrior,
    '</recent-history>',
    '',
    '<incoming-user-message>',
    excerpt(incomingText, REVIEW_EXCERPT_CHARS),
    '</incoming-user-message>',
  ].join('\n');

  const assembler = new BlockAssembler();
  for await (const chunk of ctx.llm.stream({
    provider,
    model,
    messages: [
      { role: 'system', content: [{ type: 'text', text: 'You classify whether a new user message starts a new task. Output only strict JSON.' }] },
      { role: 'user', content: [{ type: 'text', text: prompt }] },
    ],
    maxTokens: REVIEW_MAX_TOKENS,
    temperature: 0.0,
    sessionId: agent.session.id,
    purpose: 'compaction',
    ...(signal ? { signal } : {}),
  })) {
    assembler.push(chunk);
  }

  const finish = assembler.finish;
  if (finish?.kind === 'error' || finish?.kind === 'aborted') {
    throw new Error(finish.failure?.message ?? `new-task review ${finish.kind}`);
  }

  const text = assembler
    .blocks()
    .filter((b: any) => b?.type === 'text' && typeof b.text === 'string')
    .map((b: any) => b.text)
    .join('\n')
    .trim();

  const cleaned = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  const parsed = JSON.parse(cleaned);
  if (!parsed || typeof parsed !== 'object' || typeof parsed.newTask !== 'boolean') {
    throw new Error(`Invalid new-task review JSON: ${text.slice(0, 120)}`);
  }
  return parsed.newTask;
}

/**
 * Delegate history compaction directly to DSH's native CompactionEngine
 * (`ctx.compaction.compactRegion`), preserving DSH's built-in summarizer,
 * cache-friendly replay prefix, shrink check, and durable checkpoint protocol.
 */
export async function compactWithNativeEngine(
  ctx: any,
  agent: any,
  options: {
    currentTurn: number;
    excludeIncomingText?: string;
    signal?: AbortSignal;
  },
): Promise<CompactOutcome> {
  const session = agent.session;
  if (!ctx.compaction || typeof ctx.compaction.compactRegion !== 'function') {
    return {
      compacted: false,
      shadowedCount: 0,
      shadowedTokens: 0,
      message: 'DSH native compaction engine is unavailable.',
    };
  }
  if (hasActiveCompactionLock(session)) {
    return {
      compacted: false,
      shadowedCount: 0,
      shadowedTokens: 0,
      message: 'Compaction already active on this session.',
    };
  }

  const nodes = inspectSurface(session, options.currentTurn);
  const excludeSeq = options.excludeIncomingText
    ? findIncomingUserSeq(nodes, options.currentTurn, options.excludeIncomingText)
    : undefined;
  const span = selectCompactableSpan(nodes, excludeSeq);
  if (!span || span.length === 0) {
    return {
      compacted: false,
      shadowedCount: 0,
      shadowedTokens: 0,
      message: 'No compactable conversation history found.',
    };
  }

  const startSeq = SessionSeq(span[0].seq);
  const endSeq = SessionSeq(span[span.length - 1].seq);
  const result: CompactionResult = await ctx.compaction.compactRegion(startSeq, endSeq, agent, options.signal);

  return {
    compacted: true,
    shadowedCount: result.shadowedSeqs.length,
    shadowedTokens: result.shadowedTokenCount,
    message: `Compacted ${result.shadowedSeqs.length} messages (~${result.shadowedTokenCount} tokens) via DSH native compaction.`,
  };
}
