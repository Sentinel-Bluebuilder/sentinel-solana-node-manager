// ─── Text catalogue ───
// Lists every sentence the app can show: t()/msg()/rich() in the window, plus the messages the background
// process sends to it. `node tools/i18n-extract.mjs` rewrites src/renderer/src/i18n/locales/en.json;
// `--check` fails when that file is out of date. tests/unit/i18n.test.ts holds every language to it.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ts = createRequire(import.meta.url)('typescript');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'src/renderer/src/i18n/locales/en.json');

function sources(dir) {
  // Sorted by name: the order differs between Windows and Linux otherwise.
  const entries = fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
  return entries.flatMap((entry) => {
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return sources(rel);
    return /\.tsx?$/.test(entry.name) && !entry.name.endsWith('.d.ts') ? [rel] : [];
  });
}

const parse = (file) => ts.createSourceFile(file, fs.readFileSync(path.join(ROOT, file), 'utf8'), 99, true, file.endsWith('x') ? 4 : 3);

/** 'text', 'a' + 'b' and `node ${x} is down` → "node {x} is down"; undefined for anything else. */
function template(node, used = new Set()) {
  if (ts.isParenthesizedExpression(node)) return template(node.expression, used);
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isTemplateExpression(node)) {
    return node.head.text + node.templateSpans.map((span) => `{${name(span.expression, used)}}${span.literal.text}`).join('');
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    // One set of names for the whole text: two amounts must never share a placeholder.
    const a = template(node.left, used);
    const b = template(node.right, used);
    return a === undefined || b === undefined ? undefined : a + b;
  }
  return undefined;
}

function name(expr, used) {
  const ids = expr.getText().match(/[A-Za-z]\w*/g) ?? [];
  const base = ts.isPropertyAccessExpression(expr) ? expr.name.text : ts.isIdentifier(expr) ? expr.text : (ids.at(-1) ?? 'value');
  let out = base;
  for (let i = 2; used.has(out); i += 1) out = `${base}${i}`;
  used.add(out);
  return out;
}

const readable = (s) => /[A-Za-z]{2,}/.test(s.replace(/\{\w+\}/g, '')) && !s.includes('\n');

function fromRenderer(file, keys) {
  (function visit(node) {
    // PageHeader takes a subtitle but does not show it.
    if (ts.isJsxAttribute(node) && node.name.getText() === 'subtitle') return;
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && ['t', 'msg', 'rich'].includes(node.expression.text)) {
      const key = node.arguments[0] && template(node.arguments[0]);
      if (key && readable(key)) keys.add(key);
    }
    ts.forEachChild(node, visit);
  })(parse(file));
}

// Raw diagnostics (tool output, internal checks) are not for translation: they are quoted in bug reports.
const RAW = /^(?!no node key in|this node is already|no open node on|could not read this|listing extended)[a-z]|^'|^\{(VERSION_FILE|type|what|keys)\}|TOML|dvpnctl|dvpnd init|exec failed|forget-host-key|metrics window|log export|log lines|export format|^Invalid \{label|Missing (node id|positional)|credential field|^Unknown setting|must be a whole number from|must be true or false|JSON object|not devnet|^Transaction \{|^sudo |^exit |base units|"\{type\}"|Connected, but|^Settings must/;

// Command-line help, logs and raw tool output stay in English.
const MAIN_SKIP = /\/(cli-[\w-]+|logger|chain-read|host-scripts?)\.ts$/;
const MAIN_PROPS = new Set(['title', 'subtitle', 'message', 'error', 'reason', 'detail', 'label', 'hint', 'what', 'note', 'body', 'summary', 'blurb', 'unproven']);

function fromMain(file, keys) {
  (function visit(node) {
    if (ts.isCallExpression(node) && /^(log|console)\./.test(node.expression.getText())) return;
    if (ts.isImportDeclaration(node) || ts.isTypeNode(node)) return;
    const s = template(node);
    if (s !== undefined && (healthText(node) || (shown(node) && /^([A-Z{'"]|[a-z]+ )/.test(s) && /[a-z]{2,} /.test(s) && s.length < 420))) {
      if (readable(s)) keys.add(s.trim());
      return;
    }
    ts.forEachChild(node, visit);
  })(parse(file));
}

/** Only text that leaves as an error, a progress step, an event or a named message field. */
function shown(node) {
  for (let child = node, p = node.parent; p; child = p, p = p.parent) {
    if (ts.isNewExpression(p)) return /Error$/.test(p.expression.getText());
    if (ts.isPropertyAssignment(p)) return p.initializer === child && MAIN_PROPS.has(p.name.getText());
    if (ts.isCallExpression(p)) return /^(push|fail|step|notify|finish)$/.test(p.expression.getText()) && p.arguments[p.arguments.length - 1] !== child;
    if (ts.isReturnStatement(p)) return /label|message|reason|text|describe|verdict|explain|plainError/i.test(owner(p));
    if (ts.isConditionalExpression(p) || ts.isParenthesizedExpression(p) || ts.isBinaryExpression(p)) continue;
    return false;
  }
  return false;
}

/** shared/node-health.ts: `h(state, label, tone, detail)` and the "The server …" it puts in front;
 * the change a node is busy with ("A restart") goes into the same sentences. */
function healthText(node) {
  let child = node;
  let p = node.parent;
  while (ts.isConditionalExpression(p) || ts.isBinaryExpression(p)) [child, p] = [p, p.parent];
  if (ts.isConditionalExpression(node.parent) && node.parent.condition === node) return false;
  if (ts.isVariableDeclaration(p)) return p.name.getText() === 'server' && owner(p) === 'nodeHealth';
  if (!ts.isCallExpression(p)) return false;
  const at = p.arguments.indexOf(child);
  return p.expression.getText() === 'h' ? at === 1 || at === 3 : p.expression.getText() === 'configChange.run' && at === 1;
}

function owner(node) {
  for (let p = node; p; p = p.parent) if (ts.isFunctionDeclaration(p)) return p.name?.text ?? '';
  return '';
}

export function extract() {
  const ui = new Set();
  for (const file of sources('src/renderer/src')) if (!file.includes('/i18n/')) fromRenderer(file, ui);
  const main = new Set();
  for (const file of [...sources('src/main'), ...sources('src/shared')]) if (!MAIN_SKIP.test(file)) fromMain(file, main);
  return { ui: [...ui], main: [...main].filter((k) => !ui.has(k) && !RAW.test(k)) };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { ui, main } = extract();
  const json = `${JSON.stringify(Object.fromEntries([...ui, ...main].map((k) => [k, k])), null, 2)}\n`;
  if (process.argv.includes('--check')) {
    if (!fs.existsSync(OUT) || fs.readFileSync(OUT, 'utf8').replace(/\r\n/g, '\n') !== json) {
      console.error('en.json is out of date: run node tools/i18n-extract.mjs');
      process.exit(1);
    }
  } else {
    fs.writeFileSync(OUT, json);
    console.log(`${ui.length} window texts, ${main.length} background messages`);
  }
}
