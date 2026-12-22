import type { ReactNode } from 'react';

interface Share {
  amount: number;
  total: number;
  color?: string;
}

export function ReportShareBar({ amount, total, color }: Share) {
  const percent = total > 0 ? Math.min(100, 100 * amount / total) : 0;
  return <span className="report-share-bar" aria-hidden="true">
    {percent > 0 && <i style={{ width: percent + '%', background: color }} />}
  </span>;
}

export function ReportShareRow({ children, className, detail, ...share }: Share & { children: ReactNode; className?: string; detail?: ReactNode }) {
  return <>
    <tr className={className}>{children}</tr>
    <tr className="report-share-meter" aria-hidden={detail ? undefined : true}><td colSpan={3}>
      <ReportShareBar {...share} />
      {detail && <small className="report-share-detail row-text">{detail}</small>}
    </td></tr>
  </>;
}
