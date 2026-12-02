export interface RtkSurfaceNode {
  seq: number;
  role: 'system' | 'user' | 'assistant' | 'tool';
  kind: 'system' | 'user' | 'assistant' | 'tool-result' | 'compaction-checkpoint';
  turn: number;
  tokens: number;
  text: string;
  toolName?: string;
  toolArgs?: string;
  toolCallId?: string;
  toolCalls?: readonly { callId: string; name: string; arguments: string }[];
  alreadyPruned?: boolean;
}

export interface RtkPruneAction {
  seq: number;
  replacementText: string;
  reason: string;
}

type ToolKind = 'read' | 'skill' | 'glob' | 'grep' | 'web' | 'shell' | 'general';

const ANSI = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;
const BASE64_BLOCK = /(?<![A-Za-z0-9+/])[A-Za-z0-9+/]{200,}={0,2}(?![A-Za-z0-9+/])/g;
const SIGNAL_WORDS =
  /\b(error|fatal|exception|bug|leak|warn(?:ing)?|fail(?:ed|ure)?|pass(?:ed)?|summary|verdict|result|exit|fix(?:ed)?|todo|override)\b|错误|异常|失败|通过|修复|根因|结果/i;
const DETAIL_SIGNAL =
  /(?:[A-Za-z]:\\|\/[\w.-]+\/|[\w./-]+\.(?:ts|tsx|js|jsx|py|rs|go|json|ya?ml|css|html|md)(?::\d+(?::\d+)?)?|\b[A-Z][A-Z0-9_]{2,}\b|\b(?:E[A-Z0-9_-]{2,}|HTTP[_ -]?\d{3}|[A-Z]{2,}-\d+)\b|--[\w-]+|#[\da-f]{3,8}\b|\b(?:port|limit|count|retries|timeout|size|tokens?|threshold|version|status|code|exit)\b.{0,20}\b\d+(?:\.\d+)?|\b\d+(?:\.\d+)?(?:ms|s|px|rem|em|%|vh|vw)\b)/i;
const INFO_LINE = /^\s*(?:\[[^\]]+\]\s*)?(?:trace|debug|info)\b/i;
const PROGRESS_LINE =
  /^\s*(?:(?:\d{1,3}%\s*)?(?:download(?:ing)?|upload(?:ing)?|install(?:ing)?|building|processing)\.{0,3}|[\|/\\-]\s*(?:\d{1,3}%|[\|/\\-])|(?:\d{1,3}%\s*)+\|?[#=.>-]*\s*)$/i;
const BOILERPLATE =
  /^\s*(?:loading(?:\.\.\.)?|starting(?:\.\.\.)?|request completed|heartbeat|health check ok|retrying(?:\.\.\.)?|no changes detected)\s*$/i;
const LOCKFILE =
  /(?:package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|cargo\.lock|composer\.lock|gemfile\.lock|poetry\.lock|uv\.lock)(?:["'\s}]|$)/i;

const MIN_TOKENS = 1400;
const SHELL_MAX_CHARS = 5000;
const GENERAL_MAX_CHARS = 3600;
const OUTPUT_CAP_CHARS = 5000;

export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3000 && code <= 0x30ff) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk += 1;
    }
  }
  const rest = text.length - cjk;
  return Math.max(1, Math.ceil(cjk * 0.72 + rest / 3.8));
}

function classifyTool(toolName: string, toolArgs: string, text: string): ToolKind {
  const name = toolName.toLowerCase();
  const args = toolArgs.toLowerCase();
  const parts = new Set(name.match(/[a-z0-9]+/g) ?? []);

  if (parts.has('skill')) return 'skill';
  if (parts.has('glob') || parts.has('filelist') || parts.has('listfiles')) return 'glob';
  if (parts.has('web') || parts.has('browser') || (parts.has('fetch') && parts.has('url'))) return 'web';
  if (parts.has('rg') || parts.has('ripgrep') || parts.has('grep') || parts.has('search') || /^\s*(?:rg|grep)\s/.test(args)) {
    return 'grep';
  }
  if (parts.has('read') || parts.has('readfile') || parts.has('cat') || (parts.has('open') && parts.has('file'))) {
    return 'read';
  }
  if (
    parts.has('pwsh') ||
    parts.has('powershell') ||
    parts.has('bash') ||
    parts.has('shell') ||
    parts.has('terminal') ||
    (parts.has('run') && parts.has('command')) ||
    parts.has('exec') ||
    parts.has('command')
  ) {
    return 'shell';
  }
  if (/<(?:!doctype\s+html|html\b|head\b|body\b)/i.test(text)) return 'web';
  return 'general';
}

