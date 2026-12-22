import type { MethodCount, RpcUsage } from '../../../shared/rpc-usage';
import { intlLocale, t } from '../i18n';
import { MIcon } from './MIcon';

export function RpcActivity({ usage }: { usage: RpcUsage | null | undefined }) {
  const totals = { calls: 0, transaction: 0, user: 0, background: 0 };
  const byMethod = new Map<string, MethodCount>();
  for (const server of usage?.servers ?? []) {
    totals.calls += server.calls;
    totals.transaction += server.lanes.transaction;
    totals.user += server.lanes.user;
    totals.background += server.lanes.background;
    for (const [name, count] of Object.entries(server.methods)) {
      const combined = byMethod.get(name) ?? { calls: 0, refused: 0, failed: 0 };
      combined.calls += count.calls;
      combined.refused += count.refused;
      combined.failed += count.failed;
      byMethod.set(name, combined);
    }
  }
  const methods = [...byMethod].sort(([a, x], [b, y]) => y.calls - x.calls || a.localeCompare(b));
  const locale = intlLocale();
  const number = new Intl.NumberFormat(locale);
  const percent = new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 1 });
  const metrics = [
    [t('Total calls'), totals.calls], [t('Transaction calls'), totals.transaction],
    [t('Interactive calls'), totals.user], [t('Background calls'), totals.background],
  ] as const;

  return (
    <section className="card sy-card rpc-activity" aria-labelledby="rpc-activity-title">
      <header className="card-header sy-head"><div className="sy-head-main">
        <MIcon name="monitoring" size={16} /><h2 className="card-title" id="rpc-activity-title">{t('RPC activity today')}</h2>
      </div></header>
      <dl className="rpc-activity-totals">
        {metrics.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{usage ? number.format(value) : '—'}</dd></div>)}
      </dl>
      <div className="rpc-activity-methods">
        <table aria-labelledby="rpc-activity-title">
          <thead><tr>
            <th scope="col">{t('RPC method')}</th><th scope="col">{t('Calls')}</th>
            <th scope="col">{t('Share')}</th><th scope="col">{t('Refused')}</th><th scope="col">{t('Failed')}</th>
          </tr></thead>
          <tbody>
            {methods.map(([name, counts]) => {
              const share = totals.calls ? counts.calls / totals.calls : 0;
              return <tr key={name}>
                <th scope="row"><bdi>{name}</bdi></th>
                <td>{number.format(counts.calls)}</td>
                <td><div className="rpc-method-share">
                  <span aria-hidden="true"><i style={{ width: `${share * 100}%` }} /></span>{percent.format(share)}
                </div></td>
                <td className={counts.refused ? 'rpc-method-refused' : undefined}>{number.format(counts.refused)}</td>
                <td className={counts.failed ? 'rpc-method-failed' : undefined}>{number.format(counts.failed)}</td>
              </tr>;
            })}
            {!methods.length && <tr><td colSpan={5} className="rpc-activity-empty">
              {usage === undefined ? t('Checking') : usage === null ? t('Could not be read just now') : t('No method activity recorded')}
            </td></tr>}
          </tbody>
        </table>
      </div>
      <dl className="rpc-activity-cache"><dt><MIcon name="memory" size={16} />{t('Account reads served from cache since app launch')}</dt>
        <dd>{usage ? number.format(usage.fromMemory) : '—'}</dd>
      </dl>
    </section>
  );
}
