import assert from 'node:assert/strict';
import test from 'node:test';
import engine from '../engines/candidate.mjs';
import { compactCandidateToolOutput, extractCandidateEvidence } from '../lib/candidate-context.mjs';
import { computePrefixOverlapTokens } from '../lib/cost.mjs';
import { estimateMessagesTokens } from '../lib/llm.mjs';
import { candidatePagingReason, candidateRecallBudget, selectCandidatePage } from '../lib/candidate-policy.mjs';

const logs = [
  'header',
  ...Array.from({ length: 24 }, (_, i) => `Processing ${i + 1}% of a long transfer that emits a progress update`),
  'WARNING: verifying the destination',
  ...Array(20).fill('Waiting for the requested operation to finish'),
  'completed',
].join('\n');
const pack = (text, other = {}) => compactCandidateToolOutput({ text, toolName: 'bash', archiveId: 'T2', ...other });

test('ingress packs exact repetitions and progress while retaining diagnostics', () => {
  const result = pack(logs);
  assert.ok(result.text.length < logs.length / 2);
  assert.match(result.text, /20 intermediate progress updates omitted/);
  assert.match(result.text, /Previous line repeated 19 more times/);
  assert.match(result.text, /Processing 23%/);
  assert.match(result.text, /WARNING: verifying the destination/);
  assert.match(result.text, /completed\n\[Full tool output archived as T2\.\]/);
});

test('file reads, shell source commands, errors and unique content pass through', () => {
  assert.equal(pack(logs, { toolName: 'read' }), null);
  assert.equal(pack(logs, { toolName: 'read_file' }), null);
  assert.equal(pack(logs, { toolArgs: { command: 'cd /workspace && cat transfer.log' } }), null);
  assert.equal(pack(logs, { toolArgs: { command: 'grep marker src/*' } }), null);
  assert.equal(pack(logs, { isError: true }), null);
  const unique = Array.from({ length: 600 }, (_, i) => `export const setting_${i} = '${i}';`).join('\n');
  assert.equal(pack(unique), null);
});

test('progress packing preserves different items, final states, and restarted counters', () => {
  const stages = Array.from({ length: 24 }, (_, i) => `Processing stage-${i} at 100% with its own independent result`);
  assert.equal(pack(stages.join('\n')), null);
  const run = Array.from({ length: 10 }, (_, i) => `Processing tracked item at ${i * 10}% with its own progress output`);
  const packed = pack([...run, ...run, ...stages].join('\n')).text;
  for (const stage of stages) assert.ok(packed.includes(stage));
  assert.equal(packed.match(/6 intermediate progress updates omitted/g)?.length, 2);
  assert.equal(packed.match(/tracked item at 90%/g)?.length, 2);
});

test('record packing preserves distinct values, column names, ordering and row decoration', () => {
  const rows = Array.from({ length: 26 }, (_, i) =>
    `id=${i} {'equipment_location': 'rack-${i}', 'sample_temperature': ${i}.125, 'active_member_count': ${i * 3}} done`);
  const result = pack(['start', ...rows, 'end'].join('\n'));
  assert.match(result.text, /'equipment_location', 'sample_temperature', 'active_member_count'/);
  let prior = 0;
  for (let i = 0; i < rows.length; i += 1) {
    const at = result.text.indexOf(`id=${i} ['rack-${i}', ${i}.125, ${i * 3}] done`);
    assert.ok(at > prior);
    prior = at;
  }
});

test('directory packing keeps each path reconstructible', () => {
  const directory = '/srv/example/project/generated/bundle/components/';
  const paths = Array.from({ length: 45 }, (_, i) => `${directory}unit-${i}.txt`);
  const result = pack(paths.join('\n'), { toolArgs: { command: 'find /srv/example -type f' } });
  assert.ok(result.text.startsWith(`[Prefix for the next 45 paths: ${directory}]\n`));
  assert.deepEqual(result.text.split('\n').slice(1, 46).map((name) => directory + name), paths);
});

test('recall respects lexical scope, visible lines, IDs and the final character budget', () => {
  const archive = [
    { id: 'T21', aliases: ['P21'], kind: 'tool_output', text: 'Already visible sample\nDevice sample is cyan.' },
    { id: 'H4', kind: 'assistant', text: 'The note contains an independent detail.' },
  ];
  const evidence = extractCandidateEvidence('What color was the device sample?', archive, {
    maxChars: 110, visibleLines: new Set(['Already visible sample']), continuationChars: 0,
  });
  assert.match(evidence, /Device sample is cyan/);
  assert.doesNotMatch(evidence, /Already visible/);
  assert.equal(extractCandidateEvidence('When was the shipment?', archive, { continuationChars: 0 }), '');
  assert.match(extractCandidateEvidence('Show P21.', archive), /Already visible sample/);
  const bounded = extractCandidateEvidence('Continue.', archive, { maxChars: 45 });
  assert.ok(bounded.length <= 45);
});

