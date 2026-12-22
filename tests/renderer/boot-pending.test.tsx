import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { BootPending } from '../../src/renderer/src/components/BootPending';

// ─── An empty window while the app starts ───
// main.tsx mounts React only after the language file loads, and LockGate waits for the lock state, so
// a refresh showed a blank window that read as a finished, empty page. Both waits now say "loading".
describe('start-up wait', () => {
  it('index.html shows a busy indicator before any script runs', () => {
    const html = readFileSync(join(__dirname, '../../src/renderer/index.html'), 'utf8');
    expect(html).toMatch(/<div id="root"><div class="boot-pending loading-region" role="status" aria-busy="true"/);
    expect(html).toContain('@keyframes boot-pending-spin');
  });

  it('BootPending marks itself busy, with and without a label', () => {
    expect(renderToStaticMarkup(<BootPending />)).toContain('class="boot-pending loading-region" role="status" aria-busy="true" aria-label="Loading"');
    const labelled = renderToStaticMarkup(<BootPending label="Initializing" />);
    expect(labelled).toContain('aria-label="Initializing"');
    expect(labelled).toContain('>Initializing</span>');
  });
});

// ─── Earnings while it loads ───
// The skeletons were aria-hidden with a private class: silent for screen readers, and to a screen audit
// they read as empty cards for the ~3 s a cold load takes. They are now a marked, announced loading state.
describe('earnings loading state', () => {
  it('every skeleton is an announced loading-region, and so is the payment-report wait', async () => {
    const { Skeleton, PaymentReportSkeleton } = await import('../../src/renderer/src/screens/earnings-tabs/parts');
    const one = renderToStaticMarkup(<Skeleton height={104} />);
    expect(one).toContain('class="er-skeleton loading-region" data-skeleton="true"');
    expect(one).toContain('role="status" aria-busy="true"');
    const report = renderToStaticMarkup(<PaymentReportSkeleton />);
    expect(report).toContain('role="status" aria-busy="true"');
    expect(report.match(/data-skeleton/g)).toHaveLength(1);
  });
});
