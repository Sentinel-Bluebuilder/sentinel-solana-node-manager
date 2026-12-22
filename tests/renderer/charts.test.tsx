import { cloneElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, createEvent, fireEvent, render } from '@testing-library/react';
import { EarningsChart } from '../../src/renderer/src/components/EarningsChart';
import { PeerHistoryChart } from '../../src/renderer/src/components/PeerHistoryChart';
import { UsageChart } from '../../src/renderer/src/components/UsageChart';
import { UsersChart } from '../../src/renderer/src/components/UsersChart';
import { bucketStart, buildBars, nextBucket, rangeWindow } from '../../src/shared/earnings-range';
import type { EarningsBar, EarningsBucket, EarningsSummary } from '../../src/shared/types';
import type { UsagePeople, UsageSummary } from '../../src/shared/usage';

// What a chart draws against what it was given: the bars, the axis, the tooltip and the totals above.

vi.mock('recharts', async (load) => ({
  ...(await load<typeof import('recharts')>()),
  // The test window has no layout, so the container would draw nothing.
  ResponsiveContainer: ({ children }: { children: React.ReactElement }) => cloneElement(children, { width: 900, height: 240 } as never),
}));
afterEach(cleanup);

const DAY = 86_400_000;
const HOUR = 3_600_000;
const NOW = new Date(2026, 11, 14, 12, 30).getTime();

function bars(rows: number[][], bucket: EarningsBucket = 'day', gap: number[] = []): EarningsBar[] {
  let start = bucketStart(NOW - (rows.length - 1) * (bucket === 'hour' ? 3_600_000 : bucket === 'day' ? DAY : 7 * DAY), bucket);
  return rows.map((values, i) => {
    const bar = { start, end: nextBucket(start, bucket), values, gap: gap.includes(i) };
    start = bar.end;
    return bar;
  });
}
const earnings = (rows: number[][], keys: string[], over: Partial<EarningsSummary> = {}): EarningsSummary => {
  const list = bars(rows, over.bucket, [1]);
  return { range: '30d', start: list[0]?.start ?? NOW, end: NOW, bucket: 'day', keys, bars: list, earned: rows.flat().reduce((a, b) => a + b, 0), firstAt: 0, ...over } as EarningsSummary;
};
const usage = (rows: number[][], keys: string[], over: Partial<UsageSummary> = {}): UsageSummary =>
  ({ range: '30d', split: 'payment', measure: 'data', bucket: 'day', keys, bars: bars(rows, over.bucket), ...over }) as UsageSummary;

const summaryOf = (root: HTMLElement) => [...root.querySelectorAll('.er-chart-summary > div')].map((d) => [d.querySelector('dt')!.textContent, d.querySelector('dd')!.textContent]);
/** The height of each drawn bar, one list per series. */
const drawn = (root: HTMLElement) => [...root.querySelectorAll('.recharts-bar')].map((s) => [...s.querySelectorAll('.recharts-bar-rectangle')].map((r) => Number(r.querySelector('path')?.getAttribute('height') ?? 0)));
const axis = (root: HTMLElement, which: 'xAxis' | 'yAxis') => [...root.querySelectorAll(`.recharts-${which} .recharts-cartesian-axis-tick-value`)].map((t) => t.textContent ?? '');
/** Points at the bar of column `i` of `n`. */
function tooltip(root: HTMLElement, i: number, n: number): string {
  const wrapper = root.querySelector('.recharts-wrapper')!;
  // Entering is enough: the chart looks up the bar at once. The test window does not set pageX by itself.
  fireEvent.mouseLeave(wrapper);
  const enter = createEvent.mouseOver(wrapper);
  Object.defineProperties(enter, { pageX: { value: 60 + ((900 - 60 - 8) / n) * (i + 0.5) }, pageY: { value: 100 } });
  fireEvent(wrapper, enter);
  return root.querySelector('.node-history-tooltip')?.textContent ?? '';
}