test('paging retains the hot tail and selects whole tool groups without crossing a protected node', () => {
  const node = (tokens, other = {}) => ({ tokens, safeBefore: true, safeAfter: true, ...other });
  const nodes = [
    node(8_000, { protected: true }),
    node(100_000, { safeAfter: false }),
    node(100_000, { safeBefore: false }),
    node(500, { protected: true }),
    node(90_000, { safeAfter: false }),
    node(90_000, { safeBefore: false }),
    node(70_000), node(30_000),
  ];
  assert.deepEqual(selectCandidatePage(nodes, 'pressure'), { start: 1, end: 3, tokens: 200_000 });
  assert.equal(candidatePagingReason(338_452, false), null);
  assert.equal(candidatePagingReason(479_999, false), null);
  assert.equal(candidatePagingReason(480_000, false), 'pressure');
  assert.equal(candidatePagingReason(125_000, true), 'cache-idle');
  assert.equal(candidateRecallBudget(508_000, 12_000), 0);
});

test('benchmark tool admission leaves the previous API prefix byte-for-byte intact', async () => {
  const session = engine.createSession({ driftLimit: 512_000 });
  const first = await engine.onTurn(session, { kind: 'user', content: 'Inspect the transfer.' });
  const after = await engine.onTurn(session, { kind: 'tool', toolName: 'bash', toolOutput: logs });
  assert.equal(computePrefixOverlapTokens(first, after, estimateMessagesTokens), estimateMessagesTokens(first));
  assert.match(after.at(-1).content, /intermediate progress updates omitted/);
  assert.equal(session.archive[0].text, logs);
  const read = await engine.onTurn(session, { kind: 'tool', toolName: 'read_file', toolOutput: logs });
  assert.equal(read.at(-1).content, logs);
  assert.equal(session.stats.compactions, 0);
});

test('benchmark warm task boundary retires the completed task and preserves its exact evidence', async () => {
  const session = engine.createSession({ driftLimit: 512_000 });
  await engine.onTurn(session, { kind: 'user', content: 'In the previous task, badge assignment was relevant.' });
  const old = `badge = "lavender"\n${'A line of unrelated material here.\n'.repeat(13_400)}`;
  await engine.onTurn(session, { kind: 'assistant', content: old });
  const active = await engine.onTurn(session, { kind: 'user', content: 'Start a distinct task.', taskBoundary: true });
  assert.equal(session.stats.compactions, 1);
  assert.equal(active.at(-1).content, 'Start a distinct task.');
  const { messages, tools } = await engine.prepareInference(session, 'What was the badge assignment?');
  assert.match(messages.at(-1).content, /badge = "lavender"/);
  assert.deepEqual(tools, []);
  assert.ok(session.archive[0].text.includes(old));
});

test('benchmark keeps ordinary warm history and trims older messages after a busy cache expiry', async () => {
  const session = engine.createSession({ driftLimit: 512_000 });
  for (let i = 0; i < 75; i += 1) {
    await engine.onTurn(session, { kind: 'user', content: `Message ${i}.\n${'An original detail in the log.\n'.repeat(92)}` });
  }
  const cached = await engine.onTurn(session, { kind: 'user', content: 'Another task.', taskBoundary: true });
  assert.equal(session.stats.compactions, 0);
  const expired = await engine.onTurn(session, {
    kind: 'user', content: 'A task after an idle interval.', taskBoundary: true, ttlExpiredBeforeStep: true,
  });
  assert.equal(session.stats.compactions, 1);
  assert.ok(estimateMessagesTokens(expired) >= estimateMessagesTokens(cached) * 0.55);
  assert.ok(estimateMessagesTokens(expired) < estimateMessagesTokens(cached) * 0.8);
});

test('benchmark pins complete tool exchanges and guards for a pending large query', async () => {
  const session = engine.createSession({ driftLimit: 90_000 });
  await engine.onTurn(session, { kind: 'user', content: 'Inspect the repository.' });
  const large = 'Source code body with original line breaks.\n'.repeat(4_000);
  await engine.onTurn(session, { kind: 'tool', toolName: 'read', toolOutput: large });
  const { messages } = await engine.prepareInference(session, 'Upcoming question.\n'.repeat(4_000));
  assert.ok(estimateMessagesTokens(messages) < 90_000);
  assert.equal(messages.some((m) => m.tool_calls), messages.some((m) => m.role === 'tool'));
});
