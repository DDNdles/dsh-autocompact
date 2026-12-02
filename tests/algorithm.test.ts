import { describe, expect, it } from 'vitest';
import {
  DEFAULT_ALGORITHM_CONFIG,
  createCompactionAlgorithm,
  estimateTextTokens,
  type ConversationSnapshot,
  type LlmClient,
  type SurfaceNode,
} from '../src/algorithm/index.js';
import { extractAndMergeMemory, renderCheckpointSummary } from '../src/algorithm/memory.js';

const MOCK_SUMMARY_LLM: LlmClient = {
  async complete(req) {
    const prompt = req.messages.map((m) => m.content).join('\n');
    const isZh = /Write all summary prose in Chinese/i.test(prompt);
    const pinnedMatch = prompt.match(/RB-9941-KILO/);
    const text = isZh
      ? `## 意图与进展\n保留关键上下文与文件记录${pinnedMatch ? '（RB-9941-KILO）' : ''}。`
      : `## Summary\nCompleted prior work cleanly${pinnedMatch ? ' with rollback_token RB-9941-KILO' : ''}.`;
    return {
      text,
      usage: { inputTokens: 120, outputTokens: 32, cachedTokens: 0 },
    };
  },
};

const FAILING_LLM: LlmClient = {
  async complete() {
    throw new Error('Primary LLM unavailable');
  },
};

function makeNode(
  seq: number,
  role: SurfaceNode['role'],
  kind: SurfaceNode['kind'],
  turn: number,
  text: string,
  extra: Partial<SurfaceNode> = {},
): SurfaceNode {
  return {
    seq,
    role,
    kind,
    turn,
    tokens: estimateTextTokens(text),
    text,
    safeCutBefore: true,
    safeCutAfter: true,
    ...extra,
  };
}

