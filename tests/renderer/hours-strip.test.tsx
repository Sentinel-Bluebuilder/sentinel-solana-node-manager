import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { HoursStrip } from '../../src/renderer/src/components/HoursStrip';
import { setHoursOpen } from '../../src/renderer/src/lib/hours-open';

afterEach(() => { cleanup(); setHoursOpen(false); });

it('starts folded with its finding in view, and one click opens the hours of every card', () => {
  render(<>
    <HoursStrip title="Earnings by hour" note="Most at 23:00" axis={['00:00']}><i /></HoursStrip>
    <HoursStrip title="Busiest hours" note="Peak at 22:00" axis={['00:00']}><i /></HoursStrip>
  </>);
  const open = () => screen.getAllByRole('button').map(b => b.getAttribute('aria-expanded'));
  expect(open()).toEqual(['false', 'false']);
  expect(screen.getByText('Most at 23:00')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Busiest hours' }));
  expect(open()).toEqual(['true', 'true']);
  expect(window.localStorage.getItem('reports.hoursOpen')).toBe('1');
  fireEvent.click(screen.getByRole('button', { name: 'Earnings by hour' }));
  expect(open()).toEqual(['false', 'false']);
});
