import { useState } from 'react';
import type { HistoryTable } from '../../../shared/report-history';
import { useApp } from '../store/app';
import { t } from '../i18n';
import { MIcon } from './MIcon';

export function ReportExport({ name, table, disabled, compact = true, title }: {
  name: string;
  table: () => HistoryTable;
  disabled: boolean;
  compact?: boolean;
  title?: string;
}) {
  const [saving, setSaving] = useState(false);
  const pushToast = useApp((s) => s.pushToast);
  async function save() {
    const { wallet, walletEpoch } = useApp.getState();
    if (!wallet?.address) return;
    setSaving(true);
    const title = t('Export CSV');
    try {
      const result = await window.api.exportReportTable(name.replace(/[^a-z0-9_-]/gi, '_').slice(0, 180), table(), wallet.address);
      if (useApp.getState().walletEpoch !== walletEpoch) return;
      if (result.ok) pushToast({ title, body: result.path, tone: 'success' });
      else if (!result.cancelled) pushToast({ title, body: result.error, tone: 'error' });
    } catch (error) {
      if (useApp.getState().walletEpoch === walletEpoch) pushToast({ title, body: (error as Error).message, tone: 'error' });
    } finally {
      setSaving(false);
    }
  }
  return (
    <button type="button" className={compact ? 'btn btn-secondary btn-sm' : 'btn btn-secondary'} disabled={disabled || saving} onClick={save} title={title}>
      <MIcon name="download" size={compact ? 14 : 15} />
      {t('Export CSV')}
    </button>
  );
}
