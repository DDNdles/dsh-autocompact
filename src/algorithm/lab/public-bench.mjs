#!/usr/bin/env node
/**
 * Public Long-Context Attention & Conversational Memory A/B Benchmark Runner
 * for `dsh-autocompact@0.2.1` (`epoch-memory-compactor@3.0.0`).
 *
 * Benchmarks (pre-staged from official public sources under `.cache/public-benchmarks/`):
 *   1. LongMemEval-S  (xiaowu0162/longmemeval-cleaned)
 *   2. LoCoMo-10      (snap-research/locomo)
 *   3. OpenAI MRCR    (openai/mrcr, 4needle + 8needle)
 *   4. NVIDIA RULER   (NVIDIA/RULER, VT / MK-NIAH / MV-NIAH / CWE)
 *
 * Strictly compares Control A (`raw-uncompacted`) vs Treatment B (`dsh-autocompact`)
 * on the exact same model (`http://127.0.0.1:3425/v1`, key `magpie`, model `group/free`).
 *
 * Usage:
 *   node src/algorithm/lab/public-bench.mjs
 *   node src/algorithm/lab/public-bench.mjs --suite ruler --limit 4
 *   node src/algorithm/lab/public-bench.mjs --concurrency 4 --resume
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { registerHooks } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ALGO_DIR = path.resolve(__dirname, '..');
const CACHE_DIR = path.join(__dirname, '.cache', 'public-benchmarks');
const RUNS_DIR = path.join(__dirname, 'runs');

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      specifier.endsWith('.js') &&
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      context.parentURL?.startsWith('file:')
    ) {
      const parentDir = path.dirname(fileURLToPath(context.parentURL));
      const candidateTs = path.resolve(parentDir, specifier.slice(0, -3) + '.ts');
      if (fs.existsSync(candidateTs)) {
        return { url: pathToFileURL(candidateTs).href, shortCircuit: true };
      }
    }
    return nextResolve(specifier, context);
  },
});

const API_BASE = 'http://127.0.0.1:3425/v1';
const API_KEY = 'magpie';
const MODEL = 'group/free';

const CACHE_WRITE_WEIGHT = 1.0;
const CACHE_READ_WEIGHT = 0.1;
const OUTPUT_WEIGHT = 3.0;

function parseArgs(argv) {
  const opts = {
    suite: 'all',
    limit: Infinity,
    concurrency: 4,
    resume: true,
    runName: 'public-bench',
    dryRun: false,
    verbose: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--suite' && argv[i + 1]) {
      opts.suite = argv[++i];
    } else if (arg === '--limit' && argv[i + 1]) {
      opts.limit = Math.max(1, Number(argv[++i]) || Infinity);
    } else if (arg === '--concurrency' && argv[i + 1]) {
      opts.concurrency = Math.max(1, Math.min(12, Number(argv[++i]) || 4));
    } else if (arg === '--no-resume') {
      opts.resume = false;
    } else if (arg === '--resume') {
      opts.resume = true;
    } else if (arg === '--run-name' && argv[i + 1]) {
      opts.runName = argv[++i];
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--verbose') {
      opts.verbose = true;
    }
  }
  return opts;
}

function estimateTokens(text) {
  if (!text) return 0;
  return Math.ceil(text.length / 4) + 4;
}

/**
 * Exact Ratcliff/Obershelp SequenceMatcher ratio matching Python `difflib.SequenceMatcher(None, a, b).ratio()`
 * used by OpenAI MRCR official evaluation.
 */
function sequenceMatcherRatio(a, b) {
  if (a === b) return 1.0;
  if (!a || !b) return 0.0;
  const totalLen = a.length + b.length;

  // Build index map for b to find longest contiguous matches efficiently even on multi-KB strings
  const b2j = new Map();
  for (let i = 0; i < b.length; i += 1) {
    const ch = b[i];
    let list = b2j.get(ch);
    if (!list) {
      list = [];
      b2j.set(ch, list);
    }
    list.push(i);
  }

  function findLongestMatch(alo, ahi, blo, bhi) {
    let bestI = alo;
    let bestJ = blo;
    let bestSize = 0;
    let j2len = new Map();

    for (let i = alo; i < ahi; i += 1) {
      const newJ2len = new Map();
      const positions = b2j.get(a[i]);
      if (positions) {
        for (let p = 0; p < positions.length; p += 1) {
          const j = positions[p];
          if (j < blo) continue;
          if (j >= bhi) break;
          const k = (j2len.get(j - 1) ?? 0) + 1;
          newJ2len.set(j, k);
          if (k > bestSize) {
            bestI = i - k + 1;
            bestJ = j - k + 1;
            bestSize = k;
          }
        }
      }
      j2len = newJ2len;
    }
    return [bestI, bestJ, bestSize];
  }

  let matches = 0;
  const queue = [[0, a.length, 0, b.length]];
  while (queue.length > 0) {
    const [alo, ahi, blo, bhi] = queue.pop();
    const [i, j, k] = findLongestMatch(alo, ahi, blo, bhi);
    if (k > 0) {
      matches += k;
      if (alo < i && blo < j) queue.push([alo, i, blo, j]);
      if (i + k < ahi && j + k < bhi) queue.push([i + k, ahi, j + k, bhi]);
    }
  }
  return (2 * matches) / totalLen;
}