describe('epoch-memory-compactor@3.0.0', () => {
  it('supersedes short numeric values using word/domain boundaries without wiping unrelated numbers', () => {
    const nodes: SurfaceNode[] = [
      makeNode(1, 'system', 'system', 0, 'System prompt'),
      makeNode(
        2,
        'user',
        'user',
        1,
        'Use port `5439` and Stage 3 canary cluster `eu-west-03`.\nInitial max retries is `3`.',
      ),
      makeNode(3, 'user', 'user', 2, 'Correction: increase retries from `3` to `7` with jitter.'),
    ];
    const mem = extractAndMergeMemory(nodes);
    const summary = renderCheckpointSummary(nodes, mem);
    // The new correction line must survive; unrelated line with port 5439 and Stage 3 must NOT be wiped by short value "3"
    expect(summary).toContain('7');
    expect(summary).toContain('5439');
    expect(summary).toContain('eu-west-03');
    expect(summary).not.toContain('Initial max retries is `3`');
  });

  it('preserves newest turns and pinned facts in long 30-turn conversations without tail truncation', () => {
    const nodes: SurfaceNode[] = [makeNode(1, 'system', 'system', 0, 'System')];
    for (let t = 1; t <= 30; t += 1) {
      nodes.push(
        makeNode(
          t * 2,
          'user',
          'user',
          t,
          `Turn ${t}: routine discussion about module_${t} and verifying build step ${t} details. `.repeat(3),
        ),
      );
      nodes.push(
        makeNode(
          t * 2 + 1,
          'assistant',
          'assistant',
          t,
          t === 30
            ? 'Final critical decision: deploy token is `FINAL-TOKEN-T30` on port `9443`.'
            : `Acknowledged turn ${t} update cleanly.`,
        ),
      );
    }
    const mem = extractAndMergeMemory(nodes);
    const summary = renderCheckpointSummary(nodes, mem, { maxChars: 1400 });
    expect(summary.length).toBeLessThanOrEqual(1400);
    expect(summary).toContain('FINAL-TOKEN-T30');
    expect(summary).toContain('9443');
  });

  it('exposes compact_context tool supporting pin, full compaction with focus, hot-tail protection, and lightweight guardrails', async () => {
    const algo = createCompactionAlgorithm();
    expect(algo.name).toBe('epoch-memory-compactor');
    expect(algo.version).toBe('3.0.0');

    const tools = algo.getTools(DEFAULT_ALGORITHM_CONFIG);
    expect(tools.length).toBe(1);
    expect(tools[0].name).toBe('compact_context');
    const propKeys = Object.keys((tools[0].parameters as { properties: Record<string, unknown> }).properties);
    expect(propKeys).not.toContain('startSeq');
    expect(propKeys).not.toContain('endSeq');
    expect(propKeys).toContain('reason');
    expect(propKeys).toContain('focus');

    const shortNodes: SurfaceNode[] = [
      makeNode(1, 'system', 'system', 0, 'System'),
      makeNode(2, 'user', 'user', 1, 'Short chat message'),
      makeNode(3, 'assistant', 'assistant', 1, 'Calling compact_context', {
        toolCalls: [{ callId: 'c-1', name: 'compact_context', arguments: '{}' }],
        safeCutAfter: false,
      }),
    ];
    const shortTotal = shortNodes.reduce((s, n) => s + n.tokens, 0);
    const shortRes = await tools[0].execute(
      { action: 'compact', reason: 'too early' },
      {
        snapshot: {
          sessionId: 's-short',
          turn: 1,
          step: 1,
          nodes: shortNodes,
          systemTokens: shortNodes[0].tokens,
          toolsTokens: 100,
          surfaceTokens: shortTotal,
          totalTokens: shortTotal,
          contextWindow: 32000,
          pressureRatio: shortTotal / 32000,
          compactionCount: 0,
          turnsSinceLastCompaction: 1,
        },
        config: DEFAULT_ALGORITHM_CONFIG,
        llm: FAILING_LLM,
      },
    );
    expect(shortRes.ok).toBe(false);

    const nodes: SurfaceNode[] = [
      makeNode(1, 'system', 'system', 0, 'System'),
      makeNode(2, 'user', 'user', 1, 'Task A detailed specification and logs. '.repeat(260)),
      makeNode(3, 'assistant', 'assistant', 1, 'Completed Task A with token `TK-42`. '.repeat(260)),
      makeNode(4, 'assistant', 'assistant', 2, 'Calling compact_context now.', {
        toolCalls: [{ callId: 'c-2', name: 'compact_context', arguments: '{}' }],
        safeCutAfter: false,
      }),
    ];
    const totalTokens = nodes.reduce((s, n) => s + n.tokens, 0);
    const snapshot: ConversationSnapshot = {
      sessionId: 's-tool',
      turn: 2,
      step: 1,
      nodes,
      systemTokens: nodes[0].tokens,
      toolsTokens: 100,
      surfaceTokens: totalTokens,
      totalTokens,
      contextWindow: 128000,
      pressureRatio: totalTokens / 128000,
      compactionCount: 0,
      turnsSinceLastCompaction: 2,
    };

    const pinRes = await tools[0].execute(
      { action: 'pin', key: 'rollback_token', value: 'RB-9941-KILO', category: 'decisions' },
      { snapshot, config: DEFAULT_ALGORITHM_CONFIG, llm: MOCK_SUMMARY_LLM },
    );
    expect(pinRes.ok).toBe(true);
    expect(pinRes.plan?.memoryState?.promptSection).toContain('RB-9941-KILO');

    const capturedPrompts: string[] = [];
    const focusLlm: LlmClient = {
      async complete(req) {
        capturedPrompts.push(req.messages.map((m) => m.content).join('\n'));
        return MOCK_SUMMARY_LLM.complete(req);
      },
    };
    const compactRes = await tools[0].execute(
      { action: 'compact', reason: 'Subtask A finished', focus: 'Keep rollback_token and TK-42' },
      { snapshot, memory: pinRes.plan?.memoryState, config: DEFAULT_ALGORITHM_CONFIG, llm: focusLlm },
    );
    expect(compactRes.ok).toBe(true);
    expect(compactRes.plan?.compactSpans.length).toBe(1);
    expect(compactRes.plan?.compactSpans[0].startSeq).toBe(2);
    expect(compactRes.plan?.compactSpans[0].endSeq).toBe(3);
    expect(compactRes.plan?.compactSpans[0].summaryText).toContain('RB-9941-KILO');
    expect(compactRes.plan?.auxUsage.calls).toBe(1);
    expect(capturedPrompts[0]).toContain('Keep rollback_token and TK-42');
  });

  it('uses pressure-gated primary-model new-message review with cooldown, immutable checkpoints, and fail-fast semantics', async () => {
    const algo = createCompactionAlgorithm();
    const lowPressureNodes: SurfaceNode[] = [
      makeNode(1, 'system', 'system', 0, 'System'),
      makeNode(2, 'user', 'user', 1, 'Investigate billing migration schema billing_v2 on port 5439. '.repeat(260), {
        sourceKind: 'user',
      }),
      makeNode(3, 'assistant', 'assistant', 1, 'Migration repair verified and tests passed. '.repeat(260)),
      makeNode(4, 'user', 'user', 2, 'Start a completely new task: plan a Kyoto trip.', { sourceKind: 'user' }),
    ];
    const lowTotal = lowPressureNodes.reduce((s, n) => s + n.tokens, 0);
    const lowPlan = await algo.onPreStep({
      snapshot: {
        sessionId: 's-review-low',
        turn: 2,
        step: 1,
        nodes: lowPressureNodes,
        systemTokens: lowPressureNodes[0].tokens,
        toolsTokens: 100,
        surfaceTokens: lowTotal,
        totalTokens: lowTotal,
        contextWindow: 128000,
        pressureRatio: lowTotal / 128000,
        compactionCount: 0,
        turnsSinceLastCompaction: 1,
      },
      incomingUserText: 'Start a completely new task: plan a Kyoto trip.',
      isNewUserTurn: true,
      config: DEFAULT_ALGORITHM_CONFIG,
      llm: FAILING_LLM,
    });
    expect(lowPlan.compactSpans).toEqual([]);
    expect(lowPlan.auxUsage.calls).toBe(0);
    expect(lowPlan.diagnostics.metrics?.taskBoundaryReviewed).toBe(false);

    // Near-pressure conversation with >= 32k unreviewed tokens triggers review and preserves existing checkpoint
    const nodes: SurfaceNode[] = [
      makeNode(1, 'system', 'system', 0, 'System'),
      makeNode(2, 'user', 'compaction-checkpoint', 1, 'Immutable earlier epoch checkpoint.', {
        sourceKind: 'compact-checkpoint',
        tokens: 800,
      }),
      makeNode(3, 'user', 'user', 2, 'Investigate billing migration schema billing_v2 on port 5439. '.repeat(200), {
        sourceKind: 'user',
        tokens: 18000,
      }),
      makeNode(4, 'assistant', 'assistant', 2, 'Migration repair verified and tests passed. '.repeat(200), {
        tokens: 18000,
      }),
      makeNode(5, 'user', 'user', 3, 'Start a completely new task: plan a Kyoto trip.', {
        sourceKind: 'user',
        tokens: 50,
      }),
    ];
    const totalTokens = nodes.reduce((s, n) => s + n.tokens, 0);
    const snapshot: ConversationSnapshot = {
      sessionId: 's-review',
      turn: 3,
      step: 1,
      nodes,
      systemTokens: nodes[0].tokens,
      toolsTokens: 100,
      surfaceTokens: totalTokens,
      totalTokens,
      contextWindow: 50000,
      pressureRatio: totalTokens / 50000,
      compactionCount: 1,
      turnsSinceLastCompaction: 2,
    };

    const continueLlm: LlmClient = {
      async complete(req) {
        expect(req.purpose).toBe('classify');
        return {
          text: JSON.stringify({ compact: false }),
          usage: { inputTokens: 80, outputTokens: 16, cachedTokens: 0 },
        };
      },
    };
    const continuePlan = await algo.onPreStep({
      snapshot,
      incomingUserText: 'Start a completely new task: plan a Kyoto trip.',
      isNewUserTurn: true,
      config: DEFAULT_ALGORITHM_CONFIG,
      llm: continueLlm,
    });
    expect(continuePlan.compactSpans).toEqual([]);
    expect(continuePlan.auxUsage.calls).toBe(1);
    expect(continuePlan.diagnostics.metrics?.taskBoundaryReviewed).toBe(true);
    expect(continuePlan.diagnostics.metrics?.taskBoundary).toBe(false);

    // Cooldown skips re-reviewing immediately on the next turn when little new history arrived
    const cooldownPlan = await algo.onPreStep({
      snapshot: {
        ...snapshot,
        turn: 4,
        nodes: [...nodes, makeNode(6, 'user', 'user', 4, 'Quick follow-up', { sourceKind: 'user' })],
      },
      incomingUserText: 'Quick follow-up',
      isNewUserTurn: true,
      memory: continuePlan.memoryState,
      config: DEFAULT_ALGORITHM_CONFIG,
      llm: FAILING_LLM,
    });
    expect(cooldownPlan.auxUsage.calls).toBe(0);
    expect(cooldownPlan.diagnostics.metrics?.taskBoundaryReviewed).toBe(false);

    const switchLlm: LlmClient = {
      async complete(req) {
        if (req.purpose === 'classify') {
          return {
            text: '```json\n{"compact": true}\n```',
            usage: { inputTokens: 90, outputTokens: 20, cachedTokens: 0 },
          };
        }
        return MOCK_SUMMARY_LLM.complete(req);
      },
    };
    const switchPlan = await algo.onPreStep({
      snapshot,
      incomingUserText: 'Start a completely new task: plan a Kyoto trip.',
      isNewUserTurn: true,
      config: DEFAULT_ALGORITHM_CONFIG,
      llm: switchLlm,
    });
    expect(switchPlan.diagnostics.trigger).toBe('task-boundary');
    expect(switchPlan.compactSpans.length).toBeGreaterThanOrEqual(1);
    // Must compact seq 3..4 in bounded epoch chunks while leaving immutable checkpoint seq 2 and incoming seq 5 untouched
    expect(switchPlan.compactSpans[0].startSeq).toBe(3);
    expect(switchPlan.compactSpans[switchPlan.compactSpans.length - 1].endSeq).toBe(4);
    expect(switchPlan.auxUsage.calls).toBe(1 + switchPlan.compactSpans.length);

    // Fail-fast on malformed reviewer output (no regex fallback)
    const badJsonLlm: LlmClient = {
      async complete() {
        return {
          text: 'not-json',
          usage: { inputTokens: 50, outputTokens: 5, cachedTokens: 0 },
        };
      },
    };
    await expect(
      algo.onPreStep({
        snapshot,
        incomingUserText: 'Start a completely new task: plan a Kyoto trip.',
        isNewUserTurn: true,
        config: DEFAULT_ALGORITHM_CONFIG,
        llm: badJsonLlm,
      }),
    ).rejects.toThrow(/invalid JSON/i);
  });

  it('fails fast without rule-based fallback when main LLM fails during manual compaction', async () => {
    const algo = createCompactionAlgorithm();
    const nodes: SurfaceNode[] = [
      makeNode(1, 'system', 'system', 0, 'System'),
      makeNode(2, 'user', 'user', 1, '请帮我分析一下构建失败的日志详情并记录关键路径。'.repeat(120), { sourceKind: 'user' }),
      makeNode(3, 'assistant', 'assistant', 1, '已定位到报错和临时产物路径，准备下一步修复。'.repeat(120)),
      makeNode(4, 'assistant', 'assistant', 1, '最后一条回答保持在热尾部。'),
    ];
    const totalTokens = nodes.reduce((s, n) => s + n.tokens, 0);
    const snapshot: ConversationSnapshot = {
      sessionId: 's-fail',
      turn: 1,
      step: 2,
      nodes,
      systemTokens: nodes[0].tokens,
      toolsTokens: 100,
      surfaceTokens: totalTokens,
      totalTokens,
      contextWindow: 128000,
      pressureRatio: totalTokens / 128000,
      compactionCount: 0,
      turnsSinceLastCompaction: 1,
    };

    await expect(
      algo.onManualCompact({
        snapshot,
        config: DEFAULT_ALGORITHM_CONFIG,
        llm: FAILING_LLM,
      }),
    ).rejects.toThrow(/Primary/);

    const okPlan = await algo.onManualCompact({
      snapshot,
      config: DEFAULT_ALGORITHM_CONFIG,
      llm: MOCK_SUMMARY_LLM,
    });
    expect(okPlan.compactSpans.length).toBe(1);
    expect(okPlan.compactSpans[0].summaryText).toContain('language="zh"');
    expect(okPlan.auxUsage.calls).toBeGreaterThanOrEqual(1);
  });

  it('preserves read/skill outputs and only prunes the newest cache-stable tool result group', async () => {
    const algo = createCompactionAlgorithm();
    const nodes: SurfaceNode[] = [
      makeNode(1, 'system', 'system', 0, 'System'),
      makeNode(2, 'user', 'user', 1, 'Inspect docs and shell logs', { sourceKind: 'user' }),
      makeNode(3, 'assistant', 'assistant', 1, 'Reading skill and file', {
        toolCalls: [
          { callId: 'c-read', name: 'read', arguments: '{"path":"notes.txt"}' },
          { callId: 'c-skill', name: 'skill', arguments: '{"name":"dsh-doc"}' },
        ],
        safeCutAfter: false,
      }),
      makeNode(4, 'tool', 'tool-result', 1, `<path>notes.txt</path>\n<content>\n1: ${'A'.repeat(4000)}\n</content>`, {
        toolCallId: 'c-read',
        toolName: 'read',
        toolArgs: '{"path":"notes.txt"}',
        safeCutBefore: false,
      }),
      makeNode(5, 'tool', 'tool-result', 1, `| Stage | Pct |\n|---|---|\n${'| impl | 35% |\n'.repeat(250)}`, {
        toolCallId: 'c-skill',
        toolName: 'skill',
        toolArgs: '{"name":"dsh-doc"}',
        safeCutBefore: false,
      }),
    ];
    const totalTokens = nodes.reduce((s, n) => s + n.tokens, 0);
    const plan = await algo.onPreStep({
      snapshot: {
        sessionId: 's-rtk',
        turn: 1,
        step: 2,
        nodes,
        systemTokens: 10,
        toolsTokens: 100,
        surfaceTokens: totalTokens,
        totalTokens,
        contextWindow: 128000,
        pressureRatio: totalTokens / 128000,
        compactionCount: 0,
        turnsSinceLastCompaction: 1,
      },
      incomingUserText: '',
      isNewUserTurn: false,
      config: DEFAULT_ALGORITHM_CONFIG,
      llm: MOCK_SUMMARY_LLM,
    });
    expect(plan.pruneToolResults).toEqual([]);
  });

  it('keeps getSystemGuidance constant across turns for KV prefix cache stability', () => {
    const algo = createCompactionAlgorithm();
    const g1 = algo.getSystemGuidance(DEFAULT_ALGORITHM_CONFIG, undefined);
    const g2 = algo.getSystemGuidance(DEFAULT_ALGORITHM_CONFIG, {
      version: 1,
      promptSection: 'dynamic changing memory',
      data: {},
    });
    expect(g1).toBe(g2);
    expect(g1).toContain('compact_context');

    const gDisabled = algo.getSystemGuidance({ ...DEFAULT_ALGORITHM_CONFIG, enableModelTool: false }, undefined);
    expect(gDisabled).not.toContain('compact_context');
    expect(gDisabled.length).toBeGreaterThan(20);
  });
});
