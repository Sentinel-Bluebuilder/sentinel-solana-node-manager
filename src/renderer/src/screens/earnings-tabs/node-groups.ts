import type { EarningsNodeRow } from '../../../../shared/types';
import { countryName } from '../../lib/country-name';
import { t } from '../../i18n';

// ─── Amounts grouped by where their nodes are ───

export type NodePlace = Pick<EarningsNodeRow, 'nodeId' | 'moniker' | 'country' | 'target' | 'host' | 'removedAt'>;

export interface Share {
  key: string;
  label: string;
  flag?: string;
  amount: number;
  color?: string;
}

export function place(r: Pick<NodePlace, 'target' | 'host'>): string {
  if (r.target === 'local') return t('This computer');
  return r.host ?? (r.target === 'remote' ? t('Remote server') : t('Unknown'));
}

type Amount = Partial<Pick<NodePlace, 'country' | 'target' | 'host'>> & { earned: number };

export function shares(rows: readonly Amount[], by: 'hosting' | 'country' | 'server'): Share[] {
  const groups = new Map<string, Share>();
  for (const r of rows) {
    if (!(r.earned > 0)) continue;
    let key: string;
    let label: string;
    let flag: string | undefined;
    if (by === 'hosting') {
      key = r.target === 'local' ? 'local' : r.target === 'remote' ? 'cloud' : 'unknown';
      label = key === 'local' ? t('Local') : key === 'cloud' ? t('Cloud') : t('Unknown');
    } else if (by === 'country') {
      key = r.country && /^[A-Z]{2}$/.test(r.country) ? r.country : '??';
      label = key === '??' ? t('Unknown') : countryName(key);
      flag = key;
    } else {
      key = r.target === 'local' ? 'local' : (r.host ?? '??');
      label = r.target === 'local' ? t('This computer') : (r.host ?? t('Unknown'));
    }
    const g = groups.get(key) ?? { key, label, flag, amount: 0 };
    g.amount += r.earned;
    groups.set(key, g);
  }
  const sorted = [...groups.values()].sort((a, b) => b.amount - a.amount || a.label.localeCompare(b.label));
  if (by === 'hosting' || sorted.length <= 6) return sorted;
  const rest = sorted.slice(5).reduce((sum, s) => sum + s.amount, 0);
  return [...sorted.slice(0, 5), { key: 'other', label: t('Other'), amount: rest }];
}