function toolHeader(toolName: string): string {
  return `[${toolName.trim() || 'tool'}]\n`;
}

function sliceHeadTail(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const marker = `\n...[${text.length - maxChars} characters elided]...\n`;
  const budget = Math.max(0, maxChars - marker.length);
  const head = Math.ceil(budget * 0.58);
  const tail = budget - head;
  return `${text.slice(0, head)}${marker}${text.slice(-tail)}`;
}

function elideBase64(text: string): string {
  return text.replace(BASE64_BLOCK, (block) => `[base64 elided: ${block.length} chars]`);
}

function cleanWebText(text: string): string {
  const cleaned = text
    .replace(ANSI, '')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|svg|noscript)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<\s*(nav|footer|header)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\s*\n\s*/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return elideBase64(cleaned);
}

function groupGrepMatches(text: string): string {
  const groups = new Map<string, string[]>();
  const other: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^(.*):(\d+)(?::(\d+))?:\s?(.*)$/);
    if (!m || !m[1]) {
      other.push(line);
      continue;
    }
    const [, filePath, lineNo, col, body] = m;
    const list = groups.get(filePath) ?? [];
    list.push(`  ${lineNo}${col ? `:${col}` : ''}: ${body}`);
    groups.set(filePath, list);
  }
  return [...[...groups].map(([file, items]) => `${file}\n${items.join('\n')}`), ...other].join('\n');
}

function groupGlobPaths(text: string): string {
  const dirs = new Map<string, string[]>();
  const other: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const p = raw.trim();
    if (!p) continue;
    const sep = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'));
    if (sep < 0) {
      other.push(p);
      continue;
    }
    const dir = p.slice(0, sep + 1);
    const name = p.slice(sep + 1);
    const list = dirs.get(dir) ?? [];
    list.push(name);
    dirs.set(dir, list);
  }
  return [...[...dirs].map(([dir, names]) => `${dir}{${names.join(', ')}}`), ...other].join('\n');
}

function foldRepeatedLines(text: string): string {
  const out: string[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length;) {
    const line = lines[i];
    let end = i + 1;
    while (end < lines.length && lines[end] === line) end += 1;
    out.push(end - i > 1 ? `${line} (×${end - i})` : line);
    i = end;
  }
  return out.join('\n');
}

function capShellOutput(text: string, toolName: string, maxChars: number): string {
  const header = toolHeader(toolName);
  const bodyBudget = Math.max(32, maxChars - header.length);
  const lines = text.split(/\r?\n/);
  if (lines.filter((l) => l.trim().length > 0).length <= 2) {
    return header + sliceHeadTail(text, bodyBudget);
  }

  const headCount = Math.max(1, Math.floor(lines.length * 0.18));
  const tailCount = Math.max(1, Math.floor(lines.length * 0.18));
  const selected = new Map<number, string>();
  for (let i = 0; i < headCount; i += 1) selected.set(i, lines[i]);
  for (let i = Math.max(headCount, lines.length - tailCount); i < lines.length; i += 1) {
    selected.set(i, lines[i]);
  }

  const signals = lines
    .map((line, index) => ({
      line,
      index,
      score: (SIGNAL_WORDS.test(line) ? 4 : 0) + (DETAIL_SIGNAL.test(line) ? 3 : 0),
    }))
    .filter(({ line, score }) => score > 0 && !INFO_LINE.test(line) && !BOILERPLATE.test(line))
    .sort((a, b) => b.score - a.score || a.index - b.index);

  let used = [...selected.values()].reduce((sum, l) => sum + l.length + 1, 0);
  for (const item of signals) {
    if (selected.has(item.index)) continue;
    const cost = item.line.length + 1;
    if (used + cost + 40 > bodyBudget) continue;
    selected.set(item.index, item.line);
    used += cost;
  }

  const kept = [...selected].sort((a, b) => a[0] - b[0]).map(([, line]) => line);
  let body = `${kept.join('\n')}\n[omitted ${lines.length - selected.size} low-signal lines]`;
  while (header.length + body.length > maxChars && kept.length > 2) {
    kept.splice(Math.floor(kept.length / 2), 1);
    body = `${kept.join('\n')}\n[omitted ${lines.length - kept.length} low-signal lines]`;
  }
  if (header.length + body.length > maxChars) body = sliceHeadTail(body, bodyBudget);
  return header + body;
}