describe('earnings over time', () => {
  it('the totals above are the sums of the bars, and together what was earned', () => {
    const { container } = render(<EarningsChart summary={earnings([[1, 0.5], [0, 0], [2.25, 0.004]], ['p2p', 'subscription'], { firstAt: NOW - 2 * DAY })} />);
    expect(summaryOf(container)).toEqual([
      ['P2P payments', '3.25'], ['Subscriptions', '0.50'], ['Average per day', '1.88'], ['Peak day', expect.stringContaining('2.25') as string],
    ]);
  });
  it.each([
    ['2.8 hours that crossed midnight', { start: NOW - 2.8 * HOUR, firstAt: NOW - 2.8 * HOUR, range: 'all' }, '—'],
    ['a minute short of a day', { start: NOW - 30 * DAY, firstAt: NOW - DAY + 60_000 }, '—'],
    ['exactly a day', { start: NOW - 30 * DAY, firstAt: NOW - DAY }, '1.26'],
    ['the 24 hour range, covered', { start: NOW - DAY, firstAt: NOW - 9 * DAY, range: '24h' }, '1.26'],
    ['the 24 hour range, not covered', { start: NOW - DAY, firstAt: NOW - 3 * HOUR, range: '24h' }, '—'],
  ] as const)('an average per day needs a day on record: %s', (_what, over, average) => {
    const { container } = render(<EarningsChart summary={earnings([[0.94], [0.32]], ['all'], over)} />);
    expect(Object.fromEntries(summaryOf(container))['Average per day']).toBe(average);
  });
  it('bars are as high as their amounts', () => {
    const { container } = render(<EarningsChart summary={earnings([[1], [2], [4]], ['all'])} />);
    const [h] = drawn(container);
    expect(h![1]! / h![0]!).toBeCloseTo(2, 1);
    expect(h![2]! / h![0]!).toBeCloseTo(4, 1);
  });
  it('the axis reaches the highest bar, and its labels are evenly spaced', () => {
    for (const top of [0.000004, 0.0402, 4.3, 4.5, 10.1, 45, 450, 4420, 4500, 0.0133, 0.1333, 1.333, 13.3, 133, 1333, 98_765, 122_302_162, 1_234_567_890]) {
      const { container } = render(<EarningsChart summary={earnings([[top], [top / 3]], ['all'])} />);
      const scale: Record<string, number> = { K: 1e3, M: 1e6, B: 1e9 };
      const labels = axis(container, 'yAxis');
      const ticks = labels.map((label) => {
        const suffix = label.slice(-1);
        const multiplier = scale[suffix];
        return multiplier ? Number.parseFloat(label) * multiplier : Number(label.replace(/,/g, ''));
      });
      if (top >= 1e6) expect(labels.at(-1)).toMatch(/^[\d.]+[MB]$/);
      expect(ticks[0], `${top}`).toBe(0);
      expect(ticks.at(-1)!, `${top}`).toBeGreaterThanOrEqual(top);
      const step = ticks[1]!;
      ticks.forEach((x, i) => expect(Math.abs(x - i * step), `${top}: ${ticks.join(' ')}`).toBeLessThan(step * 0.01));
      cleanup();
    }
  });
  it('uses solid bars and identifies earlier earnings in the affected tooltip', () => {
    const { container } = render(<EarningsChart summary={earnings([[1, 0.5], [2, 0.25], [3, 0]], ['p2p', 'subscription'])} />);
    expect(container.querySelector('svg pattern, .recharts-bar-rectangle [fill^="url("]')).toBeNull();
    expect(tooltip(container, 0, 3)).toMatch(/^1\.50 tDVPN.*P2P payments: 1\.00Subscriptions: 0\.50$/);
    expect(tooltip(container, 1, 3)).toMatch(/^2\.25 tDVPN.*Includes earnings from before this time\.$/);
    expect(tooltip(container, 2, 3)).toMatch(/^3\.00 tDVPN.*P2P payments: 3\.00$/);
  });
  it('nothing, and one bar only', () => {
    const { container, rerender } = render(<EarningsChart summary={earnings([[0], [0]], ['all'])} />);
    expect(container.textContent).toBe('Nothing was earned in this range.');
    rerender(<EarningsChart summary={earnings([], [])} />);
    expect(container.textContent).toBe('Nothing was earned in this range.');
    rerender(<EarningsChart summary={earnings([[0.000001]], ['all'], { start: NOW - DAY })} />);
    expect(summaryOf(container)).toEqual([
      ['Total', '< 0.01'], ['Average per day', '< 0.01'], ['Peak day', expect.stringContaining('< 0.01')],
    ]);
    expect(tooltip(container, 0, 1)).toMatch(/^< 0.01 tDVPN/);
  });
});

