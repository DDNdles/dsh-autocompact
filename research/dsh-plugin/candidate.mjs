import { isCompactCheckpointSource } from '@deepseek-ai/dsh-compaction';
import { createUserMessage, freezeMessage } from '@deepseek-ai/dsh-llm';
import { SessionSeq } from '@deepseek-ai/dsh-session';
import { compactCandidateToolOutput, extractCandidateEvidence, recentCandidateContext } from '../lib/candidate-context.mjs';
import {
  CANDIDATE_CACHE_IDLE_MS,
  CANDIDATE_DRIFT_LIMIT,
  candidatePagingReason,
  candidateRecallBudget,
  estimateCandidateText,
  selectCandidatePage,
} from '../lib/candidate-policy.mjs';

const SOURCE = 'dsh-research-compactor';
const FIXED_REQUEST_TOKENS = 8_192;
const INITIAL_SCALE = 1.45;
const ARCHIVE_CHUNK_CHARS = 6_000;
const CONTINUE = /^\s*(?:(?:please\s+)?(?:continue|go on|resume|carry on)\b|\u7ee7\u7eed|\u63a5\u7740)/iu;

function messageText(message) {
  return message?.content?.filter((block) => block.type === 'text').map((block) => block.text).join('\n') ?? '';
}

function archiveEntry(session, state, seq, alias) {
  const event = session.eventAt(seq);
  if (!event || event.surfaceOp !== 'append') return null;
  const message = session.deriveEventMessage(event);
  if (!message || message.source.kind === SOURCE || isCompactCheckpointSource(message.source)) return null;
  const aliases = alias ? [alias] : [];
  const text = messageText(message);
  if (event.type === 'tool/result') {
    const tool = state.calls.get(message.toolCallId)?.name;
    return text ? { id: `T${seq}`, aliases, kind: `tool_output${tool ? `:${tool}` : ''}`, text } : null;
  }
  const calls = message.content.filter((block) => block.type === 'tool-call')
    .map((block) => `${block.name}(${block.arguments})`).join('\n');
  const content = [calls, text].filter(Boolean).join('\n');
  return content ? { id: `H${seq}`, aliases, kind: message.role, text: content } : null;
}

function scanLog(session, state) {
  let restored = 0;
  const start = state.cursor;
  for (; state.cursor < session.seq; state.cursor += 1) {
    const event = session.eventAt(SessionSeq(state.cursor));
    if (event.type === 'tool/call') {
      state.calls.set(event.data.callId, event.data);
    } else if (event.type === 'assistant/message') {
      for (const block of event.data.message.content) {
        if (block.type === 'tool-call' && !state.calls.has(block.id)) state.calls.set(block.id, block);
      }
      if (event.data.usage?.inputTokens !== undefined) state.lastSample = event;
    }
    if (event.type === 'step/start') state.lastStep = event;
    if (event.type === 'turn/end') state.lastTurnEnd = event;
    if (typeof event.surfaceOp !== 'object') continue;

    const message = session.deriveEventMessage(event);
    if (!message) continue;
    const text = messageText(message);
    const toolId = event.type === 'tool/result' &&
      text.match(/Full tool output archived (?:verbatim )?as ([TP]\d+)\.\]\s*$/)?.[1];
    const checkpointId = event.type === 'user/message' && isCompactCheckpointSource(message.source) &&
      text.match(/^\[ARCHIVED HISTORY (P\d+)\b/)?.[1];
    const alias = toolId || checkpointId;
    if (!alias) continue;
    for (const seq of event.sourceEventSeqs ?? []) {
      const existing = state.archive.get(seq);
      if (existing) {
        if (existing.id !== alias && !existing.aliases.includes(alias)) existing.aliases.push(alias);
        continue;
      }
      const entry = archiveEntry(session, state, seq, alias);
      if (!entry) continue;
      state.archive.set(seq, entry);
      restored += 1;
    }
  }
  return start === 0 && !state.initialized ? restored : 0;
}

function priceMessage(message) {
  return 8 + (message?.content ?? []).reduce((sum, block) => {
    if (block.type === 'image' && !block.offloaded) return sum + 4_096;
    const text = block.type === 'tool-call' ? `${block.name}\n${block.arguments}` : block.text ?? '';
    return sum + estimateCandidateText(text);
  }, 0);
}

