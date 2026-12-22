import { useApp, type Route } from '../store/app';
import { savedView } from './usage-view';

type ReportRoute = Extract<Route, { name: 'usage' | 'earnings' }>;

export function returnToFleetReport(report: ReportRoute) {
  const { history, goBack, navigate } = useApp.getState();
  const previous = history.at(-1);
  if (previous && previous.name === report.name && !previous.nodeId) {
    goBack();
  } else if (report.name === 'usage') {
    const view = report.view ?? savedView();
    navigate({ name: 'usage', tab: 'Nodes', view: { ...view, filter: { ...view.filter, nodeId: undefined } } });
  } else {
    navigate({ name: 'earnings', tab: 'nodes', range: report.range });
  }
}

export function cameFromNodeReport(previous: Route | undefined, id: string): boolean {
  return (previous?.name === 'usage' || previous?.name === 'earnings') && previous.nodeId === id;
}