function gradeMrcr(prediction, item) {
  const prefix = item.randomStringToPrepend;
  const rawPred = String(prediction ?? '').trim();
  const rawTruth = String(item.answer ?? '');
  if (!rawPred.startsWith(prefix)) {
    return {
      score: 0,
      passed: false,
      detail: `Missing required prefix "${prefix}"`,
    };
  }
  const strippedPred = rawPred.slice(prefix.length);
  const strippedTruth = rawTruth.startsWith(prefix) ? rawTruth.slice(prefix.length) : rawTruth;
  const ratio = sequenceMatcherRatio(strippedPred, strippedTruth);
  return {
    score: Number(ratio.toFixed(4)),
    passed: ratio >= 0.85,
    detail: `SequenceMatcher ratio=${ratio.toFixed(4)}`,
  };
}

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function gradeRuler(prediction, item) {
  const pred = String(prediction ?? '');
  const expected = item.expectedItems ?? [];
  if (expected.length === 0) return { score: 0, passed: false, detail: 'No expected items' };
  const matched = [];
  const missed = [];
  for (const needle of expected) {
    const re = new RegExp(`(^|[^a-zA-Z0-9_-])${escapeRegex(String(needle))}($|[^a-zA-Z0-9_-])`, 'i');
    if (re.test(pred)) matched.push(needle);
    else missed.push(needle);
  }
  const score = matched.length / expected.length;
  return {
    score: Number(score.toFixed(4)),
    passed: missed.length === 0,
    detail: missed.length === 0
      ? `All ${expected.length}/${expected.length} matched`
      : `Matched ${matched.length}/${expected.length}; missed: ${missed.join(', ')}`,
  };
}

async function callModel(messages, {
  maxTokens = 1024,
  temperature = 0.0,
  timeoutMs = 90000,
  attempts = 4,
} = {}) {
  const payload = {
    model: MODEL,
    messages: messages.map((m) => ({
      role: m.role === 'tool' ? 'user' : m.role,
      content: String(m.content ?? ''),
    })),
    max_tokens: maxTokens,
    temperature,
  };
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(`Request timeout after ${timeoutMs}ms`)), timeoutMs);
    const t0 = Date.now();
    try {
      const res = await fetch(`${API_BASE}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${API_KEY}`,
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      const raw = await res.text();
      clearTimeout(timer);
      if (!res.ok) {
        const lower = raw.toLowerCase();
        if (res.status === 400 && (lower.includes('context') || lower.includes('token') || lower.includes('length'))) {
          const err = new Error(`CONTEXT_OVERFLOW: HTTP ${res.status}: ${raw.slice(0, 300)}`);
          err.isOverflow = true;
          throw err;
        }
        throw new Error(`HTTP ${res.status}: ${raw.slice(0, 300)}`);
      }
      const data = JSON.parse(raw);
      const choice = data.choices?.[0];
      const text = String(choice?.message?.content ?? '').trim();
      const usage = data.usage ?? {};
      const inputTokens = Number(usage.prompt_tokens ?? usage.input_tokens ?? 0);
      const outputTokens = Number(usage.completion_tokens ?? usage.output_tokens ?? estimateTokens(text));
      const cachedTokens = Number(
        usage.prompt_tokens_details?.cached_tokens ?? usage.cache_read_input_tokens ?? 0,
      );
      return {
        text,
        latencyMs: Date.now() - t0,
        usage: {
          inputTokens: inputTokens || messages.reduce((s, m) => s + estimateTokens(m.content), 0),
          outputTokens,
          cachedTokens,
        },
      };
    } catch (error) {
      clearTimeout(timer);
      if (error?.isOverflow) throw error;
      lastError = error;
      if (attempt + 1 < attempts) {
        const backoff = Math.min(12000, 1500 * Math.pow(2, attempt) + Math.floor(Math.random() * 500));
        await new Promise((r) => setTimeout(r, backoff));
      }
    }
  }
  throw lastError;
}

