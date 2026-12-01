import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

const mock = (name: string) => fileURLToPath(new URL(`./tests/mocks/${name}`, import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      '@deepseek-ai/dsh-compaction': mock('dsh-compaction.ts'),
      '@deepseek-ai/dsh-home-paths': mock('dsh-home-paths.ts'),
      '@deepseek-ai/dsh-llm': mock('dsh-llm.ts'),
      '@deepseek-ai/dsh-session': mock('dsh-session.ts'),
      '@deepseek-ai/dsh-typert-protocol': mock('dsh-typert-protocol.ts'),
      '@deepseek-ai/schemastery': mock('schemastery.ts'),
    },
  },
  test: {
    include: ['tests/**/*.test.ts'],
    testTimeout: 30000,
    pool: 'forks',
    maxWorkers: 2,
  },
});
