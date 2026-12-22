import { t } from '../i18n';
import { CountryFlag } from './CountryFlag';

interface Props {
  direct?: boolean;
  subscription?: boolean;
  title: string;
  rows: Array<{ id: string; name: string; country?: string; place: string; values: string[]; open: () => void }>;
  viewAll: () => void;
}
export function ReportLeaders({ title, rows, viewAll, subscription, direct = false }: Props) {
  return (
    <section className="er-card report-top-nodes" aria-label={title}>
      <header className="card-header er-card-h">
        <h2 className="card-title">{title}{!subscription && <> <small className="er-unit">(tDVPN)</small></>}</h2>
        <button className="er-link" onClick={viewAll}>
          {t('View all nodes')} ›
        </button>
      </header>
      <div className="report-top-scroll">
        <table data-subscriptions={subscription || undefined} className="er-leaders" aria-label={`${title} (tDVPN)`}>
          <colgroup><col className="er-leader-node" /><col /></colgroup>
          {subscription ? <colgroup span={1} /> : <colgroup span={2} />}
          {!subscription && !direct && <colgroup span={2} />}
          {subscription ? <thead><tr>
            <th scope="col" className="node-flag-head">{t('Node')}</th><th scope="col" aria-sort="descending">{t('Earned')} <small className="er-unit">(tDVPN)</small></th>
            <th scope="col">{t('Share')}</th>
          </tr></thead> : <thead>
            <tr>
              <th rowSpan={2} scope="col" className="node-flag-head">{t('Node')}</th>
              <th rowSpan={2} scope="col" aria-sort="descending">{t('Earned')}</th>
              <th colSpan={2} scope="colgroup" title={t('Direct payments')}>P2P</th>
              {!direct && <>
                <th rowSpan={2} scope="col" title={t('Subscriptions')}>{t('Leases')}</th>
                <th rowSpan={2} scope="col" title={t('Ready to withdraw')}>{t('Ready')}</th>
              </>}
            </tr>
            <tr>
              <th scope="col">{t('Per GB')}</th>
              <th scope="col">{t('Per hour')}</th>
            </tr>
          </thead>}
          <tbody>
            {rows.length === 0 && <tr className="report-empty-row">
              <td colSpan={subscription ? 3 : direct ? 4 : 6} className="er-none">{t('No nodes yet.')}</td>
            </tr>}
            {rows.map((r) => (
              <tr key={r.id} className="er-open" onClick={r.open}>
                <th scope="row">
                  <button
                    className="er-name er-name-open"
                    title={[r.name, r.place, !r.country && t('Country not reported')].filter(Boolean).join(', ')}
                    onClick={(e) => {
                      e.stopPropagation();
                      r.open();
                    }}
                  >
                    <CountryFlag code={r.country} />
                    <span className="tbl-line node-name-label" dir="auto">{r.name}</span>
                  </button>
                </th>
                {r.values.map((v, i) => (
                  <td key={i} title={v}>{v}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
