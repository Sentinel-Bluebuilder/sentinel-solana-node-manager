import { useId } from 'react';

interface Props {
  percent?: number;
  size?: number;
  stroke?: number;
  active?: boolean;
  label: string;
}

export function ProgressRing({ percent, size = 200, stroke = 14, active, label }: Props) {
  const gradient = useId();
  const value = percent === undefined || !Number.isFinite(percent) ? undefined : Math.floor(Math.max(0, Math.min(100, percent)));
  const r = (size - stroke) / 2;

  return (
    <div className="relative" style={{ width: size, height: size }}>
      <div role="progressbar" aria-label={label} aria-valuenow={value} className="absolute inset-0">
        <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} className="-rotate-90" aria-hidden="true">
          <defs>
            <linearGradient id={gradient} x1="0%" y1="0%" x2="100%" y2="100%">
              <stop offset="0%" stopColor="var(--accent)" />
              <stop offset="100%" stopColor="var(--accent-strong, var(--accent))" />
            </linearGradient>
          </defs>
          <circle cx={size / 2} cy={size / 2} r={r} stroke="var(--border)" strokeWidth={stroke} fill="none" />
          {value !== undefined && value > 0 && (
            <circle
              cx={size / 2} cy={size / 2} r={r} fill="none" pathLength="100"
              stroke={`url(#${gradient})`} strokeWidth={stroke} strokeLinecap="butt"
              strokeDasharray={`${value} 100`}
            />
          )}
          {active && value !== 100 && (
            <circle
              className="origin-center motion-safe:animate-spin" style={{ animationDuration: '2s' }}
              cx={size / 2} cy={size / 2} r={size / 2 - 1} fill="none" pathLength="100"
              stroke="var(--accent)" strokeWidth="2" strokeDasharray="13 87"
            />
          )}
        </svg>
      </div>
      <div className="absolute inset-0 grid place-items-center">
        <div className="text-center" style={{ maxWidth: size - stroke * 2 - 12, paddingInline: 4 }}>
          {value !== undefined && (
            <div className="text-4xl font-medium text-text leading-none">
              {value}<span className="text-xl text-text-muted">%</span>
            </div>
          )}
          <div className="mt-1.5 text-[11px] uppercase tracking-wider text-text-muted leading-tight break-words">{label}</div>
        </div>
      </div>
    </div>
  );
}
