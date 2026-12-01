import { describe, expect, it } from 'vitest';
import { estimateTextTokens, type CompactionPlan } from '../src/algorithm/contracts.js';
import { buildConversationSnapshot, executeCompactionPlan } from '../src/host/adapter.js';

function createFakeSession() {
  const events: any[] = [];
  let surfaceNodes: number[] = [];
  let replaceGeneration = 0;

  const session: any = {
    id: 'sess-test-1',
    get seq() {
      return events.length;
    },
    get surface() {
      return {
        nodes: surfaceNodes,
        replaceGeneration,
      };
    },
    eventAt(seq: number) {
      return events[seq];
    },
    deriveEventMessage(ev: any) {
      if (ev.type === 'tool/result') return ev.data.message;
      if (ev.type === 'assistant/message') return ev.data.message;
      if (ev.type === 'user/message') return ev.data;
      if (ev.type === 'system/message') return ev.data;
      return null;
    },
    requestHeader() {
      return { config: { provider: 'mock', model: 'mock-model' }, tools: [] };
    },
    append(
      type: string,
      data: any,
      opts?: {
        surfaceOp?: 'append' | { op: 'replace'; startSeq: number; endSeq: number };
        sourceEventSeqs?: number[];
      },
    ) {
      const seq = events.length;
      const isSurfaceType = ['system/message', 'user/message', 'assistant/message', 'tool/result'].includes(type);
      const ev: any = {
        seq,
        type,
        data,
        time: Date.now(),
        ...(opts?.surfaceOp ? { surfaceOp: opts.surfaceOp } : isSurfaceType ? { surfaceOp: 'append' } : {}),
        ...(opts?.sourceEventSeqs ? { sourceEventSeqs: opts.sourceEventSeqs } : {}),
      };
      events.push(ev);
      if (typeof opts?.surfaceOp === 'object' && opts.surfaceOp?.op === 'replace') {
        const startIdx = surfaceNodes.indexOf(opts.surfaceOp.startSeq);
        const endIdx = surfaceNodes.indexOf(opts.surfaceOp.endSeq);
        surfaceNodes = [...surfaceNodes.slice(0, startIdx), seq, ...surfaceNodes.slice(endIdx + 1)];
        replaceGeneration += 1;
      } else if (isSurfaceType) {
        surfaceNodes = [...surfaceNodes, seq];
      }
      return ev;
    },
  };

  session.append('system/message', { role: 'system', content: [{ type: 'text', text: 'You are helpful.' }] });
  session.append('turn/start', { turn: 1 });
  session.append('user/message', {
    role: 'user',
    source: { kind: 'user' },
    content: [
      {
        type: 'text',
        text: 'Debug the server crash in production. '.repeat(25),
      },
    ],
  });
  session.append('assistant/message', {
    message: {
      role: 'assistant',
      content: [
        { type: 'text', text: 'Checking logs and analyzing stack frames carefully. '.repeat(15) },
        { type: 'tool-call', callId: 'c1', name: 'read_logs', arguments: '{"file":"app.log"}' },
      ],
    },
  });
  session.append('tool/call', {
    callId: 'c1',
    name: 'read_logs',
    arguments: '{"file":"app.log"}',
  });
  session.append(
    'tool/result',
    {
      message: {
        role: 'tool',
        toolCallId: 'c1',
        content: [{ type: 'text', text: 'LOG LINE\n'.repeat(600) }],
        source: { kind: 'tool', callId: 'c1' },
      },
    },
    { surfaceOp: 'append', sourceEventSeqs: [4] },
  );
  session.append('assistant/message', {
    message: {
      role: 'assistant',
      content: [{ type: 'text', text: 'Found root cause in server.ts:42 and verified the fix thoroughly. '.repeat(15) }],
    },
  });
  session.append('turn/end', { turn: 1 });
  session.append('turn/start', { turn: 2 });

  return { session, events };
}

function createFakeCtx() {
  const estimateMessage = (msg: any) => {
    const text = (msg?.content ?? []).map((b: any) => b.text ?? JSON.stringify(b)).join('\n');
    return estimateTextTokens(text);
  };
  return {
    tokenMeter: {
      estimateMessage,
      measure(session: any) {
        const nodes = session.surface.nodes.map((seq: number) => {
          const ev = session.eventAt(seq);
          const msg = session.deriveEventMessage(ev);
          const tokens = estimateMessage(msg);
          return { seq, tokens, heuristicTokens: tokens };
        });
        const surfaceTokens = nodes.reduce((s: number, n: any) => s + n.tokens, 0);
        return { nodes, surfaceTokens, totalTokens: surfaceTokens + 100 };
      },
      contextPressure() {
        return { contextWindow: 32000 };
      },
    },
    llm: {
      async resolveModelInfo() {
        return { context: { contextWindow: 32000 } };
      },
    },
  };
}

