import { beforeEach } from 'vitest';

// The renderer keeps the last answer of each read (src/renderer/src/lib/kept-answers.ts); one test's figures must
// never show in the next, so every test starts without any.
beforeEach(() => {
  (globalThis as { __nmForgetKeptAnswers?: () => void }).__nmForgetKeptAnswers?.();
});
