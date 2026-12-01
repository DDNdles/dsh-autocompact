import {
  estimateTextTokens,
  type AlgorithmConfig,
  type SurfaceNode,
  type ToolPruneAction,
} from './contracts.js';

export interface ToolPruneOptions {
  currentTurn: number;
  compactionEpoch?: boolean;
}

const SIGNAL_WORDS =
  /\b(error|fatal|exception|bug|leak|warn(?:ing)?|fail(?:ed|ure)?|pass(?:ed)?|summary|verdict|result|exit|fix(?:ed)?|todo|override)\b/i;
const DETAIL_SIGNAL =
  /(?:[A-Za-z]:\\|\/[\w.-]+\/|[\w./-]+\.(?:ts|tsx|js|jsx|py|rs|go|json|ya?ml|css|html|md)(?::\d+(?::\d+)?)?|\b[A-Z][A-Z0-9_]{2,}\b|\b(?:E[A-Z0-9_-]{2,}|HTTP[_ -]?\d{3}|[A-Z]{2,}-\d+)\b|--[\w-]+|#[\da-f]{3,8}\b|\b(?:[A-Za-z_$][\w$]*\.[A-Za-z_$][\w$]*|[a-z]+[A-Z][A-Za-z0-9]*)\b|\b(?:port|limit|count|retries|timeout|size|tokens?|threshold|version|status|code|exit)\b.{0,20}\b\d+(?:\.\d+)?|\b\d+(?:\.\d+)?(?:ms|s|px|rem|em|%|vh|vw)\b|\b(?:color|display|position|width|height|margin|padding|font-size|z-index)\s*:\s*[^;\s]+)/i;
const INFO_LINE = /^\s*(?:\[[^\]]+\]\s*)?(?:trace|debug|info)\b/i;
const BOILERPLATE =
  /^\s*(?:loading(?:\.\.\.)?|starting(?:\.\.\.)?|request completed|heartbeat|health check ok|retrying(?:\.\.\.)?|no changes detected)\s*$/i;

function lineSignalScore(line: string): number {
  return (SIGNAL_WORDS.test(line) ? 4 : 0) + (DETAIL_SIGNAL.test(line) ? 3 : 0);
}

export function pruneToolText(text: string, toolName: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars < 32) return text.slice(0, Math.max(0, maxChars));

  const lines = text.split(/\r?\n/).map((line) => line.trimEnd());
  const seen = new Set<string>();
  const unique = lines.map((line, index) => {
    const key = line.trim();
    const duplicate = key.length > 0 && seen.has(key);
    if (key) seen.add(key);
    return { line, index, duplicate };
  });
  const nonEmpty = unique.filter(({ line }) => line.trim().length > 0);
  const headIndex = nonEmpty[0]?.index;
  const tailIndex = nonEmpty.at(-1)?.index;
  const ranked = unique
    .filter(({ line, duplicate }) => line.trim().length > 0 && !duplicate)
    .map(({ line, index }) => {
      const signal = lineSignalScore(line);
      const edge = index === headIndex || index === tailIndex ? 100 : 0;
      const noisy =
        index !== headIndex &&
        index !== tailIndex &&
        (INFO_LINE.test(line) || BOILERPLATE.test(line)) &&
        signal === 0;
      return { line, index, score: noisy ? -1 : signal + edge };
    })
    .filter(({ score }) => score >= 0)
    .sort((a, b) => b.score - a.score || a.index - b.index);

  const header = toolName.trim() ? `[${toolName.trim().slice(0, 48)}]\n` : '';
  const selected: { line: string; index: number; score: number }[] = [];
  const selectedIndexes = new Set<number>();
  const reserve = header.length + 30;
  let used = reserve;
  for (const candidate of ranked) {
    const cost = candidate.line.length + (selected.length ? 1 : 0);
    if (used + cost > maxChars) continue;
    selected.push(candidate);
    selectedIndexes.add(candidate.index);
    used += cost;
  }

  selected.sort((a, b) => a.index - b.index);
  let omitted = lines.length - selectedIndexes.size;
  let result = `${header}${selected.map(({ line }) => line).join('\n')}\n[pruned ${omitted} noisy lines]`;
  while (result.length > maxChars && selected.length > 0) {
    const removed = selected.pop()!;
    selectedIndexes.delete(removed.index);
    omitted += 1;
    result = `${header}${selected.map(({ line }) => line).join('\n')}\n[pruned ${omitted} noisy lines]`;
  }
  return result.length <= maxChars ? result : result.slice(0, maxChars);
}

export function selectToolPrunes(
  nodes: readonly SurfaceNode[],
  config: AlgorithmConfig,
  options: ToolPruneOptions,
): ToolPruneAction[] {
  if (!config.enableToolPruning) return [];

  const modeSettings = {
    conservative: { minTokens: 700, keepRatio: 0.62, maxCap: 2600 },
    balanced: { minTokens: 320, keepRatio: 0.42, maxCap: 1400 },
    aggressive: { minTokens: 120, keepRatio: 0.28, maxCap: 800 },
  } as const;
  const settings = modeSettings[config.mode];
  const actions: ToolPruneAction[] = [];

  for (const node of nodes) {
    if (
      node.kind !== 'tool-result' ||
      node.role !== 'tool' ||
      node.alreadyPruned ||
      node.tokens < settings.minTokens
    ) {
      continue;
    }

    const arrivedRecently = node.turn >= options.currentTurn - 1;
    if (!arrivedRecently && !options.compactionEpoch) continue;

    const maxChars = Math.max(
      120,
      Math.min(Math.floor(node.text.length * settings.keepRatio), settings.maxCap),
    );
    const replacementText = pruneToolText(node.text, node.toolName ?? 'tool', maxChars);
    const replacementTokens = estimateTextTokens(replacementText);
    if (
      replacementTokens >= node.tokens ||
      replacementTokens >= estimateTextTokens(node.text)
    ) {
      continue;
    }

    actions.push({
      seq: node.seq,
      replacementText,
      reason: arrivedRecently
        ? 'Pruned noisy tool output before downstream turns build on it'
        : 'Pruned older tool output during a compaction epoch',
    });
  }

  return actions;
}
