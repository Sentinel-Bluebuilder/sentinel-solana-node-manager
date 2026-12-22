import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: { '@': '/src/renderer/src' },
  },
  test: {
    include: ['tests/unit/**/*.test.ts', 'tests/renderer/**/*.test.tsx'],
    setupFiles: ['tests/setup-kept-answers.ts'],
    // vitest's 5 s / 10 s defaults only measured the Windows runner: four files in a row timed out there
    // (earnings-invariants, usage-first-seen, atomic-file, usage-faults run 50751985488, whose timed-out test
    // kept writing into the next test's ledger). Tests that care about speed assert it themselves; a real
    // hang still fails, just later.
    testTimeout: 30_000,
    hookTimeout: 60_000,
    // The default is one fork per core: 15 processes (~1.3 GB) even for one test file.
    poolOptions: { forks: { minForks: 1, maxForks: 4 } },
    environmentMatchGlobs: [
      ['tests/renderer/**', 'happy-dom'],
      ['tests/unit/**', 'node'],
    ],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html'],
      include: ['src/main/services/**/*.ts', 'src/shared/**/*.ts'],
    },
  },
});
