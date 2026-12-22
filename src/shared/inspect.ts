// ─── Screen inspection: shared shapes, page catalogue, rule settings ───
// Brief: Desktop/sentinel-design-standard/docs/NODE-MANAGER-SCREEN-INSPECTION.md. How it works: docs/SCREEN-INSPECTION.md.

/** Commands the control port accepts. Nothing else is reachable through it. */
export const INSPECT_COMMANDS = [
  'ui.pages', 'ui.open', 'ui.size', 'ui.theme', 'ui.language', 'ui.data', 'ui.inspect',
  'ui.screenshot', 'ui.hover', 'ui.focus', 'ui.switch', 'ui.state',
] as const;
export type InspectCommand = typeof INSPECT_COMMANDS[number];

/** `live` = the app's own data; the rest are simulation data sets (inside the app, never a second window). */
export const DATA_SETS = ['live', 'normal', 'large', 'tiny', 'empty', 'errors', 'long'] as const;
export type DataSet = typeof DATA_SETS[number];

export const INSPECT_SIZES = [
  { width: 1024, height: 640 },
  { width: 1280, height: 720 },
  { width: 1367, height: 870 },
] as const;

/** A route of the renderer, as plain data. `id: '$first'` = the first node of the open data. */
export type InspectRoute = { name: string } & Record<string, unknown>;

export interface InspectTab {
  id: string;
  title: string;
  /** Merged into the page route. */
  route?: Record<string, unknown>;
  /** Or: click the n-th button inside `selector` (by position, so it works in every language). */
  click?: { selector: string; index: number };
}

export interface InspectPage {
  id: string;
  title: string;
  route: InspectRoute;
  tabs: InspectTab[];
  /** Reached only through something else (a deploy job, no wallet). Listed, opened only when `openable`. */
  openable: boolean;
  note?: string;
}

const tabs = (key: string, list: Array<[string, string]>): InspectTab[] =>
  list.map(([id, title]) => ({ id, title, route: { [key]: id } }));
const clickTabs = (selector: string, list: Array<[string, string]>): InspectTab[] =>
  list.map(([id, title], index) => ({ id, title, click: { selector, index } }));

const NODE_SECTIONS = ['Overview', 'Earnings', 'Usage', 'Network', 'Activity', 'Wallet', 'Settings'];
const USAGE_TABS = ['Overview', 'Nodes', 'Users', 'Sessions', 'History'];
const EARNINGS_TABS: Array<[string, string]> = [
  ['all', 'Overview'], ['nodes', 'Nodes'], ['p2p', 'Direct payments'], ['subscriptions', 'Subscriptions'],
  ['withdrawals', 'Withdrawals'], ['history', 'History'], ['fees', 'Fees'],
];

/** Every page a user can reach from the sidebar, with its tabs. `ui.pages` adds the named simulation states. */
export const INSPECT_PAGES: InspectPage[] = [
  { id: 'overview', title: 'Overview', route: { name: 'overview' }, tabs: [], openable: true },
  { id: 'nodes', title: 'My Nodes', route: { name: 'nodes' }, tabs: [], openable: true },
  {
    id: 'node-details', title: 'Node page', route: { name: 'node-details', id: '$first' }, openable: true,
    tabs: [
      ...NODE_SECTIONS.map(s => ({ id: s.toLowerCase(), title: s, route: { section: s } })),
      { id: 'settings-protocols', title: 'Settings, Protocols', route: { section: 'Settings', setting: 'Protocols' } },
    ],
    note: 'Needs a node in the open data; uses the first one.',
  },
  { id: 'deploy-local', title: 'Deploy Local', route: { name: 'deploy-local' }, tabs: [], openable: true },
  { id: 'deploy-ssh', title: 'Deploy SSH', route: { name: 'deploy-ssh' }, tabs: [], openable: true },
  { id: 'deploy-ssh-batch', title: 'Batch deploy', route: { name: 'deploy-ssh-batch' }, tabs: [], openable: true },
  {
    id: 'progress', title: 'Deploy progress', route: { name: 'progress', jobId: '', moniker: '' }, tabs: [], openable: false,
    note: 'Shown only while a deploy runs; not opened by inspection (it would need a real deploy).',
  },
  { id: 'usage', title: 'Usage', route: { name: 'usage' }, tabs: tabs('tab', USAGE_TABS.map(s => [s, s])), openable: true },
  { id: 'earnings', title: 'Earnings', route: { name: 'earnings' }, tabs: tabs('tab', EARNINGS_TABS), openable: true },
  { id: 'wallet', title: 'Wallet', route: { name: 'wallet' }, tabs: [], openable: true },
  { id: 'manage-docker', title: 'Manage Docker', route: { name: 'manage-docker' }, tabs: [], openable: true },
  { id: 'network', title: 'Network', route: { name: 'network' }, tabs: [], openable: true },
  { id: 'cli', title: 'CLI', route: { name: 'cli' }, tabs: [], openable: true },
  { id: 'activity', title: 'Activity', route: { name: 'activity' }, tabs: [], openable: true },
  { id: 'on-chain-specs', title: 'On-chain specs', route: { name: 'on-chain-specs' }, tabs: [], openable: true },
  { id: 'system', title: 'System', route: { name: 'system' }, tabs: [], openable: true },
  {
    id: 'settings', title: 'Settings', route: { name: 'settings' }, openable: true,
    tabs: tabs('section', [['network', 'Network'], ['runtime', 'Node software'], ['app', 'App'], ['servers', 'Servers']]),
  },
  {
    id: 'github-verify', title: 'GitHub Verify', route: { name: 'github-verify' }, openable: true,
    tabs: clickTabs('nav.report-nav button', [
      ['overview', 'Overview'], ['source', 'Source code'], ['releases', 'Releases'], ['licences', 'Licences'],
      ['standards', 'Standards'], ['yourself', 'Check it yourself'],
    ]),
  },
  { id: 'help', title: 'Help', route: { name: 'help' }, tabs: [], openable: true },
  { id: 'wallet-setup', title: 'Wallet setup', route: { name: 'wallet-setup' }, tabs: [], openable: true, note: 'Shown when no wallet is signed in.' },
];

