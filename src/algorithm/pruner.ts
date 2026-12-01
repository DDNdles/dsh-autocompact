import {
  estimateTextTokens,
  type AlgorithmConfig,
  type SurfaceNode,
  type ToolPruneAction,
} from './contracts.js';

export interface ToolPruneOptions {
  currentTurn: number;
}

type ToolKind = 'read' | 'skill' | 'glob' | 'grep' | 'web' | 'shell' | 'general';

const ANSI = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;
const BASE64_BLOCK = /(?<![A-Za-z0-9+/])[A-Za-z0-9+/]{200,}={0,2}(?![A-Za-z0-9+/])/g;
const SIGNAL_WORDS =
  /\b(error|fatal|exception|bug|leak|warn(?:ing)?|fail(?:ed|ure)?|pass(?:ed)?|summary|verdict|result|exit|fix(?:ed)?|todo|override)\b|错误|异常|失败|通过|修复|根因|结果/i;
const DETAIL_SIGNAL =
  /(?:[A-Za-z]:\\|\/[\w.-]+\/|[\w./-]+\.(?:ts|tsx|js|jsx|py|rs|go|json|ya?ml|css|html|md)(?::\d+(?::\d+)?)?|\b[A-Z][A-Z0-9_]{2,}\b|\b(?:E[A-Z0-9_-]{2,}|HTTP[_ -]?\d{3}|[A-Z]{2,}-\d+)\b|--[\w-]+|#[\da-f]{3,8}\b|\b(?:[A-Za-z_$][\w$]*\.[A-Za-z_$][\w$]*|[a-z]+[A-Z][A-Za-z0-9]*)\b|\b(?:port|limit|count|retries|timeout|size|tokens?|threshold|version|status|code|exit)\b.{0,20}\b\d+(?:\.\d+)?|\b\d+(?:\.\d+)?(?:ms|s|px|rem|em|%|vh|vw)\b|\b(?:color|display|position|width|height|margin|padding|font-size|z-index)\s*:\s*[^;\s]+)/i;
const INFO_LINE = /^\s*(?:\[[^\]]+\]\s*)?(?:trace|debug|info)\b/i;
const PROGRESS_LINE =
  /^\s*(?:(?:\d{1,3}%\s*)?(?:download(?:ing)?|upload(?:ing)?|install(?:ing)?|building|processing)\.{0,3}|[\|/\\-]\s*(?:\d{1,3}%|[\|/\\-])|(?:\d{1,3}%\s*)+\|?[#=.>-]*\s*)$/i;
const BOILERPLATE =
  /^\s*(?:loading(?:\.\.\.)?|starting(?:\.\.\.)?|request completed|heartbeat|health check ok|retrying(?:\.\.\.)?|no changes detected)\s*$/i;
const LOCKFILE =
  /(?:package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|cargo\.lock|composer\.lock|gemfile\.lock|poetry\.lock|uv\.lock)(?:["'\s}]|$)/i;

function classifyTool(node: SurfaceNode): ToolKind {
  const name = (node.toolName ?? '').toLowerCase();
  const args = (node.toolArgs ?? '').toLowerCase();
  const nameParts = new Set(name.match(/[a-z0-9]+/g) ?? []);

  if (nameParts.has('skill')) return 'skill';
  if (nameParts.has('glob') || nameParts.has('filelist') || nameParts.has('listfiles')) return 'glob';
  if (
    nameParts.has('web') ||
    nameParts.has('browser') ||
    (nameParts.has('fetch') && nameParts.has('url'))
  ) {
    return 'web';
  }
  if (
    nameParts.has('rg') ||
    nameParts.has('ripgrep') ||
    nameParts.has('grep') ||
    nameParts.has('search') ||
    /^\s*(?:rg|grep)\s/.test(args)
  ) {
    return 'grep';
  }
  if (
    nameParts.has('read') ||
    nameParts.has('readfile') ||
    nameParts.has('cat') ||
    (nameParts.has('open') && nameParts.has('file'))
  ) {
    return 'read';
  }
  if (
    nameParts.has('pwsh') ||
    nameParts.has('powershell') ||
    nameParts.has('bash') ||
    nameParts.has('shell') ||
    nameParts.has('terminal') ||
    (nameParts.has('run') && nameParts.has('command')) ||
    nameParts.has('exec') ||
    nameParts.has('command')
  ) {
    return 'shell';
  }

  if (/<(?:!doctype\s+html|html\b|head\b|body\b)/i.test(node.text)) return 'web';
  return 'general';
}

function toolHeader(toolName: string): string {
  const name = toolName.trim();
  return `[${name || 'unknown-tool'}]\n`;
}

function sliceHeadTail(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const marker = `\n...[${text.length - maxChars} characters elided]...\n`;
  const budget = Math.max(0, maxChars - marker.length);
  const headLength = Math.ceil(budget * 0.58);
  const tailLength = budget - headLength;
  return `${text.slice(0, headLength)}${marker}${text.slice(-tailLength)}`;
}

function elideBase64(text: string): string {
  return text.replace(BASE64_BLOCK, (block) => `[base64 elided: ${block.length} chars]`);
}

function cleanWebText(text: string): string {
  const withoutAnsi = text.replace(ANSI, '');
  const withoutEmbeddedNoise = withoutAnsi
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|svg|noscript)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<\s*(nav|footer|header)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;|&#160;/gi, ' ');
  const compactWhitespace = withoutEmbeddedNoise
    .replace(/[ \t]+/g, ' ')
    .replace(/\s*\n\s*/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return elideBase64(compactWhitespace);
}

function groupGrepMatches(text: string): string {
  const groups = new Map<string, string[]>();
  const otherLines: string[] = [];

  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^(.*):(\d+)(?::(\d+))?:\s?(.*)$/);
    if (!match || !match[1]) {
      otherLines.push(line);
      continue;
    }

    const [, filePath, lineNumber, column, content] = match;
    const values = groups.get(filePath) ?? [];
    values.push(`  ${lineNumber}${column ? `:${column}` : ''}: ${content}`);
    groups.set(filePath, values);
  }

  const grouped = [...groups].map(([filePath, matches]) => `${filePath}\n${matches.join('\n')}`);
  return [...grouped, ...otherLines].join('\n');
}

function groupGlobPaths(text: string): string {
  const directories = new Map<string, string[]>();
  const otherLines: string[] = [];

  for (const line of text.split(/\r?\n/)) {
    const path = line.trim();
    if (!path) continue;
    const separator = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
    if (separator < 0) {
      otherLines.push(path);
      continue;
    }
    const directory = path.slice(0, separator + 1);
    const basename = path.slice(separator + 1);
    const names = directories.get(directory) ?? [];
    names.push(basename);
    directories.set(directory, names);
  }

  const grouped = [...directories].map(([directory, names]) => `${directory}{${names.join(', ')}}`);
  return [...grouped, ...otherLines].join('\n');
}

function foldRepeatedLines(text: string): string {
  const output: string[] = [];
  const lines = text.split(/\r?\n/);

  for (let index = 0; index < lines.length;) {
    const line = lines[index];
    let end = index + 1;
    while (end < lines.length && lines[end] === line) end += 1;
    const count = end - index;
    output.push(count > 1 ? `${line} (×${count})` : line);
    index = end;
  }

  return output.join('\n');
}

function lineSignalScore(line: string): number {
  return (SIGNAL_WORDS.test(line) ? 4 : 0) + (DETAIL_SIGNAL.test(line) ? 3 : 0);
}

function capShellOutput(text: string, toolName: string, maxChars: number): string {
  const header = toolHeader(toolName);
  const bodyBudget = Math.max(32, maxChars - header.length);
  const lines = text.split(/\r?\n/);
  const nonEmpty = lines.filter((line) => line.trim().length > 0);

  if (nonEmpty.length <= 2) return header + sliceHeadTail(text, bodyBudget);

  const headCount = Math.max(1, Math.floor(lines.length * 0.18));
  const tailCount = Math.max(1, Math.floor(lines.length * 0.18));
  const selected = new Map<number, string>();
  for (let index = 0; index < headCount; index += 1) selected.set(index, lines[index]);
  for (let index = Math.max(headCount, lines.length - tailCount); index < lines.length; index += 1) {
    selected.set(index, lines[index]);
  }

  const signalLines = lines
    .map((line, index) => ({ line, index, score: lineSignalScore(line) }))
    .filter(({ line, score }) => score > 0 && !INFO_LINE.test(line) && !BOILERPLATE.test(line))
    .sort((a, b) => b.score - a.score || a.index - b.index);
  let used = [...selected.values()].reduce((sum, line) => sum + line.length + 1, 0);

  for (const item of signalLines) {
    if (selected.has(item.index)) continue;
    const cost = item.line.length + 1;
    if (used + cost + 40 > bodyBudget) continue;
    selected.set(item.index, item.line);
    used += cost;
  }

  const kept = [...selected]
    .sort((a, b) => a[0] - b[0])
    .map(([, line]) => line);
  let body = `${kept.join('\n')}\n[omitted ${lines.length - selected.size} low-signal lines]`;
  while (header.length + body.length > maxChars && kept.length > 2) {
    kept.splice(Math.floor(kept.length / 2), 1);
    body = `${kept.join('\n')}\n[omitted ${lines.length - kept.length} low-signal lines]`;
  }
  if (header.length + body.length > maxChars) body = sliceHeadTail(body, bodyBudget);
  return header + body;
}

export function pruneToolText(
  text: string,
  toolName: string,
  maxChars: number,
  toolArgs = '',
): string {
  const kind = classifyTool({
    seq: 0,
    role: 'tool',
    kind: 'tool-result',
    turn: 0,
    tokens: estimateTextTokens(text),
    text,
    toolName,
    toolArgs,
    safeCutBefore: true,
    safeCutAfter: true,
  });

  if (kind === 'skill') return text;
  if (kind === 'read') {
    const isLockfile = LOCKFILE.test(`${toolArgs}\n${text.slice(0, 1024)}`);
    const isHugeSingleLine = text.length > 24_000 && !text.includes('\n') && !text.includes('\r');
    if (!isLockfile && !isHugeSingleLine) return text;
    return toolHeader(toolName) + sliceHeadTail(text, Math.max(256, maxChars - toolHeader(toolName).length));
  }
  if (kind === 'glob') {
    if (text.length <= 16_000) return text;
    return toolHeader(toolName) + groupGlobPaths(text);
  }
  if (kind === 'grep') return toolHeader(toolName) + groupGrepMatches(text);
  if (kind === 'web') {
    const cleaned = cleanWebText(text);
    return toolHeader(toolName) + sliceHeadTail(cleaned, Math.max(256, maxChars - toolHeader(toolName).length));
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
  if (cleaned.length <= maxChars) return toolHeader(toolName) + cleaned;
  return capShellOutput(cleaned, toolName, maxChars);
}

function shouldConsider(node: SurfaceNode, mode: AlgorithmConfig['mode']): boolean {
  const kind = classifyTool(node);
  const settings = {
    conservative: { minTokens: 2200, shellChars: 7200, generalChars: 5200 },
    balanced: { minTokens: 1400, shellChars: 5000, generalChars: 3600 },
    aggressive: { minTokens: 900, shellChars: 3800, generalChars: 2800 },
  } as const;
  const limits = settings[mode];
  const textLength = node.text.length;

  if (kind === 'skill') return false;
  if (kind === 'read') {
    const isLockfile = LOCKFILE.test(`${node.toolArgs ?? ''}\n${node.text.slice(0, 1024)}`);
    const isHugeSingleLine = textLength > 24_000 && !node.text.includes('\n') && !node.text.includes('\r');
    return (isLockfile && node.tokens >= limits.minTokens) || isHugeSingleLine;
  }
  if (kind === 'glob') return textLength > 16_000;
  if (kind === 'grep' || kind === 'web') return node.tokens >= limits.minTokens;
  if (kind === 'shell') return textLength > limits.shellChars;
  return textLength > limits.generalChars && node.tokens >= limits.minTokens;
}

function latestToolResultSeqs(
  nodes: readonly SurfaceNode[],
  currentTurn: number,
): ReadonlySet<number> {
  let firstResult = nodes.length;
  while (firstResult > 0) {
    const node = nodes[firstResult - 1];
    if (node.role !== 'tool' || node.kind !== 'tool-result' || node.turn !== currentTurn) break;
    firstResult -= 1;
  }
  if (firstResult === nodes.length || firstResult === 0) return new Set();

  const callNode = nodes[firstResult - 1];
  if (
    callNode.role !== 'assistant' ||
    callNode.kind !== 'assistant' ||
    callNode.turn !== currentTurn ||
    !callNode.toolCalls?.length
  ) {
    return new Set();
  }

  const callIds = new Set(callNode.toolCalls.map((call) => call.callId));
  return new Set(
    nodes
      .slice(firstResult)
      .filter((node) =>
        node.role === 'tool' &&
        node.kind === 'tool-result' &&
        node.turn === currentTurn &&
        node.toolCallId &&
        callIds.has(node.toolCallId),
      )
      .map((node) => node.seq),
  );
}

export function selectToolPrunes(
  nodes: readonly SurfaceNode[],
  config: AlgorithmConfig,
  options: ToolPruneOptions,
): ToolPruneAction[] {
  if (!config.enableToolPruning) return [];

  const settings = {
    conservative: { cap: 7200 },
    balanced: { cap: 5000 },
    aggressive: { cap: 3800 },
  } as const;
  const actions: ToolPruneAction[] = [];
  const latestResults = latestToolResultSeqs(nodes, options.currentTurn);

  for (const node of nodes) {
    if (
      node.kind !== 'tool-result' ||
      node.role !== 'tool' ||
      node.alreadyPruned ||
      !latestResults.has(node.seq) ||
      !shouldConsider(node, config.mode)
    ) {
      continue;
    }

    const toolName = node.toolName ?? '';
    const maxChars = settings[config.mode].cap;
    const replacementText = pruneToolText(node.text, toolName, maxChars, node.toolArgs ?? '');
    const replacementTokens = estimateTextTokens(replacementText);
    const originalEstimate = estimateTextTokens(node.text);
    if (replacementTokens >= node.tokens || replacementTokens >= originalEstimate) continue;

    actions.push({
      seq: node.seq,
      replacementText,
      reason: `Cache-stable ${classifyTool(node)} output normalization before its first model read`,
    });
  }

  return actions;
}