function pruneToolText(text: string, toolName: string, toolArgs: string): string {
  const kind = classifyTool(toolName, toolArgs, text);
  if (kind === 'skill') return text;
  if (kind === 'read') {
    const isLockfile = LOCKFILE.test(`${toolArgs}\n${text.slice(0, 1024)}`);
    const isHugeSingleLine = text.length > 24_000 && !text.includes('\n') && !text.includes('\r');
    if (!isLockfile && !isHugeSingleLine) return text;
    return toolHeader(toolName) + sliceHeadTail(text, Math.max(256, OUTPUT_CAP_CHARS - toolHeader(toolName).length));
  }
  if (kind === 'glob') {
    if (text.length <= 16_000) return text;
    return toolHeader(toolName) + groupGlobPaths(text);
  }
  if (kind === 'grep') return toolHeader(toolName) + groupGrepMatches(text);
  if (kind === 'web') {
    const cleaned = cleanWebText(text);
    return toolHeader(toolName) + sliceHeadTail(cleaned, Math.max(256, OUTPUT_CAP_CHARS - toolHeader(toolName).length));
  }

  const cleaned = foldRepeatedLines(
    elideBase64(
      text
        .replace(ANSI, '')
        .split(/\r?\n/)
        .filter((line) => !PROGRESS_LINE.test(line) && !/^\s*[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\s*/u.test(line))
        .join('\n'),
    ),
  );
  if (cleaned.length <= OUTPUT_CAP_CHARS) return toolHeader(toolName) + cleaned;
  return capShellOutput(cleaned, toolName, OUTPUT_CAP_CHARS);
}

function shouldConsider(node: RtkSurfaceNode): boolean {
  const kind = classifyTool(node.toolName ?? '', node.toolArgs ?? '', node.text);
  const len = node.text.length;
  if (kind === 'skill') return false;
  if (kind === 'read') {
    const isLockfile = LOCKFILE.test(`${node.toolArgs ?? ''}\n${node.text.slice(0, 1024)}`);
    const isHugeSingleLine = len > 24_000 && !node.text.includes('\n') && !node.text.includes('\r');
    return (isLockfile && node.tokens >= MIN_TOKENS) || isHugeSingleLine;
  }
  if (kind === 'glob') return len > 16_000;
  if (kind === 'grep' || kind === 'web') return node.tokens >= MIN_TOKENS;
  if (kind === 'shell') return len > SHELL_MAX_CHARS;
  return len > GENERAL_MAX_CHARS && node.tokens >= MIN_TOKENS;
}

function latestToolResultSeqs(nodes: readonly RtkSurfaceNode[], currentTurn: number): ReadonlySet<number> {
  let first = nodes.length;
  while (first > 0) {
    const n = nodes[first - 1];
    if (n.role !== 'tool' || n.kind !== 'tool-result' || n.turn !== currentTurn) break;
    first -= 1;
  }
  if (first === nodes.length || first === 0) return new Set();

  const callNode = nodes[first - 1];
  if (callNode.role !== 'assistant' || callNode.turn !== currentTurn || !callNode.toolCalls?.length) {
    return new Set();
  }
  const callIds = new Set(callNode.toolCalls.map((c) => c.callId));
  return new Set(
    nodes
      .slice(first)
      .filter((n) => n.role === 'tool' && n.kind === 'tool-result' && n.turn === currentTurn && n.toolCallId && callIds.has(n.toolCallId))
      .map((n) => n.seq),
  );
}

/**
 * Single-pass, cache-stable RTK tool output pruner:
 * only prunes the latest unread batch of tool results before the model reads them.
 */
export function selectRtkPrunes(nodes: readonly RtkSurfaceNode[], currentTurn: number): RtkPruneAction[] {
  const latest = latestToolResultSeqs(nodes, currentTurn);
  const actions: RtkPruneAction[] = [];

  for (const node of nodes) {
    if (node.kind !== 'tool-result' || node.alreadyPruned || !latest.has(node.seq) || !shouldConsider(node)) {
      continue;
    }
    const replacementText = pruneToolText(node.text, node.toolName ?? '', node.toolArgs ?? '');
    const nextTokens = estimateTokens(replacementText);
    const origEstimate = estimateTokens(node.text);
    if (nextTokens >= node.tokens || nextTokens >= origEstimate) continue;

    actions.push({
      seq: node.seq,
      replacementText,
      reason: `RTK ${classifyTool(node.toolName ?? '', node.toolArgs ?? '', node.text)} output prune`,
    });
  }

  return actions;
}
