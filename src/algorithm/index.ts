import {
  emptyPlan,
  type AlgorithmConfig,
  type CompactionAlgorithm,
} from './contracts.js';

export * from './contracts.js';

/**
 * Starter placeholder algorithm.
 * Replaced by the researched & iterated compaction/memory algorithm.
 */
export function createCompactionAlgorithm(): CompactionAlgorithm {
  return {
    name: 'starter-noop',
    version: '0.0.1',
    getTools() {
      return [];
    },
    getSystemGuidance(_config: AlgorithmConfig, memory) {
      return memory?.promptSection ?? '';
    },
    async onPreStep() {
      return emptyPlan('none', 'starter placeholder');
    },
    async onOverflow() {
      return emptyPlan('overflow', 'starter placeholder');
    },
    async onManualCompact() {
      return emptyPlan('manual', 'starter placeholder');
    },
  };
}
