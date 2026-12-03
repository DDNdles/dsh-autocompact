import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createAssistantMessage, createSystemMessage, createToolResultMessage, createUserMessage,
} from '@deepseek-ai/dsh-llm';
import { Session, SessionId } from '@deepseek-ai/dsh-session';
import { apply } from '../dsh-plugin/index.mjs';
import { applyCandidate } from '../dsh-plugin/candidate.mjs';

const append = { surfaceOp: 'append' };
const modelSelection = { provider: 'provider', model: 'model' };
const text = (value) => [{ type: 'text', text: value }];
const user = (value) => createUserMessage({ source: { kind: 'user' }, content: text(value) });
const noisy = `startup\n${Array(120).fill('Waiting with all services still healthy').join('\n')}\nRecovery status is amber.`;
const price = (message) => (message?.content ?? []).reduce((sum, block) =>
  sum + Math.ceil((block.text ?? block.arguments ?? '').length / 3.6), 8);

function makeContext() {
  const listeners = new Map();
  const tools = new Map();
  const tokenMeter = {
    measure(session) {
      const nodes = [...session.surface.nodes].map((seq) => ({
        seq, heuristicTokens: price(session.deriveEventMessage(session.eventAt(seq))),
      }));
      return { nodes, surfaceTokens: nodes.reduce((sum, node) => sum + node.heuristicTokens, 0) };
    },
    estimateMessage: price,
  };
  return {
    ctx: { tokenMeter, on: (event, fn) => listeners.set(event, fn),
      effect: (register) => register(), tools: { register: (tool) => tools.set(tool.name, tool) } },
    tools,
    step(session, turn, step, messages = [], next = async () => ({ kind: 'enter', messages })) {
      return listeners.get('agent/pre-step')({ agent: { session }, turn, step, messages, modelSelection }, next);
    },
  };
}

const sessionFor = (id) => Session.create(SessionId(id));
const surface = (session) => [...session.surface.nodes].map((seq) => session.deriveEventMessage(session.eventAt(seq)));

function toolStep(session, { turn = 1, step = 1, results, usage, reasoning = '' }) {
  session.append('step/start', { turn, step });
  const tools = results.map(({ name, command = 'test' }, i) => ({
    type: 'tool-call', id: `call_${turn}_${step}_${i}`, name, arguments: JSON.stringify({ command }),
  }));
  const content = reasoning ? [{ type: 'reasoning', text: reasoning }, ...tools] : tools;
  const message = createAssistantMessage({ source: modelSelection, content });
  session.append('assistant/message', { turn, step, message, stream: [], ...(usage ? { usage } : {}) }, append);
  return tools.map((call, i) => {
    session.append('tool/call', { turn, step, callId: call.id, name: call.name, arguments: call.arguments });
    return session.append('tool/result', {
      turn, step, message: createToolResultMessage({
        callId: call.id, isError: Boolean(results[i].isError), content: results[i].content ?? text(results[i].text),
      }),
    }, append);
  });
}

test('DSH ingress only replaces unread tool-role messages and keeps raw events, IDs, and the requested prefix', async () => {
  const harness = makeContext();
  const trace = [];
  applyCandidate(harness.ctx, (event) => trace.push(event), () => null);
  const session = sessionFor('ingress');
  session.append('turn/start', { turn: 1 });
  session.append('user/message', user('Inspect status.'), append);
  const [shell, read, failure, mixed] = toolStep(session, { results: [
    { name: 'bash', text: noisy },
    { name: 'read', text: noisy },
    { name: 'bash', text: noisy, isError: true },
    { name: 'bash', content: [...text(noisy), ...text('second block')] },
  ] });
  const previousPrompt = surface(session).slice(0, 2);
  const result = await harness.step(session, 1, 2);
  const current = surface(session);
  assert.deepEqual(current.slice(0, 2), previousPrompt);
  assert.deepEqual(result, { kind: 'enter', messages: [] });
  assert.equal(current[2].role, 'tool');
  assert.equal(current[2].id, shell.data.message.id);
  assert.equal(current[2].toolCallId, shell.data.message.toolCallId);
  assert.match(current[2].content[0].text, /Full tool output archived/);
  assert.deepEqual(current.slice(3), [read.data.message, failure.data.message, mixed.data.message]);
  assert.equal(session.eventAt(shell.seq).data.message.content[0].text, noisy);
  assert.equal(trace.filter((event) => event.event === 'cand_tool_excerpt').length, 1);
  assert.equal(trace.filter((event) => event.event === 'cand_extractive_recall').length, 0);
  await harness.step(session, 1, 2);
  assert.equal(trace.filter((event) => event.event === 'cand_tool_excerpt').length, 1);
  assert.equal(trace.filter((event) => event.event === 'plugin_error').length, 0);
});

test('DSH archive survives reload and does not leak to another Session with the same sequence numbers', async () => {
  const first = makeContext();
  applyCandidate(first.ctx, () => {}, () => null);
  const parent = sessionFor('parent');
  parent.append('turn/start', { turn: 1 });
  parent.append('user/message', user('Check the process.'), append);
  const [saved] = toolStep(parent, { results: [{ name: 'bash', text: noisy }] });
  await first.step(parent, 1, 2);
  const resumed = Session.create(parent.id, parent.snapshotEvents());
  const child = sessionFor('child');
  child.append('turn/start', { turn: 1 });
  child.append('user/message', user('Check an independent process.'), append);
  toolStep(child, { results: [{ name: 'bash', text: noisy.replace('amber', 'teal') }] });
  const harness = makeContext();
  const trace = [];
  applyCandidate(harness.ctx, (event) => trace.push(event), () => null);
  await harness.step(child, 1, 2);

  const requested = user(`Please show archive T${saved.seq}.`);
  const accepted = await harness.step(resumed, 2, 1, [requested]);
  assert.equal(accepted.messages.at(-1), requested);
  assert.equal(accepted.messages[0].source.form, 'recall');
  assert.match(accepted.messages[0].content[0].text, /status is amber/);
  assert.doesNotMatch(accepted.messages[0].content[0].text, /teal/);
  assert.equal(trace.filter((event) => event.sessionId === 'parent' && event.event === 'cand_archive_restore').length, 1);
  const other = await harness.step(child, 2, 1, [requested]);
  assert.match(other.messages[0].content[0].text, /status is teal/);
  const unrelated = await harness.step(resumed, 2, 1, [user('What time is it?')]);
  assert.equal(unrelated.messages.length, 1);
  assert.equal((await harness.step(resumed, 2, 2, [requested])).messages.length, 1);
});

