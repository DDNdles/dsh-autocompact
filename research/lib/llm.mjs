/**
 * LLM client & accounting ledger for context compression research.
 * Strictly bound to http://127.0.0.1:3425 (key: magpie, model: USTC/deepseek-flash).
 */

export const API_URL = process.env.RESEARCH_API_URL || 'http://127.0.0.1:3425/v1/chat/completions';
export const API_KEY = process.env.RESEARCH_API_KEY || 'magpie';
export const MODEL = 'USTC/deepseek-flash';

export function estimateTokens(text) {
  if (!text) return 0;
  if (typeof text !== 'string') text = JSON.stringify(text);
  // Empirically calibrated for mixed code/English/CJK on DeepSeek tokenizer
  return Math.max(1, Math.ceil(text.length / 3.6));
}

export function estimateMessagesTokens(messages) {
  let total = 0;
  for (const m of messages || []) {
    total += 6; // role & framing overhead
    if (typeof m.content === 'string') {
      total += estimateTokens(m.content);
    } else if (Array.isArray(m.content)) {
      total += estimateTokens(JSON.stringify(m.content));
    }
    if (m.tool_calls) {
      total += estimateTokens(JSON.stringify(m.tool_calls));
    }
  }
  return total;
}

export function createLedger() {
  return {
    calls: [],
    add(entry) {
      this.calls.push(entry);
    },
    summarize() {
      const buckets = {
        main: { calls: 0, promptTokens: 0, cachedTokens: 0, uncachedTokens: 0, completionTokens: 0, reasoningTokens: 0, latencyMs: 0 },
        engine_sync: { calls: 0, promptTokens: 0, cachedTokens: 0, uncachedTokens: 0, completionTokens: 0, reasoningTokens: 0, latencyMs: 0 },
        engine_async: { calls: 0, promptTokens: 0, cachedTokens: 0, uncachedTokens: 0, completionTokens: 0, reasoningTokens: 0, latencyMs: 0 },
        judge: { calls: 0, promptTokens: 0, cachedTokens: 0, uncachedTokens: 0, completionTokens: 0, reasoningTokens: 0, latencyMs: 0 },
      };
      for (const c of this.calls) {
        const b = buckets[c.role] || buckets.main;
        b.calls += 1;
        b.promptTokens += c.usage.promptTokens;
        b.cachedTokens += c.usage.cachedTokens;
        b.uncachedTokens += c.usage.uncachedTokens;
        b.completionTokens += c.usage.completionTokens;
        b.reasoningTokens += c.usage.reasoningTokens;
        b.latencyMs += c.latencyMs;
      }
      return buckets;
    },
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseRateLimitWaitMs(errText, attempt) {
  // Parse USTC/magpie exact reset timestamp: "Limit resets at: 2026-12-02 15:52:35 UTC"
  const m = String(errText || '').match(/Limit resets at:\s*(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2})\s*UTC/i);
  if (m) {
    const resetMs = Date.parse(m[1].replace(' ', 'T') + 'Z');
    if (Number.isFinite(resetMs)) {
      const wait = resetMs - Date.now() + 2500;
      if (wait > 0 && wait <= 180_000) return wait;
    }
  }
  return Math.min(65_000, 4000 * attempt);
}

// Gentle pacing queue to avoid bursting past the 20 RPM gateway allowance
let lastRequestStartMs = 0;
const MIN_PACING_MS = Number(process.env.RESEARCH_PACING_MS || 1200);

async function paceRequest() {
  if (MIN_PACING_MS <= 0) return;
  const now = Date.now();
  const wait = lastRequestStartMs + MIN_PACING_MS - now;
  lastRequestStartMs = Math.max(now, lastRequestStartMs + MIN_PACING_MS);
  if (wait > 0) await sleep(wait);
}

export async function chatCompletion({
  messages,
  tools,
  toolChoice,
  maxTokens = 2048,
  temperature = 0,
  timeoutMs = 180_000,
  ledger = null,
  ledgerRole = 'main',
  tag = '',
}) {
  const payload = {
    model: MODEL,
    messages,
    max_tokens: maxTokens,
    temperature,
  };
  if (tools && tools.length > 0) {
    payload.tools = tools;
    if (toolChoice) payload.tool_choice = toolChoice;
  }

  let lastErr;
  for (let attempt = 1; attempt <= 6; attempt++) {
    await paceRequest();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const t0 = Date.now();
    try {
      const resp = await fetch(API_URL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${API_KEY}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      const text = await resp.text();
      clearTimeout(timer);

      if (!resp.ok) {
        const retryable = resp.status === 429 || resp.status >= 500;
        const err = new Error(`HTTP ${resp.status}: ${text.slice(0, 400)}`);
        if (!retryable || attempt === 6) throw err;
        lastErr = err;
        const waitMs = resp.status === 429 ? parseRateLimitWaitMs(text, attempt) : 1500 * attempt;
        await sleep(waitMs);
        continue;
      }

      const data = JSON.parse(text);
      const choice = data.choices?.[0];
      const msg = choice?.message || {};
      const usageRaw = data.usage || {};
      const promptTokens = Number(usageRaw.prompt_tokens || 0);
      const cachedTokens = Number(
        usageRaw.prompt_tokens_details?.cached_tokens ??
          usageRaw.prompt_cache_hit_tokens ??
          0
      );
      const uncachedTokens = Math.max(0, promptTokens - cachedTokens);
      const completionTokens = Number(usageRaw.completion_tokens || 0);
      const reasoningTokens = Number(usageRaw.completion_tokens_details?.reasoning_tokens || 0);
      const latencyMs = Date.now() - t0;

      const result = {
        content: typeof msg.content === 'string' ? msg.content : '',
        reasoningContent: typeof msg.reasoning_content === 'string' ? msg.reasoning_content : '',
        toolCalls: Array.isArray(msg.tool_calls) ? msg.tool_calls : [],
        finishReason: choice?.finish_reason || 'stop',
        latencyMs,
        usage: {
          promptTokens,
          cachedTokens,
          uncachedTokens,
          completionTokens,
          reasoningTokens,
        },
      };

      if (ledger) {
        ledger.add({
          role: ledgerRole,
          tag,
          latencyMs,
          usage: result.usage,
        });
      }
      return result;
    } catch (err) {
      clearTimeout(timer);
      lastErr = err;
      if (attempt === 6) throw err;
      await sleep(2000 * attempt);
    }
  }
  throw lastErr;
}
