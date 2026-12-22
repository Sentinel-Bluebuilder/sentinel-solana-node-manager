import type { CSSProperties } from 'react';
import './report-chart-legend.css';

export interface LegendEntry {
  id: string;
  label: string;
  shortLabel?: string;
  value: string;
  color?: string;
  unit?: string;
  detail?: string;
}

/**
 * Chart series and statistics share the label, value and detail rows.
 * Series labels scroll within their own tracks.
 */
export function ReportChartLegend({ entries, average, peak }: {
  entries: LegendEntry[];
  average?: LegendEntry;
  peak?: LegendEntry;
}) {
  function item({ id, label, shortLabel, value, color, unit, detail }: LegendEntry, series = false) {
    return (
      <div key={id} data-swatch={color ? true : undefined}
        style={color ? { '--legend-color': color } as CSSProperties : undefined}>
        <dt title={label} aria-label={shortLabel ? label : undefined}>
          {color && <i aria-hidden="true" />}
          <span className={series ? 'node-name-label' : undefined} dir="auto">{shortLabel ?? label}</span>
        </dt>
        <dd>
          <span className="report-legend-value">
            <bdi dir="ltr">{value}</bdi>
            {unit && <> <small>{unit}</small></>}
          </span>
          {detail && <> <small className="report-legend-detail" title={detail}>{detail}</small></>}
        </dd>
      </div>
    );
  }
  return (
    <div className="report-chart-legend">
      <div className="report-legend-rows">
        <dl className="er-chart-summary report-legend-series">{entries.map(entry => item(entry, true))}</dl>
        {(average || peak) && (
          <dl className="er-chart-summary report-legend-statistics">
            {average && item(average)}
            {peak && item(peak)}
          </dl>
        )}
      </div>
    </div>
  );
}
