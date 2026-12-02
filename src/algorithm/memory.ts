import type { SessionMemoryState, SurfaceNode } from './contracts.js';

export type MemoryCategory = 'constraints' | 'decisions' | 'files' | 'errors' | 'env' | 'tasks';
export interface MemoryOptions { maxFacts?: number; maxChars?: number; }

interface Fact { category: MemoryCategory; key: string; value: string; }
interface Deprecated { value: string; seq: number; }
interface TurnNote { turn: number; seq: number; role: string; text: string; }
interface Ledger {
  version: 1;
  pinned: Record<string, Fact>;
  superseded: Deprecated[];
  turnNotes: TurnNote[];
  reviewedThroughSeq?: number;
}

const SIGNAL = /`[^`]+`|(?:[A-Za-z]:\\|\/|\.{0,2}\/)[\w./\\@:+-]+(?::\d+(?::\d+)?)?|\b(?:E[A-Z0-9_-]{2,}|HTTP[_ -]?\d{3}|[A-Z]{2,}-\d+|[A-Z][A-Z0-9_]{2,})\b|\b\d+(?:\.\d+)?\s*(?:<=|>=|ms|s|MB|GB|px|rem|em|%|tokens?)\b|(?:<=|>=)\s*\d/i;
const TOOL_SIGNAL =
  /\b(FATAL|ERROR|PASS|FAIL|SUMMARY|RESULT|SOAK|FLAG|SYNTH|CLUSTER|LAG)\b|致命|错误|失败|通过|摘要|结果|修复/i;
const CORRECTIONS = [
  /\b(?:do\s+not|don't|dont)\s+use\s+`([^`]+)`/gi,
  /\b(?:replacing|removed)\s+`([^`]+)`/gi,
  /\bfrom\s+`([^`]+)`\s+to\s+`[^`]+`/gi,
  /\bchange\b.{0,100}?\bfrom\s+`?([^` ,;]+)`?\s+to\s+`?([^` ,;]+)`?/gi,
  /(?:不要|不再|请勿|禁止)\s*使用\s*`?([^`，。；;、\s]+)`?/g,
  /从\s*`?([^`，。；;、\s]+)`?\s*(?:改为|改成|调整为|替换为)\s*`?[^`，。；;、\s]+`?/g,
  /(?:把|将)\s*[^，。；;]*?(?:从|由)\s*`?([^`，。；;、\s]+)`?\s*(?:改为|改成|调整为|替换为)\s*`?[^`，。；;、\s]+`?/g,
];
const INJECTED_SOURCE_KINDS = new Set([
  'agent-instructions',
  'runtime-context',
  'skill-catalog',
  'time-context',
  'tool-jobs',
]);

function readLedger(memory?: SessionMemoryState): Ledger {
  const raw = memory?.data.memoryLedger;
  if (raw === undefined) return { version: 1, pinned: {}, superseded: [], turnNotes: [] };
  if (!raw || typeof raw !== 'object' || (raw as Ledger).version !== 1) throw new Error('Invalid memory ledger version');
  const ledger = raw as Ledger;
  if (!ledger.pinned || !Array.isArray(ledger.superseded) || !Array.isArray(ledger.turnNotes)) {
    throw new Error('Invalid memory ledger data');
  }
  return ledger;
}

function category(key: string): MemoryCategory {
  if (/\b(path|file|source|workspace)\b|路径|文件|工作区|源码/i.test(key)) return 'files';
  if (/\b(error|code|exception|fix)\b|错误|异常|修复/i.test(key)) return 'errors';
  if (/\b(env|config|port|host|url|header|flag)\b|环境|配置|端口|主机|网址|标志/i.test(key)) return 'env';
  if (/\b(task|goal|milestone)\b|任务|目标|里程碑/i.test(key)) return 'tasks';
  if (/\b(limit|retry|timeout|budget|threshold|token|size|count)\b|限制|重试|超时|预算|阈值|令牌|大小|数量/i.test(key)) {
    return 'constraints';
  }
  return 'decisions';
}

