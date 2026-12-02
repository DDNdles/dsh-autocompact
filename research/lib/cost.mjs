/**
 * Cost & ergonomic scoring model calibrated to real 1M-window LLMs
 * (USTC/deepseek-flash real pricing from /v1/models + standard 10:1 KV model).
 *
 * Key domain truths encoded here:
 *  - Physical context window = 1,000,000 tokens
 *  - Attention-drift cliff starts around 512,000 tokens
 *  - Real USTC/deepseek-flash pricing:
 *      uncached input = $0.15 / 1M (1.00x)
 *      cached input   = $0.003 / 1M (0.02x, 50x cheaper!)
 *      output         = $0.60 / 1M (4.00x uncached, 200x cached)
 *  - Rewriting an earlier message invalidates the KV cache for EVERYTHING after it.
 *  - Over-aggressive early compaction on a 1M window hurts user UX ("why is my 1M context wiped at 30k?").
 */

export const CONTEXT_WINDOW = 1_000_000;
export const ATTENTION_DRIFT_LIMIT = 512_000;

export const REAL_PRICING_PER_M = {
  uncachedInput: 0.15,
  cachedInput: 0.003,
  completion: 0.60,
};

export const STD_KV_WEIGHTS = {
  uncachedInput: 1.0,
  cachedInput: 0.1,
  completion: 4.0,
};

export function computeRealUsd({ uncachedTokens = 0, cachedTokens = 0, completionTokens = 0 }) {
  return (
    (uncachedTokens * REAL_PRICING_PER_M.uncachedInput +
      cachedTokens * REAL_PRICING_PER_M.cachedInput +
      completionTokens * REAL_PRICING_PER_M.completion) /
    1_000_000
  );
}

export function computeStdKvEquiv({ uncachedTokens = 0, cachedTokens = 0, completionTokens = 0 }) {
  return (
    uncachedTokens * STD_KV_WEIGHTS.uncachedInput +
    cachedTokens * STD_KV_WEIGHTS.cachedInput +
    completionTokens * STD_KV_WEIGHTS.completion
  );
}

/**
 * Exact prefix token overlap between consecutive API message arrays.
 * Models how provider Prefix Caching actually works: any mutation at index i
 * invalidates KV cache from index i through the end of the prompt.
 */
export function computePrefixOverlapTokens(prevMessages, nextMessages, estMsgTokens) {
  if (!prevMessages || prevMessages.length === 0 || !nextMessages || nextMessages.length === 0) {
    return 0;
  }
  const limit = Math.min(prevMessages.length, nextMessages.length);
  let shared = 0;
  for (let i = 0; i < limit; i++) {
    const a = prevMessages[i];
    const b = nextMessages[i];
    if (a.role !== b.role) break;
    const ac = typeof a.content === 'string' ? a.content : JSON.stringify(a.content ?? '');
    const bc = typeof b.content === 'string' ? b.content : JSON.stringify(b.content ?? '');
    const at = a.tool_calls ? JSON.stringify(a.tool_calls) : '';
    const bt = b.tool_calls ? JSON.stringify(b.tool_calls) : '';
    const aid = a.tool_call_id || '';
    const bid = b.tool_call_id || '';
    if (ac !== bc || at !== bt || aid !== bid) break;
    shared += estMsgTokens([b]);
  }
  return shared;
}

/**
 * Simulate realistic multi-turn prefix-cached cost across every turn of a trajectory.
 * Supports optional simulated TTL cache expiry events (when a user pauses >5 min,
 * the provider KV cache expires naturally — so a TTL-aligned compaction pays 0 extra miss penalty!).
 */
export class TrajectoryMeter {
  constructor(estMsgTokens) {
    this.estMsgTokens = estMsgTokens;
    this.prevSurface = null;
    this.steps = [];
    this.totalRawTokens = 0;
    this.totalActiveTokens = 0;
    this.totalSimCached = 0;
    this.totalSimUncached = 0;
    this.peakRawTokens = 0;
    this.peakActiveTokens = 0;
    this.stepsOver512k = 0;
    this.prefixBreaks = 0;
    this.prematureCollapseSteps = 0;
  }

  recordStep({ rawTokens, surfaceMessages, ttlExpiredBeforeStep = false, isTaskBoundary = false }) {
    const activeTokens = this.estMsgTokens(surfaceMessages);
    let cached = 0;
    if (!ttlExpiredBeforeStep && this.prevSurface) {
      cached = computePrefixOverlapTokens(this.prevSurface, surfaceMessages, this.estMsgTokens);
      const prevTokens = this.estMsgTokens(this.prevSurface);
      if (prevTokens > 4000 && cached < prevTokens * 0.85) {
        this.prefixBreaks += 1;
      }
    }
    const uncached = Math.max(0, activeTokens - cached);

    // Ergonomic check: on a 1M window, aggressively collapsing a comfortable (<120k)
    // non-boundary session down below 30% of raw makes users feel the 1M window is artificially tiny.
    if (rawTokens >= 20_000 && rawTokens <= 120_000 && !isTaskBoundary && activeTokens < rawTokens * 0.30) {
      this.prematureCollapseSteps += 1;
    }

    this.totalRawTokens += rawTokens;
    this.totalActiveTokens += activeTokens;
    this.totalSimCached += cached;
    this.totalSimUncached += uncached;
    this.peakRawTokens = Math.max(this.peakRawTokens, rawTokens);
    this.peakActiveTokens = Math.max(this.peakActiveTokens, activeTokens);
    if (activeTokens > ATTENTION_DRIFT_LIMIT) {
      this.stepsOver512k += 1;
    }

    this.steps.push({
      rawTokens,
      activeTokens,
      cached,
      uncached,
      ttlExpiredBeforeStep,
      over512k: activeTokens > ATTENTION_DRIFT_LIMIT,
    });

    // Snapshot surface immutably for next-step prefix comparison
    this.prevSurface = surfaceMessages.map((m) => ({
      role: m.role,
      content: m.content,
      tool_calls: m.tool_calls,
      tool_call_id: m.tool_call_id,
    }));
  }

  summary() {
    const simCacheHitRate = this.totalActiveTokens > 0 ? this.totalSimCached / this.totalActiveTokens : 0;
    return {
      stepCount: this.steps.length,
      peakRawTokens: this.peakRawTokens,
      peakActiveTokens: this.peakActiveTokens,
      finalRawTokens: this.steps.at(-1)?.rawTokens ?? 0,
      finalActiveTokens: this.steps.at(-1)?.activeTokens ?? 0,
      totalRawTokens: this.totalRawTokens,
      totalActiveTokens: this.totalActiveTokens,
      totalSimCached: this.totalSimCached,
      totalSimUncached: this.totalSimUncached,
      simCacheHitRate,
      simRealUsd: computeRealUsd({
        uncachedTokens: this.totalSimUncached,
        cachedTokens: this.totalSimCached,
        completionTokens: 0,
      }),
      simStdKvEquiv: computeStdKvEquiv({
        uncachedTokens: this.totalSimUncached,
        cachedTokens: this.totalSimCached,
        completionTokens: 0,
      }),
      stepsOver512k: this.stepsOver512k,
      prefixBreaks: this.prefixBreaks,
      prematureCollapseSteps: this.prematureCollapseSteps,
    };
  }
}