describe('data over time', () => {
  it('totals, the axis and the tooltip in one unit each', () => {
    const { container } = render(<UsageChart summary={usage([[6e8, 2e8], [4e7, 0]], ['gb', 'hour'])} nodeName={(x) => x} />);
    expect(summaryOf(container)).toEqual([
      ['P2P (per GB)', '0.64 GB'], ['P2P (hourly)', '0.20 GB'], ['Average per day', expect.any(String)],
      ['Peak day', expect.stringContaining('0.80 GB')],
    ]);
    expect(tooltip(container, 0, 2)).toMatch(/^0\.80 GB/);
    expect(tooltip(container, 1, 2)).toMatch(/^0\.04 GB/);
    expect(container.querySelector('.er-chart-caption')!.textContent).toContain('GB per day');
  });
  it('uses short direction labels with the user-facing byte totals and units', () => {
    const summary = usage([[750e6, 200e6, 50e6]], ['tx', 'rx', 'unknown'], { split: 'direction' });
    const { container } = render(<UsageChart summary={summary} nodeName={id => id} />);
    expect(summaryOf(container).slice(0, 3)).toEqual([
      ['Downloaded', '0.75 GB'], ['Uploaded', '0.20 GB'], ['Unknown direction', '0.05 GB'],
    ]);
    const detail = tooltip(container, 0, 1);
    expect(detail).toContain('Downloaded: 0.75 GB');
    expect(detail).toContain('Uploaded: 0.20 GB');
    expect(detail).toContain('Unknown direction: 0.05 GB');
  });
  it('keeps a long node name in the shared scrolling label and retains the full name', () => {
    const name = 'Frankfurt, Regional transit 001';
    const summary = usage([[636.4e9]], ['frankfurt'], { split: 'node' });
    const { getByText } = render(<UsageChart summary={summary} nodeName={() => name} />);
    const label = getByText(name);
    expect(label.classList.contains('node-name-label')).toBe(true);
    expect(label.closest('dt')?.getAttribute('title')).toBe(name);
    expect(label.closest('dt')?.nextElementSibling?.textContent).toBe('636.4 GB');
    expect(getByText('Peak day')).toBeTruthy();
  });
  it('a small bar beside a large one is not 0', () => {
    const { container } = render(<UsageChart summary={usage([[5e9], [1000]], ['gb'])} nodeName={(x) => x} />);
    expect(tooltip(container, 1, 2)).toMatch(/^< 0\.01 GB/);
  });
  it('nothing', () => {
    const { container } = render(<UsageChart summary={usage([[0]], ['gb'])} nodeName={(x) => x} />);
    expect(container.textContent).toBe('No data was served in this range.');
  });
});

describe('users over time', () => {
  const people = (rows: number[][], users: number, unnamed = 0) => ({ users, unnamed, bars: bars(rows) }) as unknown as UsagePeople;
  it('new and returning ones add up, on an axis of whole people', () => {
    const { container } = render(<UsersChart people={people([[1, 2], [0, 1], [0, 0]], 3)} bucket="day" />);
    expect(tooltip(container, 0, 3)).toMatch(/^3 users.*New: 2Returning: 1$/);
    expect(tooltip(container, 1, 3)).toMatch(/^1 user(?!s).*New: 1$/);
    expect(axis(container, 'yAxis').every((x) => /^\d+$/.test(x))).toBe(true);
  });
  it('nobody, and nobody named', () => {
    const { container, rerender } = render(<UsersChart people={people([], 0)} bucket="day" />);
    expect(container.textContent).toBe('Nobody was connected in this range.');
    rerender(<UsersChart people={people([], 0, 2)} bucket="day" />);
    expect(container.textContent).toBe('The nodes did not report who the users are.');
  });
});

describe('open sessions over time', () => {
  it('no sample is not 0 sessions; one sample draws', () => {
    const { container, rerender } = render(<PeerHistoryChart samples={[]} windowMs={DAY} endMs={NOW} />);
    expect(container.querySelector('[role="status"]')?.textContent).toBe('No session readings in this range.');
    expect(container.querySelector('.recharts-wrapper')).toBeNull();
    rerender(<PeerHistoryChart samples={[{ ts: NOW - 1000, peers: 0 }]} windowMs={DAY} endMs={NOW} />);
    expect(container.querySelector('[role="status"]')?.textContent).toBe('0 open sessions');
    rerender(<PeerHistoryChart samples={[{ ts: NOW - 1000, peers: 3 }]} windowMs={DAY} endMs={NOW} />);
    expect(drawn(container)[0]).toHaveLength(1);
    const y = axis(container, 'yAxis').map(Number);
    expect(y[0]).toBe(0);
    expect(y.at(-1)).toBeGreaterThanOrEqual(10);
  });
  it('the axis reaches the highest sample', () => {
    const { container } = render(<PeerHistoryChart samples={[{ ts: NOW - 5000, peers: 1234 }, { ts: NOW - 1000, peers: 2 }]} windowMs={DAY} endMs={NOW} />);
    expect(Number(axis(container, 'yAxis').at(-1)!.replace(/,/g, ''))).toBeGreaterThanOrEqual(1234);
  });
});

describe('bars of a range', () => {
  it.each(['24h', '7d', '30d', '90d'] as const)('%s: without a hole, and every amount lands in one bar', (range) => {
    const window = rangeWindow(range, NOW);
    const bucket = range === '24h' ? 'hour' : 'day';
    const points = Array.from({ length: 500 }, (_, i) => ({ ts: window.start + ((window.end - window.start) * i) / 500, key: 'all', amount: 1, gap: false }));
    const list = buildBars(points, ['all'], window, bucket);
    list.slice(1).forEach((b, i) => expect(b.start).toBe(list[i]!.end));
    expect(list.reduce((s, b) => s + b.values[0]!, 0)).toBe(500);
    // A day bar starts at local midnight.
    if (bucket === 'day') for (const b of list) expect(new Date(b.start).getHours()).toBe(0);
  });
});
