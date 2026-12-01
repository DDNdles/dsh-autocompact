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

const NOOP_LLM: LlmClient = {
  async complete() {
    throw new Error('LLM should not be called in deterministic unit test');
  },
};

function makeNode(
  seq: number,
  role: SurfaceNode['role'],
  kind: SurfaceNode['kind'],
  turn: number,
  text: string,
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
  };
}

describe('epoch-memory-compactor@2.0.0', () => {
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

  it('exposes compact_context tool supporting pin and safe span compaction', async () => {
    const algo = createCompactionAlgorithm();
    expect(algo.name).toBe('epoch-memory-compactor');
    expect(algo.version).toBe('2.0.0');

    const tools = algo.getTools(DEFAULT_ALGORITHM_CONFIG);
    expect(tools.length).toBe(1);
    expect(tools[0].name).toBe('compact_context');

    const snapshot: ConversationSnapshot = {
      sessionId: 's-tool',
      turn: 3,
      step: 1,
      nodes: [
        makeNode(1, 'system', 'system', 0, 'System'),
        makeNode(2, 'user', 'user', 1, 'Task A detailed specification. '.repeat(60)),
        makeNode(3, 'assistant', 'assistant', 1, 'Completed Task A with token `TK-42`. '.repeat(60)),
      ],
      systemTokens: 10,
      toolsTokens: 100,
      surfaceTokens: 1000,
      totalTokens: 1100,
      contextWindow: 32000,
      pressureRatio: 0.034,
      compactionCount: 0,
      turnsSinceLastCompaction: 2,
    };

    const pinRes = await tools[0].execute(
      { action: 'pin', key: 'rollback_token', value: 'RB-9941-KILO', category: 'decisions' },
      { snapshot, config: DEFAULT_ALGORITHM_CONFIG, llm: NOOP_LLM },
    );
    expect(pinRes.ok).toBe(true);
    expect(pinRes.plan?.memoryState?.promptSection).toContain('RB-9941-KILO');

    const compactRes = await tools[0].execute(
      { action: 'compact', startSeq: 2, endSeq: 3 },
      { snapshot, memory: pinRes.plan?.memoryState, config: DEFAULT_ALGORITHM_CONFIG, llm: NOOP_LLM },
    );
    expect(compactRes.ok).toBe(true);
    expect(compactRes.plan?.compactSpans.length).toBe(1);
    expect(compactRes.plan?.compactSpans[0].summaryText).toContain('RB-9941-KILO');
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
    expect(g1.length).toBeGreaterThan(20);
  });
});