function inspect(ctx, session, state, pending, selection) {
  const measurement = ctx.tokenMeter.measure(session);
  const priced = new Map((measurement.nodes ?? []).map((node) => [node.seq, node.heuristicTokens ?? node.tokens]));
  const surface = [...session.surface.nodes];
  const nodes = surface.map((seq) => ({
    seq,
    tokens: priced.get(seq) ?? priceMessage(session.deriveEventMessage(session.eventAt(seq))),
  }));
  const surfaceTokens = nodes.reduce((total, node) => total + node.tokens, 0);
  const header = session.requestHeader();
  if (state.header !== header || state.overhead === undefined) {
    state.header = header;
    state.overhead = Math.max(FIXED_REQUEST_TOKENS, estimateCandidateText(JSON.stringify(header?.tools ?? [])));
  }

  const sample = state.lastSample;
  const route = selection ?? header?.config;
  const routeKey = JSON.stringify([route?.provider, route?.model]);
  if (routeKey !== state.routeKey) {
    state.routeKey = routeKey;
    state.scale = INITIAL_SCALE;
  }
  let scale = state.scale;
  let anchored = 0;
  let measuredPrompt = null;
  if (sample && (!route?.provider ||
      (route.provider === sample.data.message.source.provider && route.model === sample.data.message.source.model))) {
    const usage = sample.data.usage;
    measuredPrompt = usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
    const prefix = nodes.filter(({ seq }) => seq < sample.seq).reduce((sum, node) => sum + node.tokens, 0);
    const changed = surface.some((seq) => {
      if (seq <= sample.seq) return false;
      const op = session.eventAt(seq)?.surfaceOp;
      return typeof op === 'object' && op.startSeq < sample.seq;
    });
    if (!changed && measuredPrompt > 0) {
      if (prefix >= 16_000) {
        state.scale = Math.max(scale, (measuredPrompt - state.overhead) / prefix);
        scale = state.scale;
      }
      anchored = measuredPrompt;
      for (const node of nodes) {
        if (node.seq < sample.seq) continue;
        const message = session.deriveEventMessage(session.eventAt(node.seq));
        anchored += Math.max(scale * node.tokens, priceMessage(message),
          node.seq === sample.seq ? (usage.outputTokens ?? 0) : 0);
      }
    }
  }
  const pendingTokens = pending.reduce((sum, message) => sum + priceMessage(message), 0);
  const promptTokens = Math.ceil(Math.max(anchored, state.overhead + scale * surfaceTokens) + pendingTokens);
  return { nodes, surfaceTokens, promptTokens, measuredPrompt, scale };
}

function packUnreadTools(ctx, session, state, payload, nodes, trace) {
  const lastStep = state.lastStep;
  if (payload.step < 2 || lastStep?.data.turn !== payload.turn || lastStep?.data.step !== payload.step - 1) return false;

  let changed = false;
  const visible = new Set(nodes.map((node) => node.seq));
  for (const node of nodes) {
    if (node.seq <= lastStep.seq || node.seq < session.firstLiveSeq) continue;
    const event = session.eventAt(node.seq);
    if (event.type !== 'tool/result' || event.surfaceOp !== 'append' ||
        event.data.turn !== payload.turn || event.data.step !== payload.step - 1) continue;
    const message = session.deriveEventMessage(event);
    if (message.content.length !== 1 || message.content[0].type !== 'text') continue;
    const call = state.calls.get(message.toolCallId);
    if (!call) continue;
    let toolArgs;
    try {
      toolArgs = JSON.parse(call.arguments);
    } catch {
      continue;
    }
    const text = message.content[0].text;
    const key = `${call.name}\n${call.arguments}`;
    const previous = state.priorResults.get(key);
    const previousId = previous?.text === text && previous.step < event.data.step &&
      previous.turn === event.data.turn && visible.has(previous.seq)
      ? `from step ${previous.step} with the same tool arguments`
      : null;
    const packed = compactCandidateToolOutput({
      toolName: call.name,
      toolArgs,
      text,
      isError: message.isError,
      archiveId: `T${node.seq}`,
      previousId,
    });
    if (!packed) {
      if (text.length >= 1_024 && !message.isError) {
        state.priorResults.set(key, { seq: node.seq, text, turn: event.data.turn, step: event.data.step });
      }
      continue;
    }

    const replacement = freezeMessage({ ...message, content: [{ type: 'text', text: packed.text }] });
    const shadowedTokens = ctx.tokenMeter.estimateMessage(message);
    const replacementTokens = ctx.tokenMeter.estimateMessage(replacement);
    if (replacementTokens >= shadowedTokens) continue;
    session.append([
      ['compaction/prune', {
        shadowedRange: { start: event.seq, end: event.seq },
        shadowedSeqs: [event.seq],
        shadowedTokenCount: shadowedTokens,
      }],
      ['tool/result', { ...event.data, message: replacement }, {
        surfaceOp: { op: 'replace', startSeq: event.seq, endSeq: event.seq },
        sourceEventSeqs: [event.seq],
      }],
    ]);
    changed = true;
    trace({
      event: 'cand_tool_excerpt', seq: event.seq, turn: payload.turn, step: payload.step, toolName: call.name,
      method: packed.method, shadowedTokens, replacementTokens, freed: shadowedTokens - replacementTokens,
    });
  }
  return changed;
}