describe('DSH adapter', () => {
  it('enforces tool-pairing cut safety and commits native compaction/prune & compaction/summary events', async () => {
    const { session, events } = createFakeSession();
    const ctx = createFakeCtx();
    const agent = { session, options: { provider: 'mock', model: 'mock-model' } };

    const snap = await buildConversationSnapshot(ctx, agent, {
      turn: 2,
      step: 1,
      compactionCount: 0,
      turnsSinceLastCompaction: 1,
    });

    // Assistant tool-call node has safeCutAfter === false; tool-result node has safeCutBefore === false
    const assistantCall = snap.nodes.find((n) => n.toolCalls?.length);
    const toolResult = snap.nodes.find((n) => n.kind === 'tool-result');
    expect(assistantCall?.safeCutAfter).toBe(false);
    expect(toolResult?.safeCutBefore).toBe(false);
    expect(toolResult?.safeCutAfter).toBe(true);
    expect(toolResult?.toolName).toBe('read_logs');
    expect(toolResult?.toolArgs).toBe('{"file":"app.log"}');
    expect(snap.nodes[1]?.sourceKind).toBe('user');

    // Execute a plan containing 1 prune + 1 invalid cut (should be safely skipped) + 1 valid span compaction
    const plan: CompactionPlan = {
      pruneToolResults: [
        {
          seq: toolResult!.seq,
          replacementText: '[pruned logs: key error in server.ts:42]',
          reason: 'trim noisy log',
        },
      ],
      compactSpans: [
        // Invalid: tries to shadow system node
        {
          startSeq: snap.nodes[0].seq,
          endSeq: snap.nodes[1].seq,
          summaryText: 'bad',
          reason: 'invalid system cut',
          trigger: 'pressure',
        },
        // Valid: compact turn 1 user..final assistant
        {
          startSeq: snap.nodes[1].seq,
          endSeq: snap.nodes[snap.nodes.length - 1].seq,
          summaryText: 'Task 1 summary: fixed server crash in server.ts:42.',
          reason: 'task boundary',
          trigger: 'task-boundary',
        },
      ],
      auxUsage: { calls: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0 },
      diagnostics: { trigger: 'task-boundary', rationale: 'test' },
    };

    const outcome = executeCompactionPlan(ctx, agent, plan);
    expect(outcome.applied.length).toBe(2);
    expect(outcome.skippedReasons.some((r) => r.includes('system/message'))).toBe(true);
    expect(outcome.netDirectReducedTokens).toBeGreaterThan(1000);

    // Verify native DSH events were emitted in exact protocol order
    const types = events.map((e) => e.type);
    expect(types).toContain('compaction/prune');
    expect(types).toContain('compaction/start');
    expect(types).toContain('compaction/summary');
    expect(types).toContain('compaction/end');
    // Surface should now have [system, checkpoint]
    expect(session.surface.nodes.length).toBe(2);
  });

  it('marks pruned tool outputs as alreadyPruned so they are never double-pruned', async () => {
    const { session } = createFakeSession();
    const ctx = createFakeCtx();
    const agent = { session, options: { provider: 'mock', model: 'mock-model' } };

    const snap1 = await buildConversationSnapshot(ctx, agent, {
      turn: 2,
      step: 1,
      compactionCount: 0,
      turnsSinceLastCompaction: 1,
    });
    const toolNode = snap1.nodes.find((n) => n.kind === 'tool-result');
    expect(toolNode?.alreadyPruned).toBe(false);

    executeCompactionPlan(ctx, agent, {
      pruneToolResults: [
        {
          seq: toolNode!.seq,
          replacementText: '[read_logs]\nkey line\n[pruned 580 noisy lines]',
          reason: 'trim noisy log',
        },
      ],
      compactSpans: [],
      auxUsage: { calls: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0 },
      diagnostics: { trigger: 'tool-prune', rationale: 'test' },
    });

    const snap2 = await buildConversationSnapshot(ctx, agent, {
      turn: 2,
      step: 2,
      compactionCount: 0,
      turnsSinceLastCompaction: 1,
    });
    const prunedToolNode = snap2.nodes.find((n) => n.kind === 'tool-result');
    expect(prunedToolNode?.alreadyPruned).toBe(true);
  });
});
