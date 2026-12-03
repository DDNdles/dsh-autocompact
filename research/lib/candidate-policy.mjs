export const CANDIDATE_DRIFT_LIMIT = 512_000;
export const CANDIDATE_CACHE_IDLE_MS = 5 * 60 * 1000;
export const CANDIDATE_COMFORT_TOKENS = 120_000;

const DRIFT_RESERVE = 32_000;
const RECALL_RESERVE = 8_000;
const CACHE_COLD_TAIL = 32_000;
const PRESSURE_TAIL = 96_000;

export function canTrimIdleTask(nominalTokens, stepsSinceExpiry) {
  return nominalTokens >= 50_000 && stepsSinceExpiry >= 50;
}

export function estimateCandidateText(text) {
  // The character estimate alone substantially underprices CJK and dense code.
  return Math.ceil(Math.max(text.length / 3.6, Buffer.byteLength(text, 'utf8') / 2.8));
}

export function candidatePagingReason(promptTokens, cacheCold, driftLimit = CANDIDATE_DRIFT_LIMIT) {
  const reserve = Math.min(DRIFT_RESERVE, driftLimit * 0.1);
  if (promptTokens >= driftLimit - reserve) return 'pressure';
  if (cacheCold && promptTokens >= CANDIDATE_COMFORT_TOKENS) return 'cache-idle';
  return null;
}

export function candidateRecallBudget(promptTokens, desired, driftLimit = CANDIDATE_DRIFT_LIMIT) {
  return Math.max(0, Math.min(desired, Math.floor(driftLimit - RECALL_RESERVE - promptTokens)));
}

export function selectCandidatePage(nodes, reason, driftLimit = CANDIDATE_DRIFT_LIMIT) {
  const standardTail = Math.min(reason === 'pressure' ? PRESSURE_TAIL : CACHE_COLD_TAIL, driftLimit * 0.3);
  const hotTarget = reason === 'idle-task'
    ? Math.max(standardTail, Math.ceil(nodes.reduce((sum, node) => sum + node.tokens, 0) * 0.55))
    : standardTail;
  let hotTokens = 0;
  let boundary = nodes.length;
  while (boundary > 0 && (hotTokens < hotTarget || boundary === nodes.length)) {
    boundary -= 1;
    hotTokens += nodes[boundary].tokens;
  }

  let start = -1;
  let tokens = 0;
  let best = null;
  for (let index = 0; index < boundary; index += 1) {
    const node = nodes[index];
    if (node.protected) {
      start = -1;
      tokens = 0;
      continue;
    }
    if (start < 0) {
      if (!node.safeBefore) continue;
      start = index;
    }
    tokens += node.tokens;
    if (node.safeAfter && tokens >= Math.min(12_000, driftLimit * 0.1) && (!best || tokens > best.tokens)) {
      best = { start, end: index + 1, tokens };
    }
  }
  return best;
}