function deprecatedValues(text: string, seq: number): Deprecated[] {
  const found: Deprecated[] = [];
  for (const pattern of CORRECTIONS) {
    pattern.lastIndex = 0;
    for (const match of text.matchAll(pattern)) {
      const value = match[1]?.trim();
      if (value && !found.some((item) => item.value === value)) found.push({ value, seq });
    }
  }
  return found;
}

function correctionFact(text: string): Fact | undefined {
  const change = text.match(/\bchange\s+(?:the\s+)?([\w.-]+)\s+from\s+`?([^` ,;]+)`?\s+to\s+`?([^` ,;]+)`?/i);
  const replace = text.match(/\b(?:replacing|switch(?:ing)?\s+to)\s+`([^`]+)`\s+(?:with|for|to)\s+`([^`]+)`/i);
  const pair = text.match(/\bfrom\s+`([^`]+)`\s+to\s+`([^`]+)`/i);
  const negation = text.match(/\b(?:do\s+not|don't|dont)\s+use\s+`([^`]+)`[^.\n]*?\b(?:switch|use|set)\s+(?:to\s+)?`([^`]+)`/i);
  const changeZh = text.match(/(?:把|将)?\s*([\p{Script=Han}\w.-]+)\s*(?:从|由)\s*`?([^`，。；;、\s]+)`?\s*(?:改为|改成|调整为|替换为)\s*`?([^`，。；;、\s]+)`?/u);
  const negationZh = text.match(/(?:不要|不再|请勿|禁止)\s*使用\s*`?([^`，。；;、\s]+)`?[^。\n]*?(?:改用|换成|使用)\s*`?([^`，。；;、\s]+)`?/);
  if (change) return { category: category(change[1]), key: change[1].toLowerCase(), value: change[3] };
  if (replace) return { category: 'decisions', key: `replacement:${replace[1]}`, value: replace[2] };
  if (pair) return { category: 'decisions', key: `correction:${pair[1]}`, value: pair[2] };
  if (negation) return { category: 'decisions', key: `replacement:${negation[1]}`, value: negation[2] };
  if (changeZh) return { category: category(changeZh[1]), key: changeZh[1].toLowerCase(), value: changeZh[3] };
  if (negationZh) return { category: 'decisions', key: `replacement:${negationZh[1]}`, value: negationZh[2] };
  return undefined;
}

function noteLines(node: SurfaceNode): string[] {
  if (node.sourceKind && INJECTED_SOURCE_KINDS.has(node.sourceKind)) return [];
  const lines = node.text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (node.kind === 'compaction-checkpoint') {
    return lines.filter((line) =>
      !/^##\s*(Pinned Memory|Preserved Context)\s*$/i.test(line) &&
      !/^<\/?compacted-summary>\s*$/i.test(line) &&
      !/^(?:here is|previous|prior) (?:the )?(?:compacted )?summary\b/i.test(line),
    );
  }
  if (node.kind === 'tool-result') {
    const line = lines.find((item) => TOOL_SIGNAL.test(item));
    return line ? [line] : [];
  }
  if (node.role !== 'user' && node.role !== 'assistant') return [];
  return lines.filter((line) => line.length <= 360 || SIGNAL.test(line));
}

function mentionsDeprecated(note: TurnNote, dep: Deprecated, ledger: Ledger): boolean {
  const value = dep.value.trim();
  if (!value) return false;
  const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const quoted = new RegExp('`' + escaped + '`', 'i').test(note.text);
  if (/^\d{1,2}$/.test(value) && !quoted) {
    const correction = ledger.turnNotes.find((item) => item.seq === dep.seq)?.text ?? '';
    const domain = correction.match(/(port|retries|retry|timeout|limit|budget|tokens?|size|threshold|version|workers?|threads?|端口|重试|超时|限制|预算|令牌|大小|阈值|版本|工作线程)/i)?.[1];
    return Boolean(domain && new RegExp('\\b' + domain + '\\b', 'i').test(note.text) &&
      new RegExp('(?<![A-Za-z0-9_.-])' + escaped + '(?![A-Za-z0-9_.-])').test(note.text));
  }
  return new RegExp('(?<![A-Za-z0-9_.-])' + escaped + '(?![A-Za-z0-9_.-])', 'i').test(note.text);
}

function render(ledger: Ledger, options: MemoryOptions = {}): string {
  const maxChars = options.maxChars ?? 3200;
  const activeNotes = ledger.turnNotes
    .filter((note) => !ledger.superseded.some((dep) => note.seq < dep.seq && mentionsDeprecated(note, dep, ledger)))
    .filter((note, index, all) => all.findIndex((other) => other.text === note.text) === index)
    .sort((a, b) => a.seq - b.seq || a.turn - b.turn);
  const facts = Object.values(ledger.pinned).slice(-(options.maxFacts ?? 32));
  const pinned = facts.length
    ? `## Pinned Memory\n${facts.map((fact) => `- [${fact.category}] ${fact.key} = ${fact.value}`).join('\n')}`
    : '';
  const heading = '## Preserved Context';
  const budget = Math.max(0, maxChars - pinned.length - (pinned ? 1 : 0) - heading.length - 1);
  const recentStart = Math.max(0, activeNotes.length - 8);
  const recent = activeNotes.slice(recentStart).reverse();
  const older = activeNotes.slice(0, recentStart).sort((a, b) => {
    const score = (note: TurnNote) => (SIGNAL.test(note.text) ? 2 : 0) + (/[`]/.test(note.text) ? 1 : 0);
    return score(b) - score(a) || b.seq - a.seq;
  });
  const selected: TurnNote[] = [];
  let used = 0;
  for (const note of [...recent, ...older]) {
    const cost = note.text.length + (selected.length ? 1 : 0);
    if (used + cost > budget) continue;
    selected.push(note);
    used += cost;
  }
  selected.sort((a, b) => a.seq - b.seq || a.turn - b.turn);
  const context = `${heading}${selected.length ? `\n${selected.map((note) => note.text).join('\n')}` : ''}`;
  return pinned ? `${pinned}\n${context}` : context;
}

function merge(nodes: readonly SurfaceNode[], memory: SessionMemoryState | undefined): Ledger {
  const prior = readLedger(memory);
  const ledger: Ledger = {
    version: 1,
    pinned: { ...prior.pinned },
    superseded: [...prior.superseded],
    turnNotes: [...prior.turnNotes],
    reviewedThroughSeq: prior.reviewedThroughSeq,
  };
  for (const node of [...nodes]
    .filter((item) => item.kind !== 'system' && !(item.sourceKind && INJECTED_SOURCE_KINDS.has(item.sourceKind)))
    .sort((a, b) => a.seq - b.seq)) {
    for (const dep of deprecatedValues(node.text, node.seq)) {
      if (!ledger.superseded.some((item) => item.value === dep.value && item.seq === dep.seq)) ledger.superseded.push(dep);
    }
    const fact = correctionFact(node.text);
    if (fact) ledger.pinned[fact.key] = fact;
    for (const text of noteLines(node)) {
      const note = { turn: node.turn, seq: node.seq, role: node.kind === 'compaction-checkpoint' ? 'compaction-checkpoint' : node.role, text };
      if (!ledger.turnNotes.some((item) => item.seq === note.seq && item.role === note.role && item.text === note.text)) {
        ledger.turnNotes.push(note);
      }
    }
  }
  return ledger;
}

function state(ledger: Ledger, options?: MemoryOptions): SessionMemoryState {
  return { version: 1, promptSection: render(ledger, options), data: { memoryLedger: ledger } };
}

export function extractAndMergeMemory(
  nodes: readonly SurfaceNode[],
  priorMemory?: SessionMemoryState,
  options?: MemoryOptions,
): SessionMemoryState {
  return state(merge(nodes, priorMemory), options);
}

export function renderCheckpointSummary(
  spanNodes: readonly SurfaceNode[],
  memory?: SessionMemoryState,
  options?: MemoryOptions,
): string {
  return render(merge(spanNodes, memory), { maxChars: 3200, ...options });
}

export function pinMemoryFact(
  memory: SessionMemoryState | undefined,
  key: string,
  value: string,
  factCategory: MemoryCategory = 'decisions',
): SessionMemoryState {
  const ledger = readLedger(memory);
  const pinned = {
    ...ledger.pinned,
    [key]: { category: factCategory, key, value },
  };
  return state({ ...ledger, pinned });
}