function pageNodes(session, nodes, scale) {
  const pending = new Set();
  let latestUser = null;
  const result = nodes.map((node) => {
    const message = session.deriveEventMessage(session.eventAt(node.seq));
    const safeBefore = pending.size === 0;
    if (!message) return { ...node, safeBefore, safeAfter: safeBefore, protected: true };
    for (const block of message.content) if (block.type === 'tool-call') pending.add(block.id);
    if (message.role === 'tool') pending.delete(message.toolCallId);
    if (message.source.kind === 'user') latestUser = node.seq;
    return {
      ...node, tokens: Math.ceil(node.tokens * scale), message, safeBefore, safeAfter: pending.size === 0,
      protected: ['system', 'developer'].includes(message.role) ||
        (message.role === 'user' && !['user', SOURCE, 'time-context', 'tool-jobs'].includes(message.source.kind) &&
          !isCompactCheckpointSource(message.source)) ||
        message.content.some((block) => block.type === 'file' || block.type === 'image'),
    };
  });
  const goal = result.find((node) => node.seq === latestUser);
  if (goal) goal.protected = true;
  return { nodes: result, goal: messageText(goal?.message) };
}

function collectVisibleLines(session, nodes) {
  return new Set(nodes.flatMap(({ seq }) =>
    messageText(session.deriveEventMessage(session.eventAt(seq))).split(/\r?\n/).map((line) => line.trim())));
}

function pageHistory(ctx, payload, state, view, cacheCold, query, driftLimit, commit, trace) {
  const { agent, messages, modelSelection } = payload;
  const session = agent.session;
  let reason = candidatePagingReason(view.promptTokens, cacheCold, driftLimit);
  while (reason) {
    const { nodes, goal } = pageNodes(session, view.nodes, view.scale);
    const range = selectCandidatePage(nodes, reason, driftLimit);
    if (!range) break;
    const span = nodes.slice(range.start, range.end);
    const pageId = `P${span[0].seq}`;
    const entries = span.map(({ seq }) => archiveEntry(session, state, seq)).filter(Boolean);
    const evidence = extractCandidateEvidence(query || goal, entries, {
      maxChars: 8_000, maxPassages: 16, continuationChars: 2_500,
    });
    const capsule = [`[ARCHIVED HISTORY ${pageId} | ${span.length} messages]`, evidence].filter(Boolean).join('\n\n');
    const result = commit(ctx, agent, span, capsule);
    if (!result) break;
    trace({ event: 'cand_page', reason, pageId, turn: payload.turn, step: payload.step, ...result });
    scanLog(session, state);
    view = inspect(ctx, session, state, messages, modelSelection);
    cacheCold = false;
    reason = candidatePagingReason(view.promptTokens, cacheCold, driftLimit);
  }
  return view;
}

function recallForQuery(state, session, view, query, driftLimit) {
  const maxChars = candidateRecallBudget(view.promptTokens, 12_000, driftLimit);
  if (!query || !maxChars || !state.archive.size) return '';
  const pages = [...state.archive].sort(([a], [b]) => a - b).map(([, page]) => page);
  const visibleLines = collectVisibleLines(session, view.nodes);
  return extractCandidateEvidence(query, pages, { maxChars, maxPassages: 18, continuationChars: 0, visibleLines }) ||
    (CONTINUE.test(query) && recentCandidateContext(pages.filter((page) => page.kind !== 'tool_output' &&
      !page.kind.startsWith('tool_output:')), Math.min(3_000, maxChars))) || '';
}

