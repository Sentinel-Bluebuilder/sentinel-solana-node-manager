import { useMemo, type ReactNode } from 'react';
import type { EarningsRange } from '../../../shared/types';
import type { UsageQuery, UsageSplit } from '../../../shared/usage';
import { ChartLoading, ReportCard, StaleLine } from '../screens/earnings-tabs/parts';
import { UsageFactsStrip, UsageTrendCard } from './UsageTrendCard';
import { t } from '../i18n';
import { UsersChart } from './UsersChart';
import { usageAnswerKey, useUsageData } from '../lib/report-data';
import { connectedOf, nowText, unnamedText } from '../lib/users';

// ─── One node's data, or its users, over time (the node's Overview) ───
// The same card and the same read as the node's Usage tab.

export function NodeUsage({ nodeId, moniker, range, split, onSplit, show, toolbar }: {
  nodeId: string; moniker: string; range: EarningsRange; split: UsageSplit; onSplit: (split: UsageSplit) => void;
  show: 'users' | 'data'; toolbar: ReactNode;
}) {
  const query = useMemo<UsageQuery>(() => ({ measure: 'data', split, filter: { nodeId: [nodeId] }, range }), [nodeId, range, split]);
  const data = useUsageData(query);
  // This card has no line that says which view older figures belong to, so it only shows the one asked for.
  const summary = data.shown && usageAnswerKey(data.shown) === usageAnswerKey(query) ? data.summary : null;
  const pending = data.state === 'error'
    ? <StaleLine onRetry={data.reload} error={data.error} text={summary ? t('The usage could not be read again.') : t('The usage could not be read')} />
    : !summary && <ChartLoading />;
  if (show === 'users') {
    const people = summary?.people;
    return (
      <ReportCard title={t('Users over time')} toolbar={toolbar}>
        {pending}
        {summary && people && <>
          <UsersChart people={people} bucket={summary.bucket} height={220} showLegend note={nowText(connectedOf(people))} />
          {people.unnamed > 0 && <small className="sy-caption">{unnamedText(people.unnamed)}</small>}
        </>}
      </ReportCard>
    );
  }
  return <>
    <UsageTrendCard summary={summary} measure="data" nodeName={id => (id === nodeId ? moniker : id)} split={split} onSplit={onSplit}
      toolbar={toolbar} pending={pending} />
    {summary && <UsageFactsStrip summary={summary} unfilteredLeases={false} />}
  </>;
}