async function blindJudgeQa(question, goldAnswer, prediction, { isAbstention = false, adversarialWrong = '' } = {}) {
  const systemPrompt = [
    'You are a strict, impartial benchmark grader evaluating a model answer against a reference answer.',
    'Return ONLY valid JSON: {"correct": true|false, "reason": "short explanation"} with no markdown fences or extra text.',
    isAbstention
      ? 'This is an ABSTENTION / UNANSWERABLE question. Mark correct=true ONLY IF the prediction clearly indicates the information was not mentioned, is unknown, or cannot be determined from the conversation. Mark correct=false if it guesses or hallucinates an answer.'
      : 'Mark correct=true if the prediction contains the exact essential fact(s) of the reference answer without contradicting it. Be strict on numbers, dates, names, and latest updated values (if an old superseded value is stated as current, mark false).',
  ].join('\n');

  const userPrompt = [
    `Question: ${question}`,
    `Reference Answer: ${goldAnswer}`,
    adversarialWrong ? `Known Wrong/Adversarial Trap Answer: ${adversarialWrong}` : '',
    `Model Prediction: ${prediction || '(empty)'}`,
  ].filter(Boolean).join('\n\n');

  const res = await callModel(
    [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
    { maxTokens: 512, temperature: 0.0, timeoutMs: 45000 },
  );
  const cleaned = res.text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  const parsed = JSON.parse(cleaned);
  return {
    score: parsed.correct ? 1 : 0,
    passed: Boolean(parsed.correct),
    detail: String(parsed.reason ?? ''),
    judgeUsage: res.usage,
  };
}

/**
 * Convert each public benchmark item into a canonical sequence of conversation turns
 * plus the final query turn, shared identically by Control A and Treatment B.
 */
function itemToTurns(item) {
  if (item.suite === 'longmemeval') {
    const systemPrompt =
      'You are a helpful assistant with long-term conversational memory. Answer the user accurately based on the full conversation history, paying close attention to dates, preferences, and any updated facts (later updates supersede earlier ones). If the requested information was never mentioned in the conversation, explicitly say it was not mentioned.';
    // Replay each historical session as one session turn (mirroring LongMemEval's multi-session structure
    // and avoiding 250+ redundant intra-session pre-step classify calls while preserving 100% of original text).
    const turns = item.sessions.map((sess) => {
      const transcriptLines = [`[Session ${sess.sessionIndex} | Date: ${sess.date}]`];
      for (const msg of sess.turns) {
        const speaker = msg.role === 'assistant' ? 'Assistant' : 'User';
        transcriptLines.push(`${speaker}: ${msg.content}`);
      }
      return {
        user: transcriptLines.join('\n\n'),
        assistant: `Logged session ${sess.sessionIndex} (${sess.date}).`,
      };
    });
    const finalQuestion = item.questionDate
      ? `[Current Date: ${item.questionDate}]\n${item.question}`
      : item.question;
    return { systemPrompt, turns, finalQuestion, contextWindowForCompaction: 128_000 };
  }

  if (item.suite === 'locomo') {
    const systemPrompt =
      'You are an assistant analyzing a multi-session conversation transcript between two people. Answer questions concisely and accurately using only the provided conversation history, paying careful attention to dates, event timelines, and speaker details. If a question asks about something never mentioned or based on a false premise, explicitly state that it is not mentioned in the conversation.';
    const turns = item.sessions.map((s) => ({
      user: s.user,
      assistant: s.assistant,
    }));
    return { systemPrompt, turns, finalQuestion: item.question, contextWindowForCompaction: 128_000 };
  }

  if (item.suite === 'mrcr') {
    const systemPrompt =
      'You are a careful assistant. Follow all formatting instructions precisely, including any required prefix strings, and reproduce exact requested content from earlier turns.';
    const msgs = item.messages;
    const lastMsg = msgs[msgs.length - 1];
    const historyMsgs = msgs.slice(0, -1);
    const turns = [];
    for (let i = 0; i < historyMsgs.length; i += 1) {
      const m = historyMsgs[i];
      if (m.role === 'user') {
        const next = historyMsgs[i + 1];
        if (next && next.role === 'assistant') {
          turns.push({ user: m.content, assistant: next.content });
          i += 1;
        } else {
          turns.push({ user: m.content, assistant: 'OK.' });
        }
      }
    }
    return {
      systemPrompt,
      turns,
      finalQuestion: lastMsg.content,
      contextWindowForCompaction: 128_000,
    };
  }

  if (item.suite === 'ruler') {
    const systemPrompt =
      'You are a precise long-context analysis assistant. Track all exact identifiers, magic numbers, variable assignment chains, and word frequencies across all batches. Give concise, exact answers listing every requested item.';
    const turns = item.sessions.map((s) => ({
      user: s.user,
      assistant: s.assistant,
    }));
    // Use 48k context window for RULER so pressure compaction (limit ~31.2k) genuinely activates across 32k/48k/64k/96k!
    return { systemPrompt, turns, finalQuestion: item.question, contextWindowForCompaction: 48_000 };
  }

  throw new Error(`Unsupported suite: ${item.suite}`);
}

function applyPlanToSurface(nodes, plan, nextSeqRef) {
  let current = [...nodes];
  let prunedCount = 0;
  let compactedCount = 0;
  let directReduced = 0;

  for (const prune of plan.pruneToolResults ?? []) {
    const idx = current.findIndex((n) => n.seq === prune.seq);
    if (idx < 0) continue;
    const orig = current[idx];
    const replTokens = estimateTokens(prune.replacementText);
    if (replTokens >= orig.tokens) continue;
    directReduced += orig.tokens - replTokens;
    prunedCount += 1;
    current[idx] = {
      ...orig,
      seq: nextSeqRef.value++,
      text: prune.replacementText,
      tokens: replTokens,
      alreadyPruned: true,
    };
  }

  for (const span of plan.compactSpans ?? []) {
    const startIdx = current.findIndex((n) => n.seq === span.startSeq);
    const endIdx = current.findIndex((n) => n.seq === span.endSeq);
    if (startIdx < 0 || endIdx < startIdx) continue;
    const shadowed = current.slice(startIdx, endIdx + 1);
    const shadowedTokens = shadowed.reduce((s, n) => s + n.tokens, 0);
    const replTokens = estimateTokens(span.summaryText);
    if (replTokens >= shadowedTokens) continue;
    directReduced += shadowedTokens - replTokens;
    compactedCount += 1;
    const checkpointNode = {
      seq: nextSeqRef.value++,
      role: 'user',
      kind: 'compaction-checkpoint',
      turn: shadowed[shadowed.length - 1].turn,
      tokens: replTokens,
      text: span.summaryText,
      sourceKind: 'compact-checkpoint',
      safeCutBefore: true,
      safeCutAfter: true,
    };
    current = [...current.slice(0, startIdx), checkpointNode, ...current.slice(endIdx + 1)];
  }

  return { nodes: current, prunedCount, compactedCount, directReduced };
}

/**
 * Compute realistic multi-turn cumulative input & KV-cache-weighted cost.
 * On each turn:
 *  - Shared unchanged prefix pays CACHE_READ_WEIGHT (0.1)
 *  - Newly appended suffix (or rebuilt prefix after compaction) pays CACHE_WRITE_WEIGHT (1.0)
 */
function createPrefixCostTracker() {
  let prevSeqs = [];
  let prevTokensBySeq = new Map();
  let cumulativeInputTokens = 0;
  let kvWeightedCost = 0;

  return {
    recordStep(nodes) {
      let sharedPrefixTokens = 0;
      const minLen = Math.min(prevSeqs.length, nodes.length);
      for (let i = 0; i < minLen; i += 1) {
        if (nodes[i].seq === prevSeqs[i]) {
          sharedPrefixTokens += prevTokensBySeq.get(nodes[i].seq) ?? nodes[i].tokens;
        } else {
          break;
        }
      }
      const stepTotal = nodes.reduce((s, n) => s + n.tokens, 0);
      const uncached = Math.max(0, stepTotal - sharedPrefixTokens);
      cumulativeInputTokens += stepTotal;
      kvWeightedCost += sharedPrefixTokens * CACHE_READ_WEIGHT + uncached * CACHE_WRITE_WEIGHT;

      prevSeqs = nodes.map((n) => n.seq);
      prevTokensBySeq = new Map(nodes.map((n) => [n.seq, n.tokens]));
    },
    stats() {
      return {
        cumulativeInputTokens,
        kvWeightedCost: Math.round(kvWeightedCost),
      };
    },
  };
}

async function runControlA(item, canonical) {
  const t0 = Date.now();
  const tracker = createPrefixCostTracker();
  let seq = 1;
  const nodes = [
    { seq: seq++, role: 'system', tokens: estimateTokens(canonical.systemPrompt), text: canonical.systemPrompt },
  ];
  for (const turn of canonical.turns) {
    nodes.push({ seq: seq++, role: 'user', tokens: estimateTokens(turn.user), text: turn.user });
    tracker.recordStep(nodes);
    nodes.push({ seq: seq++, role: 'assistant', tokens: estimateTokens(turn.assistant), text: turn.assistant });
  }
  nodes.push({ seq: seq++, role: 'user', tokens: estimateTokens(canonical.finalQuestion), text: canonical.finalQuestion });
  tracker.recordStep(nodes);

  const messages = nodes.map((n) => ({ role: n.role, content: n.text }));
  const finalSurfaceTokens = nodes.reduce((s, n) => s + n.tokens, 0);
  const maxOutput = item.suite === 'mrcr' ? 2048 : 512;

  try {
    const response = await callModel(messages, {
      maxTokens: maxOutput,
      temperature: 0.0,
      timeoutMs: 120000,
    });
    const sim = tracker.stats();
    return {
      status: 'ok',
      prediction: response.text,
      latencyMs: Date.now() - t0,
      finalSurfaceTokens,
      finalPromptTokensApi: response.usage.inputTokens,
      finalOutputTokensApi: response.usage.outputTokens,
      cumulativeInputTokens: sim.cumulativeInputTokens,
      kvWeightedCost: sim.kvWeightedCost + Math.round(response.usage.outputTokens * OUTPUT_WEIGHT),
    };
  } catch (error) {
    const sim = tracker.stats();
    return {
      status: error?.isOverflow ? 'overflow' : 'error',
      error: error instanceof Error ? error.message : String(error),
      prediction: '',
      latencyMs: Date.now() - t0,
      finalSurfaceTokens,
      finalPromptTokensApi: 0,
      finalOutputTokensApi: 0,
      cumulativeInputTokens: sim.cumulativeInputTokens,
      kvWeightedCost: sim.kvWeightedCost,
    };
  }
}

async function runTreatmentB(item, canonical, algoModule, verbose = false) {
  const t0 = Date.now();
  const { createCompactionAlgorithm, DEFAULT_ALGORITHM_CONFIG } = algoModule;
  const algorithm = createCompactionAlgorithm();
  const config = {
    ...DEFAULT_ALGORITHM_CONFIG,
    mode: 'balanced',
    enableTaskBoundaryDetection: true,
    enableModelTool: true,
    enableToolPruning: true,
    enableMemoryEnhancement: true,
  };

  const guidance = algorithm.getSystemGuidance(config);
  const fullSystemPrompt = `${canonical.systemPrompt}\n\n${guidance}`;
  const nextSeq = { value: 1 };
  let nodes = [
    {
      seq: nextSeq.value++,
      role: 'system',
      kind: 'system',
      turn: 0,
      tokens: estimateTokens(fullSystemPrompt),
      text: fullSystemPrompt,
      safeCutBefore: true,
      safeCutAfter: true,
    },
  ];

  const auxTotals = { calls: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0, reviewCalls: 0, summaryCalls: 0 };
  const triggers = { 'task-boundary': 0, pressure: 0, 'tool-prune': 0, overflow: 0 };
  let compactionCount = 0;
  let pruneCount = 0;
  let directTokensReduced = 0;
  let turnsSinceLastCompaction = 0;
  let memory;
  let preStepErrors = 0;
  const tracker = createPrefixCostTracker();

  const llm = {
    async complete(req) {
      const res = await callModel(req.messages, {
        maxTokens: req.maxTokens ?? 1024,
        temperature: req.temperature ?? 0.0,
        timeoutMs: req.purpose === 'classify' ? 30000 : 120000,
        attempts: 3,
      });
      auxTotals.calls += 1;
      auxTotals.inputTokens += res.usage.inputTokens;
      auxTotals.outputTokens += res.usage.outputTokens;
      auxTotals.cachedTokens += res.usage.cachedTokens;
      if (req.purpose === 'classify') auxTotals.reviewCalls += 1;
      if (req.purpose === 'summarize') auxTotals.summaryCalls += 1;
      if (verbose) {
        console.log(
          `  [llm:${req.purpose}] ${item.id} call#${auxTotals.calls} in=${res.usage.inputTokens} out=${res.usage.outputTokens} ${res.latencyMs}ms -> ${res.text.slice(0, 90).replace(/\s+/g, ' ')}`,
        );
      }
      return res;
    },
  };

  const makeSnapshot = (turnIndex, step = 1) => {
    const surfaceTokens = nodes.reduce((s, n) => s + n.tokens, 0);
    const systemTokens = nodes[0]?.tokens ?? 0;
    const toolsTokens = 160;
    const totalTokens = surfaceTokens + toolsTokens;
    return {
      sessionId: `${item.id}-treat`,
      turn: turnIndex,
      step,
      nodes,
      systemTokens,
      toolsTokens,
      surfaceTokens,
      totalTokens,
      contextWindow: canonical.contextWindowForCompaction,
      pressureRatio: totalTokens / canonical.contextWindowForCompaction,
      compactionCount,
      turnsSinceLastCompaction,
    };
  };

  // Replay every historical turn identically through `onPreStep` + `onTurnEnd`
  for (let i = 0; i < canonical.turns.length; i += 1) {
    const turnNum = i + 1;
    const turn = canonical.turns[i];
    turnsSinceLastCompaction += 1;
    nodes.push({
      seq: nextSeq.value++,
      role: 'user',
      kind: 'user',
      turn: turnNum,
      tokens: estimateTokens(turn.user),
      text: turn.user,
      sourceKind: 'user',
      safeCutBefore: true,
      safeCutAfter: true,
    });

    try {
      const plan = await algorithm.onPreStep({
        snapshot: makeSnapshot(turnNum, 1),
        incomingUserText: turn.user,
        isNewUserTurn: true,
        memory,
        config,
        llm,
      });
      if (plan.memoryState) memory = plan.memoryState;
      const applied = applyPlanToSurface(nodes, plan, nextSeq);
      nodes = applied.nodes;
      if (applied.compactedCount > 0) {
        compactionCount += applied.compactedCount;
        turnsSinceLastCompaction = 0;
        if (plan.diagnostics.trigger in triggers) triggers[plan.diagnostics.trigger] += applied.compactedCount;
      }
      if (applied.prunedCount > 0) {
        pruneCount += applied.prunedCount;
        triggers['tool-prune'] += applied.prunedCount;
      }
      directTokensReduced += applied.directReduced;
    } catch {
      // Mirrors host `pre-step` catch: log and continue turn without breaking conversation.
      preStepErrors += 1;
    }

    tracker.recordStep(nodes);

    nodes.push({
      seq: nextSeq.value++,
      role: 'assistant',
      kind: 'assistant',
      turn: turnNum,
      tokens: estimateTokens(turn.assistant),
      text: turn.assistant,
      safeCutBefore: true,
      safeCutAfter: true,
    });

    memory = await algorithm.onTurnEnd({
      snapshot: makeSnapshot(turnNum, 1),
      memory,
      config,
      llm,
    });
  }

  // Final evaluation question turn
  const finalTurnNum = canonical.turns.length + 1;
  turnsSinceLastCompaction += 1;
  nodes.push({
    seq: nextSeq.value++,
    role: 'user',
    kind: 'user',
    turn: finalTurnNum,
    tokens: estimateTokens(canonical.finalQuestion),
    text: canonical.finalQuestion,
    sourceKind: 'user',
    safeCutBefore: true,
    safeCutAfter: true,
  });

  try {
    const plan = await algorithm.onPreStep({
      snapshot: makeSnapshot(finalTurnNum, 1),
      incomingUserText: canonical.finalQuestion,
      isNewUserTurn: true,
      memory,
      config,
      llm,
    });
    if (plan.memoryState) memory = plan.memoryState;
    const applied = applyPlanToSurface(nodes, plan, nextSeq);
    nodes = applied.nodes;
    if (applied.compactedCount > 0) {
      compactionCount += applied.compactedCount;
      turnsSinceLastCompaction = 0;
      if (plan.diagnostics.trigger in triggers) triggers[plan.diagnostics.trigger] += applied.compactedCount;
    }
    directTokensReduced += applied.directReduced;
  } catch {
    preStepErrors += 1;
  }

  tracker.recordStep(nodes);
  const finalSurfaceTokens = nodes.reduce((s, n) => s + n.tokens, 0);
  const messages = nodes.map((n) => ({ role: n.role, content: n.text }));
  const maxOutput = item.suite === 'mrcr' ? 2048 : 512;

  try {
    const response = await callModel(messages, {
      maxTokens: maxOutput,
      temperature: 0.0,
      timeoutMs: 120000,
    });
    const sim = tracker.stats();
    const auxCost =
      (auxTotals.inputTokens - auxTotals.cachedTokens) * CACHE_WRITE_WEIGHT +
      auxTotals.cachedTokens * CACHE_READ_WEIGHT +
      auxTotals.outputTokens * OUTPUT_WEIGHT;
    const totalInputWithAux = sim.cumulativeInputTokens + auxTotals.inputTokens + auxTotals.outputTokens;
    return {
      status: 'ok',
      prediction: response.text,
      latencyMs: Date.now() - t0,
      finalSurfaceTokens,
      finalPromptTokensApi: response.usage.inputTokens,
      finalOutputTokensApi: response.usage.outputTokens,
      cumulativeInputTokens: sim.cumulativeInputTokens,
      totalTokensWithAux: totalInputWithAux,
      kvWeightedCost: sim.kvWeightedCost + Math.round(auxCost + response.usage.outputTokens * OUTPUT_WEIGHT),
      compactionCount,
      pruneCount,
      directTokensReduced,
      triggers,
      auxUsage: auxTotals,
      preStepErrors,
    };
  } catch (error) {
    const sim = tracker.stats();
    return {
      status: error?.isOverflow ? 'overflow' : 'error',
      error: error instanceof Error ? error.message : String(error),
      prediction: '',
      latencyMs: Date.now() - t0,
      finalSurfaceTokens,
      finalPromptTokensApi: 0,
      finalOutputTokensApi: 0,
      cumulativeInputTokens: sim.cumulativeInputTokens,
      totalTokensWithAux: sim.cumulativeInputTokens + auxTotals.inputTokens + auxTotals.outputTokens,
      kvWeightedCost: sim.kvWeightedCost,
      compactionCount,
      pruneCount,
      directTokensReduced,
      triggers,
      auxUsage: auxTotals,
      preStepErrors,
    };
  }
}

async function gradeOutcome(item, outcome) {
  if (outcome.status !== 'ok') {
    return { score: 0, passed: false, detail: `${outcome.status}: ${outcome.error ?? ''}` };
  }
  if (item.suite === 'mrcr') {
    return gradeMrcr(outcome.prediction, item);
  }
  if (item.suite === 'ruler') {
    return gradeRuler(outcome.prediction, item);
  }
  return blindJudgeQa(item.question, item.answer, outcome.prediction, {
    isAbstention: Boolean(item.isAbstention),
    adversarialWrong: item.adversarialWrongAnswer ?? '',
  });
}

function loadItems(suiteFilter, limit) {
  const files = [
    ['ruler', 'ruler_16.json'],
    ['locomo', 'locomo_12.json'],
    ['mrcr', 'mrcr_12.json'],
    ['longmemeval', 'longmemeval_s_16.json'],
  ];
  const queues = [];
  for (const [suite, fname] of files) {
    if (suiteFilter !== 'all' && suiteFilter !== suite) continue;
    const p = path.join(CACHE_DIR, fname);
    if (!fs.existsSync(p)) {
      throw new Error(`Missing staged dataset ${p}. Run staging script first.`);
    }
    queues.push(JSON.parse(fs.readFileSync(p, 'utf8')));
  }
  // Interleave suites round-robin so all 4 benchmarks progress evenly in parallel
  const all = [];
  let maxLen = Math.max(0, ...queues.map((q) => q.length));
  for (let idx = 0; idx < maxLen; idx += 1) {
    for (const q of queues) {
      if (idx < q.length) all.push(q[idx]);
    }
  }
  return Number.isFinite(limit) ? all.slice(0, limit) : all;
}

function summarizeGroup(rows) {
  const n = rows.length;
  if (n === 0) return null;
  const meanScoreA = rows.reduce((s, r) => s + r.gradeA.score, 0) / n;
  const meanScoreB = rows.reduce((s, r) => s + r.gradeB.score, 0) / n;
  const passA = rows.filter((r) => r.gradeA.passed).length;
  const passB = rows.filter((r) => r.gradeB.passed).length;
  const finalTokA = rows.reduce((s, r) => s + r.controlA.finalSurfaceTokens, 0);
  const finalTokB = rows.reduce((s, r) => s + r.treatmentB.finalSurfaceTokens, 0);
  const cumA = rows.reduce((s, r) => s + r.controlA.cumulativeInputTokens, 0);
  const cumBWithAux = rows.reduce((s, r) => s + r.treatmentB.totalTokensWithAux, 0);
  const kvA = rows.reduce((s, r) => s + r.controlA.kvWeightedCost, 0);
  const kvB = rows.reduce((s, r) => s + r.treatmentB.kvWeightedCost, 0);
  const compactions = rows.reduce((s, r) => s + r.treatmentB.compactionCount, 0);
  const reviewCalls = rows.reduce((s, r) => s + (r.treatmentB.auxUsage?.reviewCalls ?? 0), 0);
  const summaryCalls = rows.reduce((s, r) => s + (r.treatmentB.auxUsage?.summaryCalls ?? 0), 0);

  return {
    count: n,
    meanScoreA: Number((meanScoreA * 100).toFixed(1)),
    meanScoreB: Number((meanScoreB * 100).toFixed(1)),
    deltaScore: Number(((meanScoreB - meanScoreA) * 100).toFixed(1)),
    passRateA: Number(((passA / n) * 100).toFixed(1)),
    passRateB: Number(((passB / n) * 100).toFixed(1)),
    passCountA: passA,
    passCountB: passB,
    finalSurfaceReductionPct: finalTokA > 0 ? Number((((finalTokA - finalTokB) / finalTokA) * 100).toFixed(1)) : 0,
    netCumSavingsPct: cumA > 0 ? Number((((cumA - cumBWithAux) / cumA) * 100).toFixed(1)) : 0,
    kvCostSavingsPct: kvA > 0 ? Number((((kvA - kvB) / kvA) * 100).toFixed(1)) : 0,
    compactions,
    reviewCalls,
    summaryCalls,
    finalTokA,
    finalTokB,
    cumA,
    cumBWithAux,
    kvA,
    kvB,
  };
}

function renderMarkdownReport(results, meta) {
  const suites = ['longmemeval', 'locomo', 'mrcr', 'ruler'];
  const overall = summarizeGroup(results);

  const lines = [
    `# dsh-autocompact@0.2.1 公开注意力 & 长对话记忆基准 A/B 压测报告`,
    '',
    `- **模型与端点**：\`${MODEL}\` (\`${API_BASE}\`)`,
    `- **样本规模**：**${results.length} 题**（LongMemEval-S + LoCoMo-10 + OpenAI MRCR + NVIDIA RULER）`,
    `- **对照组 A**：\`raw-uncompacted\`（原始多轮历史原样输入，1M 窗口无截断）`,
    `- **实验组 B**：\`dsh-autocompact@0.2.1\`（\`epoch-memory-compactor@3.0.0\`：纯主模型新消息审查 + 压力压缩 + 跨纪元记忆账本 + RTK 剪枝）`,
    `- **生成时间**：${meta.generatedAt}`,
    '',
    '## 1. 总览与分基准对比',
    '',
    '| 基准 | 题数 | A 均分 (Raw) | B 均分 (Compact) | Δ 均分 | A 通过率 | B 通过率 | 最终上下文缩减 | 累计净省 Token (含 Aux) | KV 加权成本节省 | 触发压缩 / 审查 / 摘要 |',
    '| --- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |',
  ];

  for (const s of suites) {
    const group = results.filter((r) => r.suite === s);
    const st = summarizeGroup(group);
    if (!st) continue;
    const sign = st.deltaScore > 0 ? '+' : '';
    lines.push(
      `| **${s}** | ${st.count} | ${st.meanScoreA}% | ${st.meanScoreB}% | ${sign}${st.deltaScore}% | ${st.passCountA}/${st.count} (${st.passRateA}%) | ${st.passCountB}/${st.count} (${st.passRateB}%) | ${st.finalSurfaceReductionPct}% | ${st.netCumSavingsPct}% | ${st.kvCostSavingsPct}% | ${st.compactions} / ${st.reviewCalls} / ${st.summaryCalls} |`,
    );
  }
  if (overall) {
    const sign = overall.deltaScore > 0 ? '+' : '';
    lines.push(
      `| **TOTAL** | **${overall.count}** | **${overall.meanScoreA}%** | **${overall.meanScoreB}%** | **${sign}${overall.deltaScore}%** | **${overall.passCountA}/${overall.count} (${overall.passRateA}%)** | **${overall.passCountB}/${overall.count} (${overall.passRateB}%)** | **${overall.finalSurfaceReductionPct}%** | **${overall.netCumSavingsPct}%** | **${overall.kvCostSavingsPct}%** | **${overall.compactions} / ${overall.reviewCalls} / ${overall.summaryCalls}** |`,
    );
  }

  lines.push('', '## 2. 按子题型 / 长度档位拆解', '');
  lines.push('| 基准 / 子类 | 题数 | A 均分 | B 均分 | Δ 均分 | 最终上下文缩减 | 累计净省 Token | 压缩次数 |');
  lines.push('| --- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |');
  const bySub = new Map();
  for (const r of results) {
    const key = `${r.suite} / ${r.subtask}`;
    if (!bySub.has(key)) bySub.set(key, []);
    bySub.get(key).push(r);
  }
  for (const [key, group] of bySub.entries()) {
    const st = summarizeGroup(group);
    const sign = st.deltaScore > 0 ? '+' : '';
    lines.push(
      `| ${key} | ${st.count} | ${st.meanScoreA}% | ${st.meanScoreB}% | ${sign}${st.deltaScore}% | ${st.finalSurfaceReductionPct}% | ${st.netCumSavingsPct}% | ${st.compactions} |`,
    );
  }

  const bWins = results.filter((r) => r.gradeB.score > r.gradeA.score + 0.05);
  const aWins = results.filter((r) => r.gradeA.score > r.gradeB.score + 0.05);
  const bothFail = results.filter((r) => !r.gradeA.passed && !r.gradeB.passed);

  lines.push(
    '',
    '## 3. 胜负与失败归因',
    '',
    `- **B 显著反超 A（压缩缓解长上下文注意力衰减 / 干扰）**：**${bWins.length} 题**`,
    `- **A 显著优于 B（压缩引入信息丢失或过早折叠）**：**${aWins.length} 题**`,
    `- **A 与 B 均未通过**：**${bothFail.length} 题**`,
    '',
  );

  if (bWins.length > 0) {
    lines.push('### 3.1 实验组 B 反超案例', '');
    lines.push('| ID | 子类 | A 得分 | B 得分 | 压缩次数 | 最终缩减 | 说明 |');
    lines.push('| --- | --- | :---: | :---: | :---: | :---: | --- |');
    for (const r of bWins) {
      const red = r.controlA.finalSurfaceTokens > 0
        ? `${(((r.controlA.finalSurfaceTokens - r.treatmentB.finalSurfaceTokens) / r.controlA.finalSurfaceTokens) * 100).toFixed(1)}%`
        : '0%';
      lines.push(
        `| \`${r.id}\` | ${r.subtask} | ${(r.gradeA.score * 100).toFixed(0)}% | ${(r.gradeB.score * 100).toFixed(0)}% | ${r.treatmentB.compactionCount} | ${red} | A: ${r.gradeA.detail.replace(/\|/g, '/').slice(0, 80)} / B: ${r.gradeB.detail.replace(/\|/g, '/').slice(0, 80)} |`,
      );
    }
    lines.push('');
  }

  if (aWins.length > 0) {
    lines.push('### 3.2 对照组 A 优于 B（压缩失分归因）', '');
    lines.push('| ID | 子类 | A 得分 | B 得分 | 压缩次数 | 触发来源 | 失分原因 |');
    lines.push('| --- | --- | :---: | :---: | :---: | --- | --- |');
    for (const r of aWins) {
      const trig = Object.entries(r.treatmentB.triggers ?? {})
        .filter(([, v]) => v > 0)
        .map(([k, v]) => `${k}:${v}`)
        .join(', ') || 'none';
      lines.push(
        `| \`${r.id}\` | ${r.subtask} | ${(r.gradeA.score * 100).toFixed(0)}% | ${(r.gradeB.score * 100).toFixed(0)}% | ${r.treatmentB.compactionCount} | ${trig} | ${r.gradeB.detail.replace(/\|/g, '/').slice(0, 120)} |`,
      );
    }
    lines.push('');
  }

  lines.push('### 3.3 逐题明细', '');
  lines.push('| ID | Suite | Subtask | Est.Tok | A Score | B Score | A Final | B Final | Compactions | Aux Calls |');
  lines.push('| --- | --- | --- | ---: | :---: | :---: | ---: | ---: | :---: | :---: |');
  for (const r of results) {
    lines.push(
      `| \`${r.id}\` | ${r.suite} | ${r.subtask} | ${r.estimatedTokens} | ${(r.gradeA.score * 100).toFixed(0)}% | ${(r.gradeB.score * 100).toFixed(0)}% | ${r.controlA.finalSurfaceTokens} | ${r.treatmentB.finalSurfaceTokens} | ${r.treatmentB.compactionCount} | ${r.treatmentB.auxUsage?.calls ?? 0} |`,
    );
  }
  return lines.join('\n') + '\n';
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  fs.mkdirSync(RUNS_DIR, { recursive: true });

  const items = loadItems(opts.suite, opts.limit);
  console.log(`[public-bench] Loaded ${items.length} items (suite=${opts.suite}, concurrency=${opts.concurrency})`);
  if (opts.dryRun) {
    const bySuite = {};
    for (const it of items) bySuite[it.suite] = (bySuite[it.suite] ?? 0) + 1;
    console.log('[public-bench] Dry run breakdown:', JSON.stringify(bySuite));
    return;
  }

  const algoModule = await import(pathToFileURL(path.join(ALGO_DIR, 'index.ts')).href);
  const jsonlPath = path.join(RUNS_DIR, `${opts.runName}-results.jsonl`);
  const reportPath = path.join(RUNS_DIR, `${opts.runName}-report.md`);
  const summaryJsonPath = path.join(RUNS_DIR, `${opts.runName}-summary.json`);

  const completedMap = new Map();
  if (opts.resume && fs.existsSync(jsonlPath)) {
    const lines = fs.readFileSync(jsonlPath, 'utf8').split(/\r?\n/).filter(Boolean);
    for (const line of lines) {
      try {
        const rec = JSON.parse(line);
        if (rec?.id) completedMap.set(rec.id, rec);
      } catch {
        // Ignore partial line
      }
    }
    console.log(`[public-bench] Resuming: ${completedMap.size} items already completed.`);
  } else if (!opts.resume && fs.existsSync(jsonlPath)) {
    fs.unlinkSync(jsonlPath);
  }

  const pending = items.filter((it) => !completedMap.has(it.id));
  let doneCount = completedMap.size;
  let nextIdx = 0;

  const writeLiveOutputs = () => {
    const orderedResults = items.map((it) => completedMap.get(it.id)).filter(Boolean);
    const meta = {
      generatedAt: new Date().toISOString(),
      endpoint: API_BASE,
      model: MODEL,
      totalLoaded: items.length,
      totalCompleted: orderedResults.length,
    };
    const md = renderMarkdownReport(orderedResults, meta);
    fs.writeFileSync(reportPath, md, 'utf8');
    const summary = {
      meta,
      overall: summarizeGroup(orderedResults),
      bySuite: Object.fromEntries(
        ['longmemeval', 'locomo', 'mrcr', 'ruler']
          .map((s) => [s, summarizeGroup(orderedResults.filter((r) => r.suite === s))])
          .filter(([, v]) => v !== null),
      ),
    };
    fs.writeFileSync(summaryJsonPath, JSON.stringify(summary, null, 2), 'utf8');
    return summary;
  };

  async function worker(workerId) {
    while (true) {
      const idx = nextIdx++;
      if (idx >= pending.length) break;
      const item = pending[idx];
      const canonical = itemToTurns(item);
      const tStart = Date.now();
      try {
        const [controlA, treatmentB] = await Promise.all([
          runControlA(item, canonical),
          runTreatmentB(item, canonical, algoModule, opts.verbose),
        ]);
        const [gradeA, gradeB] = await Promise.all([
          gradeOutcome(item, controlA),
          gradeOutcome(item, treatmentB),
        ]);
        const record = {
          id: item.id,
          suite: item.suite,
          subtask: item.subtask,
          estimatedTokens: item.estimatedTokens,
          turnCount: canonical.turns.length,
          contextWindowForCompaction: canonical.contextWindowForCompaction,
          controlA,
          treatmentB,
          gradeA,
          gradeB,
          elapsedMs: Date.now() - tStart,
        };
        completedMap.set(item.id, record);
        fs.appendFileSync(jsonlPath, JSON.stringify(record) + '\n', 'utf8');
        doneCount += 1;
        writeLiveOutputs();
        console.log(
          `[w${workerId}] (${doneCount}/${items.length}) ${item.id} | A=${(gradeA.score * 100).toFixed(0)}% (${controlA.finalSurfaceTokens}t) vs B=${(gradeB.score * 100).toFixed(0)}% (${treatmentB.finalSurfaceTokens}t, comp=${treatmentB.compactionCount}, aux=${treatmentB.auxUsage.calls}) | ${(record.elapsedMs / 1000).toFixed(1)}s`,
        );
      } catch (error) {
        console.error(`[w${workerId}] FAILED ${item.id}:`, error instanceof Error ? error.message : String(error));
      }
    }
  }

  const workers = Array.from({ length: Math.min(opts.concurrency, Math.max(1, pending.length)) }, (_, i) => worker(i + 1));
  await Promise.all(workers);

  const summary = writeLiveOutputs();
  console.log(`\n[public-bench] Complete! Report written to ${reportPath}`);
  console.log(JSON.stringify(summary.overall, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