/** Route names of the renderer's `Route` type. A unit test fails when the catalogue misses one. */
export const ROUTE_NAMES = INSPECT_PAGES.map(p => p.route.name);

// ─── Measurement report (ui.inspect) ───

export interface Box { x: number; y: number; width: number; height: number }
export interface TextSpan { start: number; centre: number; end: number }

export interface CellReport {
  text: string;
  box: Box;
  textAlign: string;
  lines: number;
  cut: boolean;
  slide: boolean;
  span: TextSpan | null;
  mono: boolean;
  flag: boolean;
}

export interface ColumnReport {
  index: number;
  heading: CellReport;
  cells: CellReport[];
}

export interface TableReport {
  selector: string;
  title: string;
  rows: number;
  rowsShown: number;
  rowHeights: number[];
  pager: boolean;
  box: Box;
  columns: ColumnReport[];
}

export interface PageReport {
  at: string;
  route: string;
  window: { width: number; height: number };
  theme: string;
  language: string;
  scrolls: boolean;
  /**
   * Every area that scrolls up and down, the sidebar and open dialogs included. `blank` = scroll range that only shows
   * empty space under the last content; `inside` = the scrolling area around it, when there is one (a scroll in a scroll).
   */
  scrollers: Array<{ selector: string; overflow: number; height: number; blank: number; inside?: string }>;
  /** Areas that scroll sideways. Table and code strips do it on purpose; the page never may. */
  sideways: Array<{ selector: string; overflow: number; page: boolean }>;
  outside: Array<{ selector: string; text: string; box: Box }>;
  unreachable: Array<{ selector: string; text: string }>;
  cardRows: Array<Array<{ selector: string; title: string; box: Box }>>;
  subheadings: Array<{ selector: string; under: string; text: string }>;
  /** Toolbar / page-header buttons that dropped to a second row. */
  wrapped: Array<{ selector: string; buttons: string[] }>;
  tables: TableReport[];
}

// ─── Rules (ids and thresholds from the Design Standard session, 2026-12-16) ───

export type AlignMode = 'start-centre' | 'numbers-end';

/** Columns whose cells hold names or text: start-aligned in mode `start-centre`. Every other column is centred. */
export const TEXT_COLUMNS = [
  'node', 'name', 'moniker', 'location', 'protocol', 'paid by', 'payment type', 'event', 'kind', 'type', 'plan',
  'user', 'provider', 'transaction', 'server', 'address', 'wallet', 'hosting', 'country', 'command',
];

export interface Problem {
  rule: string;
  severity: 'error' | 'warn';
  where: string;
  size: string;
  theme: string;
  data: string;
  selector: string;
  message: string;
  measured: string;
  expected: string;
}

export const problemLine = (p: Problem): string =>
  [p.rule, p.severity, p.where, p.size, p.theme, p.data, p.selector, p.message, `measured=${p.measured} expected=${p.expected}`]
    .map(s => String(s).replace(/[\t\r\n]+/g, ' ')).join('\t');
