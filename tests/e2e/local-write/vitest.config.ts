import { defineConfig } from 'vitest/config';

export default defineConfig({ test: { include: ['tests/e2e/local-write/*.test.ts'], environment: 'node', fileParallelism: false } });
