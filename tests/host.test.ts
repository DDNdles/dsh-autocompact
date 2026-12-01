import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { estimateTextTokens } from '../src/algorithm/contracts.js';
import { apply } from '../src/host/index.js';

function createMockHostContext() {
  const listeners = new Map<string, Array<(...args: any[]) => any>>();
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const promptSections: any[] = [];
  let rpcHandler: any = null;
  const cleanups: Array<() => void> = [];

  const ctx: any = {
    logger: { info() {}, warn() {}, error() {} },
    effect(fn: () => any) {
      const cleanup = fn();
      if (typeof cleanup === 'function') cleanups.push(cleanup);
      return cleanup;
    },
    on(event: string, fn: (...args: any[]) => any) {
      const list = listeners.get(event) ?? [];
      list.push(fn);
      listeners.set(event, list);
      return () => {};
    },
    plugin(ctor: any, arg: any) {
      if (ctor?.name === 'AutocompactCompactionEngine') {
        new ctor(ctx, arg);
      } else {
        rpcHandler = arg;
      }
    },
    tools: {
      register(def: any) {
        if (!def.output || typeof def.output !== 'object' || typeof def.output.render !== 'function' || !def.output.schema) {
          throw new Error(`tool "${def.name}" must declare output { schema, render, presentationMeta? }`);
        }
        tools.set(def.name, def);
        return () => tools.delete(def.name);
      },
    },
    commands: {
      register(def: any) {
        commands.set(def.name, def);
        return () => commands.delete(def.name);
      },
    },
    systemPrompt: {
      getSectionOrder: () => 80,
      section(def: any) {
        promptSections.push(def);
        return () => {};
      },
    },
    sessions: {
      async flush() {},
    },
    tokenMeter: {
      estimateMessage(msg: any) {
        const text = (msg?.content ?? []).map((b: any) => b.text ?? JSON.stringify(b)).join('\n');
        return estimateTextTokens(text);
      },
      measure(session: any) {
        const nodes = (session?.surface?.nodes ?? []).map((seq: number) => {
          const ev = session.eventAt(seq);
          const msg = session.deriveEventMessage(ev);
          const tokens = ctx.tokenMeter.estimateMessage(msg);
          return { seq, tokens, heuristicTokens: tokens };
        });
        const surfaceTokens = nodes.reduce((s: number, n: any) => s + n.tokens, 0);
        return { nodes, surfaceTokens, totalTokens: surfaceTokens + 120 };
      },
      contextPressure() {
        return { contextWindow: 32000 };
      },
    },
    llm: {
      async resolveModelInfo() {
        return { context: { contextWindow: 32000 } };
      },
      async *stream() {
        yield { type: 'text-delta', text: 'Summary checkpoint text.' };
        yield { type: 'usage', usage: { inputTokens: 100, outputTokens: 20 } };
        yield { type: 'finish', kind: 'stop' };
      },
    },
  };

  return {
    ctx,
    listeners,
    tools,
    commands,
    promptSections,
    getRpcHandler: () => rpcHandler,
    dispose: () => cleanups.forEach((fn) => fn()),
  };
}

