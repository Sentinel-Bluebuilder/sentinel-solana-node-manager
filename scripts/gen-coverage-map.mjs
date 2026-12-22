#!/usr/bin/env node
// Phase 0b: completeness map (memory/FINAL-TEST-PLAN.md "Phase 0b").
// Writes memory/COVERAGE-MAP.md from the sources, never by hand.
// Rows: window functions (src/preload/index.ts), CLI commands (MAIN_COMMANDS), screens (App.tsx routes) and dialogs,
// node states, page notices, toasts and confirm dialogs (docs/ALERTS.md), TEST-MATRIX rows, SCENARIOS S0-S14, open
// BUG-HUNT-LIST items and every TEST-LIST item (memory/TEST-LIST.md, owner 12-22).
// A row is a GAP when nothing covers it (see each kind) and tests/coverage-reasons.json gives no reason
// (key `<kind>:<name>`).
// Usage: node scripts/gen-coverage-map.mjs [--check[=kind,kind]]   (exit 1 while a GAP is left in those kinds; all by default)
import { readFileSync, writeFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const root = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const read = (p) => readFileSync(join(root, p), 'utf8');
/** memory/ is left out of the public test copy: its kinds are skipped there, and the run says so. */
const readIf = (p) => {
  if (existsSync(join(root, p))) return read(p);
  console.log(`skipped: ${p} is not here (public test copy)`);
  return null;
};

// ── sources ────────────────────────────────────────────────────────────────
export function preloadFunctions(src) {
  const start = src.indexOf('const api = {');
  if (start < 0) throw new Error('preload: "const api = {" not found');
  const end = src.indexOf('} as const;', start);
  if (end < 0) throw new Error('preload: end of api object not found');
  const out = [];
  let group = null;
  for (const line of src.slice(start, end).split('\n').slice(1)) {
    const g = /^  ([A-Za-z]\w*): \{\s*$/.exec(line);
    if (g) { group = g[1]; continue; }
    if (/^  \},?\s*$/.test(line)) { group = null; continue; }
    const top = /^  ([A-Za-z]\w*):\s*(.*)$/.exec(line);
    if (top && !group) { if (top[1] !== 'platform') out.push({ name: top[1], ipc: ipcOf(top[2]) }); continue; }
    const fn = /^    ([A-Za-z]\w*):\s*(.*)$/.exec(line);
    if (fn && group) out.push({ name: `${group}.${fn[1]}`, ipc: ipcOf(fn[2]) });
  }
  return out;
}
function ipcOf(rest) {
  const m = /IPC(?:_UPDATER)?\.([A-Z0-9_]+)/.exec(rest);
  return m ? m[1] : '';
}

export function cliCommands(src) {
  const start = src.indexOf('export const MAIN_COMMANDS');
  if (start < 0) throw new Error('cli-registry: MAIN_COMMANDS not found');
  return [...src.slice(start).matchAll(/^    name: '([^']+)',$/gm)].map((m) => m[1]);
}

export function screenRoutes(src) {
  return [...src.matchAll(/route\.name === '([a-z-]+)' && \(?\s*<([A-Z]\w*)/g)].map((m) => ({ route: m[1], comp: m[2] }));
}
const DIALOGS = ['ConfirmModal', 'KeySafetyDialog', 'ReconnectServersModal', 'SeedPhraseModal'];

/** Table rows of one `## ` section of a markdown file: arrays of trimmed cells, header and rule rows dropped. */
export function sectionRows(md, heading) {
  const at = md.indexOf(`\n## ${heading}`);
  if (at < 0) throw new Error(`section "${heading}" not found`);
  const end = md.indexOf('\n## ', at + 4);
  const rows = md.slice(at, end < 0 ? undefined : end).split('\n').filter((l) => /^\|/.test(l)).map((l) => l.split('|').slice(1, -1).map((c) => c.trim()));
  return rows.filter((r, i) => !/^-+$/.test(r[0]) && !(rows[i + 1] && /^-+$/.test(rows[i + 1][0])));
}
/** The literal pieces of an alert text a test would contain: no placeholders (N, {x}, <x>), at least 10 characters. */
export function textProbes(text) {
  const out = [];
  for (const alt of text.replace(/\*\*/g, '').replace(/`/g, '').split(' / ')) {
    for (const piece of alt.split(/\{[^}]*\}|<[^>]*>|\bN\b|…|\.\.\./)) {
      const t = piece.trim().replace(/[.:,]$/, '');
      if (t.length >= 10) out.push(t);
    }
  }
  return out;
}

// ── tests ──────────────────────────────────────────────────────────────────
function walk(dir, acc = []) {
  if (!existsSync(join(root, dir))) return acc;
  for (const e of readdirSync(join(root, dir))) {
    if (e === 'node_modules' || e === 'reports') continue;
    const p = join(dir, e);
    const st = statSync(join(root, p));
    if (st.isDirectory()) walk(p, acc);
    else if (/\.(m?[jt]sx?|sh|ps1|ya?ml)$/.test(e) && !/\.json$/.test(e)) acc.push(p);
  }
  return acc;
}
function testFiles() {
  const files = [...walk('tests'), ...walk('.github/workflows')];
  for (const f of walk('src')) if (/\.test\.[jt]sx?$/.test(f)) files.push(f);
  return files.map((f) => ({ path: f.split(sep).join('/'), text: read(f) }));
}
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function namedBy(files, patterns) {
  const hits = [];
  for (const f of files) if (patterns.some((re) => re.test(f.text))) hits.push(f.path);
  return hits;
}
function short(paths) {
  const kinds = new Map();
  for (const p of paths) {
    const k = p.startsWith('tests/e2e/journeys') ? 'journey' : p.startsWith('tests/e2e/campaign') ? 'chaos/lanes'
      : p.startsWith('tests/e2e/cli') ? 'cli-e2e' : p.startsWith('tests/e2e') ? 'e2e'
      : p.startsWith('.github') ? 'workflow' : 'unit';
    if (!kinds.has(k)) kinds.set(k, []);
    kinds.get(k).push(p.split('/').pop());
  }
  return [...kinds].map(([k, v]) => `${k}: ${v.slice(0, 3).join(', ')}${v.length > 3 ? ` +${v.length - 3}` : ''}`).join('; ');
}

// ── build ──────────────────────────────────────────────────────────────────
export function build() {
  const reasonsPath = 'tests/coverage-reasons.json';
  const reasons = existsSync(join(root, reasonsPath)) ? JSON.parse(read(reasonsPath)) : {};
  const files = testFiles();
  const cmds = cliCommands(read('src/main/services/cli-registry.ts'));
  const cmdSet = new Set(cmds);
  const rows = [];
  for (const f of preloadFunctions(read('src/preload/index.ts'))) {
    const [g, fn] = f.name.includes('.') ? f.name.split('.') : [null, f.name];
    const pats = [new RegExp(`api\\.${esc(f.name)}\\b`)];
    if (g) pats.push(new RegExp(`\\b${esc(g)}\\s*:\\s*\\{[^}]*\\b${esc(fn)}\\b`)); // mocked window.api
    if (f.ipc) pats.push(new RegExp(`IPC(?:_UPDATER)?\\.${f.ipc}\\b`));
    pats.push(new RegExp(`['"]${esc(f.name)}['"]\\s*[:\\]]`)); // an api stub keyed by the full name ({ 'nodes.exportKeyFile': fn })
    if (!g) pats.push(new RegExp(`stubGlobal\\('api',\\s*\\{[^}]*\\b${esc(f.name)}\\b`)); // a top-level function in a stubbed api
    const hits = namedBy(files, pats);
    const viaCli = cmdSet.has(f.name) ? `CLI ${f.name} (cli-os.yml, all 129)` : '';
    const reason = reasons[`window:${f.name}`] ?? '';
    const where = [short(hits), viaCli].filter(Boolean).join('; ');
    rows.push({ kind: 'window', name: f.name, extra: f.ipc, where, reason, gap: !where && !reason });
  }
  for (const c of cmds) {
    const hits = namedBy(files, [new RegExp(`['"\`\\s]${esc(c)}['"\`\\s]`)]);
    const reason = reasons[`cli:${c}`] ?? '';
    // tests/e2e/cli-args.mjs walks every MAIN_COMMANDS option (cli-os.yml), so no CLI row is ever a gap
    const where = [short(hits), 'cli-os.yml (every option)'].filter(Boolean).join('; ');
    rows.push({ kind: 'cli', name: c, extra: '', where, reason, gap: false });
  }
  const add = (kind, name, extra, hits, own = '') => {
    const reason = reasons[`${kind}:${name}`] ?? '';
    const where = [short(hits), own].filter(Boolean).join('; ');
    rows.push({ kind, name, extra, where, reason, gap: !where && !reason });
  };
  // Screens and dialogs: a renderer test imports it, or a journey or test names its route.
  for (const { route, comp } of screenRoutes(read('src/renderer/src/App.tsx'))) {
    add('screen', route, comp, namedBy(files, [new RegExp(`screens/${esc(comp)}['"]`), new RegExp(`['"\`]${esc(route)}['"\`]`)]));
  }
  for (const d of DIALOGS) add('dialog', d, '', namedBy(files, [new RegExp(`\\b${d}\\b`)]));
  // Alerts: a test contains the words (any literal piece of any alternative).
  const alerts = read('docs/ALERTS.md');
  const byText = (text) => {
    const probes = textProbes(text);
    return probes.length ? namedBy(files, probes.map((t) => new RegExp(esc(t)))) : [];
  };
  for (const r of sectionRows(alerts, 'Node state')) add('state', r[0].replace(/\*\*/g, ''), r[1], byText(r[0]));
  for (const r of sectionRows(alerts, 'Page notices')) add('notice', r[1], r[0], byText(r[1]));
  const toastSec = sectionRows(alerts, 'Toasts');
  const confirmAt = alerts.indexOf('All confirm dialogs');
  for (const r of toastSec) {
    if (r.length < 3 || r[0] === 'File') continue;
    const kind = alerts.indexOf(`| ${r[0]} | ${r[1]} |`, confirmAt) > confirmAt ? 'confirm' : 'toast';
    add(kind, r[1], r[0].replace(/`/g, ''), byText(r[1]));
  }
  // TEST-MATRIX: closed when its State says pass or not possible here, or a results row (above section A) names it.
  const matrix = readIf('memory/TEST-MATRIX.md') ?? '\n## A.';
  const results = matrix.slice(0, matrix.indexOf('\n## A.'));
  const cited = new Set([...results.matchAll(/^\|([^|]*)\|/gm)].flatMap((m) => m[1].match(/\b[A-P]\d+\b/g) ?? []));
  for (const l of matrix.slice(matrix.indexOf('\n## A.')).split('\n')) {
    const m = /^\| ?([A-P]\d+) \|/.exec(l);
    if (!m) continue;
    const state = l.split('|').slice(1, -1).pop().trim();
    const own = /^(pass|not possible)/i.test(state) ? `state: ${state.slice(0, 40)}` : cited.has(m[1]) ? 'results row in TEST-MATRIX' : '';
    add('matrix', m[1], state.slice(0, 30), [], own);
  }
  for (const m of (readIf('scripts/e2e/nm032/SCENARIOS.md') ?? '').matchAll(/^## (S\d+) — (.*)$/gm)) add('scenario', m[1], m[2].slice(0, 50), []);
  for (const l of (readIf('memory/BUG-HUNT-LIST.md') ?? '').split('\n')) {
    const m = /^\| ?([A-Z]+\d+) \|(.*)\| (KNOWN|UNPROVEN|SUSPECT) \|/.exec(l);
    if (m) add('bug', m[1], m[3], []);
  }
  // TEST-LIST: covered when its status says done, or it is labelled not possible on Actions.
  for (const l of (readIf('memory/TEST-LIST.md') ?? '').split('\n')) {
    const m = /^\| ([A-M]\d+) \| (.*?) \| (.*) \|$/.exec(l);
    if (!m) continue;
    add('list', m[1], m[2].slice(0, 50), [], /^done/.test(m[3]) ? m[3].slice(0, 60) : '');
  }
  return rows;
}

function render(rows) {
  const by = (k) => rows.filter((r) => r.kind === k);
  const gaps = rows.filter((r) => r.gap);
  const KINDS = [['window', 'Window functions', 'function'], ['cli', 'CLI commands', 'command'], ['screen', 'Screens', 'route'],
    ['dialog', 'Dialogs', 'component'], ['state', 'Node states (ALERTS)', 'state'], ['notice', 'Page notices (ALERTS)', 'notice'],
    ['toast', 'Toasts (ALERTS)', 'text'], ['confirm', 'Confirm dialogs (ALERTS)', 'text'], ['matrix', 'TEST-MATRIX rows', 'id'],
    ['scenario', 'SCENARIOS', 'id'], ['bug', 'Open BUG-HUNT-LIST items', 'id'], ['list', 'TEST-LIST items', 'id']];
  const table = (list, head) => [
    `| ${head} | detail | tested by | reason if not on Actions |`, '|---|---|---|---|',
    ...list.map((r) => `| \`${r.name.replace(/\|/g, '/')}\` | ${(r.extra || '').replace(/\|/g, '/')} | ${r.gap ? '**GAP**' : r.where} | ${r.reason} |`),
  ].join('\n');
  return [
    '# Coverage map (phase 0b)', '',
    'Generated by `scripts/gen-coverage-map.mjs`. Do not edit by hand: add a test, or a reason in',
    '`tests/coverage-reasons.json` (key `window:<name>` / `cli:<name>`), then regenerate.', '',
    `Rows: ${rows.length}. GAPs: ${gaps.length}.`, '',
    '| kind | rows | gaps |', '|---|---|---|',
    ...KINDS.map(([k, title]) => `| ${title} | ${by(k).length} | ${by(k).filter((r) => r.gap).length} |`), '',
    ...KINDS.flatMap(([k, title, head]) => [`## ${title} (${by(k).length})`, '', table(by(k), head), '']),
  ].join('\n');
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('gen-coverage-map.mjs')) {
  const rows = build();
  if (existsSync(join(root, 'memory'))) writeFileSync(join(root, 'memory/COVERAGE-MAP.md'), render(rows));
  const gaps = rows.filter((r) => r.gap);
  console.log(`rows ${rows.length}, gaps ${gaps.length}`);
  const per = {};
  for (const g of gaps) per[g.kind] = (per[g.kind] ?? 0) + 1;
  console.log('gaps per kind', JSON.stringify(per));
  const check = process.argv.find((a) => a === '--check' || a.startsWith('--check='));
  if (check) {
    const kinds = check.includes('=') ? check.split('=')[1].split(',') : null;
    const bad = gaps.filter((g) => !kinds || kinds.includes(g.kind));
    if (bad.length) { console.log(`${bad.length} gap(s) in ${kinds ? kinds.join(',') : 'all kinds'}`); process.exit(1); }
  }
}
