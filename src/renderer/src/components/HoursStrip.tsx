import { useId, type ReactNode } from 'react';
import { setHoursOpen, useHoursOpen } from '../lib/hours-open';
import { MIcon } from './MIcon';
import './hours-strip.css';

/** The 24 hours under a chart. Folded, it is one line with its finding; the chart takes the room, the card keeps its size. */
export function HoursStrip({ title, note, axis, children }: { title: string; note: string; axis: readonly string[]; children: ReactNode }) {
  const open = useHoursOpen();
  const id = useId();
  return (
    <div className="er-hours" data-open={open}>
      <div className="er-hours-head">
        <button type="button" className="er-hours-toggle" aria-expanded={open} aria-controls={id} onClick={() => setHoursOpen(!open)}>{title}</button>
        <p className="er-hours-note row-text" aria-live="polite" title={note}>{note}</p>
        <MIcon name="expand_more" size={18} className="er-hours-chevron" />
      </div>
      <div className="er-hours-fold" id={id}>
        <div className="er-hours-body">
          {children}
          <div className="er-hours-axis" aria-hidden>{axis.map(label => <span key={label}>{label}</span>)}</div>
        </div>
      </div>
    </div>
  );
}