test('DSH does not pre-ingest resume history and delegates if the proposed step was rejected', async () => {
  const harness = makeContext();
  applyCandidate(harness.ctx, () => {}, () => null);
  const session = sessionFor('offline-history');
  session.append('turn/start', { turn: 1 });
  toolStep(session, { results: [{ name: 'bash', text: noisy }] });
  const resumed = Session.create(session.id, session.snapshotEvents());
  const unchanged = surface(resumed);
  await harness.step(resumed, 1, 2);
  assert.deepEqual(surface(resumed), unchanged);
  const rejected = await harness.step(session, 1, 2, [], async () => ({ kind: 'reject' }));
  assert.deepEqual(rejected, { kind: 'reject' });
  assert.equal(surface(session).at(-1).content[0].text, noisy);
});

test('DSH archive tool pages original text in the caller session without changing the requested prefix', async () => {
  const harness = makeContext();
  applyCandidate(harness.ctx, () => {}, () => null);
  const session = sessionFor('recall-tool');
  const body = `${noisy}\n${noisy}`;
  const [saved] = toolStep(session, { results: [{ name: 'bash', text: body }] });
  await harness.step(session, 1, 2);
  const before = surface(session);
  const tool = harness.tools.get('read_candidate_archive');
  const id = `T${saved.seq}`;
  const first = await tool.execute({ id }, { agent: { session } });
  assert.equal(first.text, `${body.slice(0, 6_000)}\n[Continue ${id} at offset 6000.]`);
  const second = await tool.execute({ id, offset: 6_000 }, { agent: { session } });
  assert.equal(second.text, body.slice(6_000));
  const other = await tool.execute({ id }, { agent: { session: sessionFor('another-caller') } });
  assert.match(other.text, /unavailable in this session/);
  assert.deepEqual(surface(session), before);
});

test('DSH marks only a visible, identical result from the same invocation', async () => {
  const harness = makeContext();
  applyCandidate(harness.ctx, () => {}, () => null);
  const session = sessionFor('repeat');
  session.append('turn/start', { turn: 1 });
  const unique = Array.from({ length: 40 }, (_, i) => `Project entry ${i} with its unique value ${i * 17}`).join('\n');
  toolStep(session, { results: [{ name: 'bash', command: 'list-items', text: unique }] });
  await harness.step(session, 1, 2);
  toolStep(session, { step: 2, results: [{ name: 'bash', command: 'list-items', text: unique }] });
  await harness.step(session, 1, 3);
  assert.match(surface(session).at(-1).content[0].text, /identical to the earlier result from step 1/);
  toolStep(session, { step: 3, results: [{ name: 'bash', command: 'list-other-items', text: unique }] });
  await harness.step(session, 1, 4);
  assert.equal(surface(session).at(-1).content[0].text, unique);
});

test('DSH applies the provider-calibrated guard and uses a real atomic checkpoint with balanced tools', async () => {
  const harness = makeContext();
  await apply(harness.ctx);
  const session = sessionFor('guard');
  session.append('turn/start', { turn: 1 });
  session.append('step/start', { turn: 1, step: 1 });
  session.append('system/message', { turn: 1, step: 1, message: createSystemMessage('Global instructions.') }, append);
  const goal = user('Preserve the migration target.');
  session.append('user/message', goal, append);
  const diagnostic = `Migration target is accepted.\n${'Prior command output with explicit context.\n'.repeat(7_000)}`;
  toolStep(session, { step: 2, results: [{ name: 'read', text: diagnostic }] });
  const next = 'Different content.\n'.repeat(7_500);
  toolStep(session, { step: 3, results: [{ name: 'read', text: next }], reasoning: 'Keep the next action.' });
  const last = toolStep(session, {
    step: 4,
    results: [{ name: 'read', text: 'Hot output.' }],
    usage: { inputTokens: 3_000, cacheReadTokens: 469_000, cacheWriteTokens: 1_000, outputTokens: 9_000 },
  });
  await harness.step(session, 1, 5);
  const active = surface(session);
  assert.equal(active[0].content[0].text, 'Global instructions.');
  assert.deepEqual(active[1], goal);
  assert.equal(active.at(-1).id, last[0].data.message.id);
  const checkpoint = active.find((message) => message.content[0]?.text?.startsWith('[ARCHIVED HISTORY'));
  assert.ok(checkpoint);
  assert.match(checkpoint.content[0].text, /Migration target is accepted/);
  const events = session.snapshotEvents();
  const start = events.findIndex((event) => event.type === 'compaction/start');
  assert.deepEqual(events.slice(start, start + 4).map((event) => event.type),
    ['compaction/start', 'compaction/summary', 'user/message', 'compaction/end']);
  const visibleCalls = active.flatMap((message) => message.content.filter((block) => block.type === 'tool-call').map((block) => block.id));
  assert.deepEqual(visibleCalls, active.filter((message) => message.role === 'tool').map((message) => message.toolCallId));
});