export function applyCandidate(ctx, writeTrace, commitColdReplacement) {
  const states = new WeakMap();
  function getState(session) {
    let state = states.get(session);
    if (!state) {
      state = { cursor: 0, calls: new Map(), archive: new Map(), priorResults: new Map() };
      states.set(session, state);
    }
    return state;
  }

  ctx.effect(() => ctx.tools.register({
    name: 'read_candidate_archive',
    description: 'Read original text by archive ID when an archived result or history is needed. Use the returned offset to continue.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: {
        id: { type: 'string', description: 'Archive ID from an earlier message.' },
        offset: { type: 'integer', minimum: 0, description: 'Character offset, starting at 0.' },
      },
    },
    output: {
      schema: { type: 'object', required: ['text'], properties: { text: { type: 'string' } } },
      render: (_args, result) => [{ type: 'text', text: result.text }],
    },
    async execute({ id, offset = 0 }, { agent }) {
      const session = agent.session;
      const state = getState(session);
      scanLog(session, state);
      const requested = id.trim().toUpperCase();
      const pages = [...state.archive.values()].filter((page) => page.id === requested || page.aliases.includes(requested));
      if (!pages.length) return { text: `Archive ${requested} is unavailable in this session.` };
      const archived = pages.length === 1 ? pages[0].text : pages.map((page) => `[${page.id} ${page.kind}]\n${page.text}`).join('\n\n');
      const end = Math.min(offset + ARCHIVE_CHUNK_CHARS, archived.length);
      const excerpt = archived.slice(offset, end);
      writeTrace({ event: 'recall_tool', engine: 'candidate', sessionId: String(session.id), id: requested, offset, chars: excerpt.length });
      const continuation = end < archived.length ? `\n[Continue ${requested} at offset ${end}.]` : '';
      return { text: excerpt + continuation };
    },
  }), 'dsh-research-compactor: read_candidate_archive tool');

  ctx.on('agent/pre-step', async (proposed, next) => {
    const decision = await next();
    const { agent, turn, step, signal, modelSelection } = proposed;
    const session = agent?.session;
    if (!session || signal?.aborted || decision?.kind !== 'enter') return decision;

    const started = Date.now();
    const trace = (event) => writeTrace({ engine: 'candidate', sessionId: String(session.id), ...event });
    const messages = decision.messages ?? [];
    const state = getState(session);
    try {
      const restored = scanLog(session, state);
      state.initialized = true;
      if (restored) trace({ event: 'cand_archive_restore', count: restored });
      const before = inspect(ctx, session, state, messages, modelSelection);
      const changed = packUnreadTools(ctx, session, state, proposed, before.nodes, trace);
      if (changed) scanLog(session, state);
      let view = changed ? inspect(ctx, session, state, messages, modelSelection) : before;
      const query = step === 1 ? messages.filter((message) => message.source.kind === 'user').map(messageText).join('\n') : '';
      const cacheCold = step === 1 && state.lastTurnEnd?.data.turn < turn &&
        started - state.lastTurnEnd.time >= CANDIDATE_CACHE_IDLE_MS;
      const payload = { ...proposed, messages };
      const contextWindow = session.requestContext()?.contextWindow ?? Infinity;
      const driftLimit = Math.min(CANDIDATE_DRIFT_LIMIT, contextWindow);
      view = pageHistory(ctx, payload, state, view, cacheCold, query, driftLimit, commitColdReplacement, trace);
      const evidence = recallForQuery(state, session, view, query, driftLimit);
      const evidenceTokens = estimateCandidateText(evidence);
      if (view.promptTokens + evidenceTokens > driftLimit) {
        trace({ event: 'cand_guard_unresolved', turn, step, estimatedPromptTokens: view.promptTokens, driftLimit });
      }
      trace({
        event: 'pre_step', turn, step, surfaceTokensBefore: before.surfaceTokens, surfaceTokensAfter: view.surfaceTokens,
        estimatedPromptTokens: view.promptTokens + evidenceTokens, lastProviderPromptTokens: view.measuredPrompt,
        archivePages: state.archive.size, syncMs: Date.now() - started,
      });
      if (!evidence) return decision;
      trace({ event: 'cand_extractive_recall', turn, step, chars: evidence.length });
      const recall = createUserMessage({ content: [{ type: 'text', text: evidence }], source: { kind: SOURCE, form: 'recall' } });
      return { ...decision, messages: [recall, ...messages] };
    } catch (error) {
      trace({ event: 'plugin_error', turn, step, message: error instanceof Error ? error.message : String(error) });
      return decision;
    }
  });
}