describe('dsh-autocompact host plugin', () => {
  it('registers hooks, command, system prompt section, and RPC endpoints cleanly', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dac-host-'));
    const host = createMockHostContext();
    try {
      await apply(host.ctx, { dataDir: dir });

      expect(host.commands.has('compact')).toBe(true);
      expect(host.commands.has('autocompact')).toBe(false);
      expect(typeof host.ctx.compaction?.compactNow).toBe('function');
      expect(typeof host.ctx.compaction?.compactIfNeeded).toBe('function');
      expect(typeof host.ctx.compaction?.compactRegion).toBe('function');
      expect(host.tools.has('compact_context')).toBe(true);
      const compactTool = host.tools.get('compact_context');
      expect(compactTool.output?.schema?.type).toBe('object');
      expect(compactTool.output.render({}, { ok: true, message: 'Span compacted', applied: 1, directTokensReduced: 900 })).toEqual([
        { type: 'text', text: 'Span compacted | applied=1 | reduced=900 tokens' },
      ]);
      expect(host.promptSections.length).toBe(1);
      expect(host.listeners.has('agent/pre-step')).toBe(true);
      expect(host.listeners.has('agent/request-error')).toBe(true);
      expect(host.listeners.has('session/event')).toBe(true);

      const rpc = host.getRpcHandler();
      expect(typeof rpc).toBe('function');

      const statsRes = await rpc('getSessionStats', { sessionId: 's1' }, new AbortController().signal);
      expect(statsRes.ok).toBe(true);
      expect(statsRes.value.session.netTokensSaved).toBe(0);
      expect(statsRes.value.settings.enabled).toBe(true);

      const globalRes = await rpc('getGlobalStats', {}, new AbortController().signal);
      expect(globalRes.ok).toBe(true);
      expect(globalRes.value.global.totalNetTokensSaved).toBe(0);

      const updRes = await rpc(
        'updateSettings',
        { patch: { mode: 'aggressive', showSavingsPill: false } },
        new AbortController().signal,
      );
      expect(updRes.ok).toBe(true);
      expect(updRes.value.mode).toBe('aggressive');
      expect(updRes.value.showSavingsPill).toBe(false);

      const compactCmd = await host.commands.get('compact').handler({
        rawInput: 'keep auth decisions',
        agent: {
          session: {
            id: 's1',
            seq: 0,
            surface: { nodes: [] },
            eventAt: () => undefined,
            deriveEventMessage: () => undefined,
          },
        },
        signal: new AbortController().signal,
      });
      expect(compactCmd.kind).toBe('success');
      expect(compactCmd.text).toContain('No compactable history yet');

      const patchYml = await fs.readFile(path.resolve(process.cwd(), 'cordis.patch.yml'), 'utf8');
      expect(patchYml).toContain('id: compaction-basic');
      expect(patchYml).toContain('id: tool-result-pruner');
      expect(patchYml).toContain('id: command-compact');
    } finally {
      host.dispose();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('hydrates historical compaction and prune savings when resuming a pre-compacted session', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dac-host-hydrate-'));
    const host = createMockHostContext();
    try {
      await apply(host.ctx, { dataDir: dir });

      const events: any[] = [
        { seq: 0, type: 'compaction/prune', time: 1000, data: { shadowedTokenCount: 4000 } },
        {
          seq: 1,
          type: 'tool/result',
          time: 1001,
          surfaceOp: { op: 'replace', startSeq: 0, endSeq: 0 },
          data: { message: { role: 'tool', content: [{ type: 'text', text: '[pruned 100 noisy lines]' }] } },
        },
        {
          seq: 2,
          type: 'assistant/message',
          time: 1002,
          data: { usage: { inputTokens: 1000, cacheReadTokens: 9000, cacheWriteTokens: 0 } },
        },
        {
          seq: 3,
          type: 'compaction/summary',
          time: 2000,
          data: {
            shadowedTokenCount: 50000,
            usage: { inputTokens: 1500, cacheReadTokens: 500, outputTokens: 200 },
          },
        },
        {
          seq: 4,
          type: 'user/message',
          time: 2001,
          surfaceOp: { op: 'replace', startSeq: 0, endSeq: 2 },
          data: { role: 'user', content: [{ type: 'text', text: 'Short checkpoint summary.' }] },
        },
        {
          seq: 5,
          type: 'assistant/message',
          time: 2002,
          data: { usage: { inputTokens: 2000, cacheReadTokens: 8000, cacheWriteTokens: 0 } },
        },
      ];
      const resumedSession: any = {
        id: 'sess-resumed',
        seq: events.length,
        surface: { nodes: [4] },
        eventAt: (seq: number) => events[seq],
        deriveEventMessage: (ev: any) => ev.data?.message ?? ev.data,
      };

      for (const listener of host.listeners.get('agent/created') ?? []) {
        listener({ agent: { session: resumedSession } });
      }

      const rpc = host.getRpcHandler();
      const statsRes = await rpc('getSessionStats', { sessionId: 'sess-resumed' }, new AbortController().signal);
      expect(statsRes.ok).toBe(true);
      expect(statsRes.value.session.pruneCount).toBe(1);
      expect(statsRes.value.session.compactionCount).toBe(1);
      expect(statsRes.value.session.directTokensReduced).toBeGreaterThan(50000);
      expect(statsRes.value.session.cumulativeInputTokensSaved).toBeGreaterThan(50000);
      expect(statsRes.value.session.observedInputTokens).toBe(20000);
      expect(statsRes.value.session.auxTokensSpent).toBe(2200);
      expect(statsRes.value.session.netTokensSaved).toBeGreaterThan(48000);
    } finally {
      host.dispose();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
