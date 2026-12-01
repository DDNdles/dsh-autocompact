import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { SavingsTracker } from '../src/host/savings.js';

describe('SavingsTracker', () => {
  it('tracks direct reduction, compounding savings across steps, aux cost, and global persistence', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dac-savings-'));
    try {
      const tracker = new SavingsTracker(dir);
      await tracker.load();

      tracker.recordReduction({
        sessionId: 'sess-1',
        turn: 2,
        kind: 'prune',
        trigger: 'tool-prune',
        rationale: 'pruned verbose log',
        shadowedNodes: 1,
        shadowedTokens: 3200,
        replacementTokens: 200,
        auxUsage: { calls: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0 },
      });

      // Immediately after prune (before subsequent steps): net uses direct reduction floor
      let snap = tracker.getSessionSnapshot('sess-1');
      expect(snap.directTokensReduced).toBe(3000);
      expect(snap.auxTokensSpent).toBe(0);
      expect(snap.netTokensSaved).toBe(3000);
      expect(snap.pruneCount).toBe(1);

      // Simulate 3 subsequent LLM steps: 3000 saved * 3 = 9000 cumulative input tokens saved
      tracker.recordModelStepCompleted('sess-1', 4000, 4000, 128000);
      tracker.recordModelStepCompleted('sess-1', 4500, 4500, 128000);
      tracker.recordModelStepCompleted('sess-1', 5000, 5000, 128000);

      // Now add a compaction with aux cost 800 reducing 4000 -> 500 (direct 3500)
      tracker.recordReduction({
        sessionId: 'sess-1',
        turn: 5,
        kind: 'compact',
        trigger: 'task-boundary',
        rationale: 'task 1 finished',
        shadowedNodes: 4,
        shadowedTokens: 4000,
        replacementTokens: 500,
        auxUsage: { calls: 1, inputTokens: 600, outputTokens: 200, cachedTokens: 0 },
      });

      // Step 4 saves 3000 + 3500 = 6500
      tracker.recordModelStepCompleted('sess-1', 2000, 2000, 128000);

      snap = tracker.getSessionSnapshot('sess-1');
      expect(snap.compactionCount).toBe(1);
      expect(snap.pruneCount).toBe(1);
      expect(snap.directTokensReduced).toBe(6500);
      expect(snap.cumulativeInputTokensSaved).toBe(9000 + 6500);
      expect(snap.auxTokensSpent).toBe(800);
      expect(snap.netTokensSaved).toBe(15500 - 800);
      expect(snap.savingsRatePct).toBeGreaterThan(40);

      await tracker.flush();
      tracker.close();

      // Reload from disk into a fresh tracker (both global AND per-session stats persist!)
      const reloaded = new SavingsTracker(dir);
      await reloaded.load();
      const global = reloaded.getGlobalSummary();
      expect(global.totalSessions).toBe(1);
      expect(global.totalCompactions).toBe(1);
      expect(global.totalPrunes).toBe(1);
      expect(global.totalNetTokensSaved).toBe(15500 - 800);

      const reloadedSess = reloaded.getSessionSnapshot('sess-1');
      expect(reloadedSess.compactionCount).toBe(1);
      expect(reloadedSess.pruneCount).toBe(1);
      expect(reloadedSess.directTokensReduced).toBe(6500);
      expect(reloadedSess.netTokensSaved).toBe(15500 - 800);
      // Continued steps after restart keep accruing compounded savings
      reloaded.recordModelStepCompleted('sess-1', 2000, 2000, 128000);
      expect(reloaded.getSessionSnapshot('sess-1').cumulativeInputTokensSaved).toBe(9000 + 6500 + 6500);
      reloaded.close();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('ignores zero-token unbilled steps and computes accurate savings rate against full input volume', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dac-savings-rate-'));
    try {
      const tracker = new SavingsTracker(dir);
      tracker.recordReduction({
        sessionId: 'sess-rate',
        turn: 1,
        kind: 'prune',
        trigger: 'tool-prune',
        rationale: 'pruned output',
        shadowedNodes: 1,
        shadowedTokens: 160000,
        replacementTokens: 2688,
        auxUsage: { calls: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0 },
      });

      // Unbilled/failed step (0 observed input) must NOT accrue compounded savings
      tracker.recordModelStepCompleted('sess-rate', 0, 50000, 1000000);
      expect(tracker.getSessionSnapshot('sess-rate').cumulativeInputTokensSaved).toBe(0);

      // Billed step reporting full input (uncached + cacheRead + cacheWrite)
      tracker.recordModelStepCompleted('sess-rate', 100000, 50000, 1000000);
      const snap = tracker.getSessionSnapshot('sess-rate');
      // 157312 / (100000 + 157312) = 61.1%
      expect(snap.cumulativeInputTokensSaved).toBe(157312);
      expect(snap.savingsRatePct).toBeCloseTo(61.1, 1);
      tracker.close();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
