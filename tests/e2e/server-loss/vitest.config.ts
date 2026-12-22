import { defineConfig } from 'vitest/config';

export default defineConfig({ test: { include: ['tests/e2e/server-loss/*.test.ts'], environment: 'node', fileParallelism: false } });
