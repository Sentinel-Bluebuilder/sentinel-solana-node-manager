// ─── Upload a public export as commits GitHub signs ───
// `git push` leaves commits unsigned and the GitHub Verify page counts the last 20. Commits made through GitHub's API are
// signed by GitHub, so no key has to be kept. Uploads only what differs, deletes what is gone, and makes at least
// <commits> commits (20 the first time, 1 afterwards). File modes are not kept: every new file is a plain one.
//   node tools/publish-public.mjs <export folder> <owner/repo> "<message>" [commits]
// The account is the one of `gh auth token` (or GH_TOKEN). It stops if a commit would show a real e-mail address.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

const [root, repo, message, wanted = '1'] = process.argv.slice(2);
if (!message || !/^[\w.-]+\/[\w.-]+$/.test(repo)) {
  console.error('usage: publish-public.mjs <export folder> <owner/repo> "<message>" [commits]');
  process.exit(2);
}
const token = execFileSync('gh', ['auth', 'token'], { encoding: 'utf8' }).trim();
async function call(url, body) {
  const res = await fetch(`https://api.github.com${url}`, {
    method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${token}`, 'user-agent': 'publish-public' }, ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const json = await res.json();
  if (!res.ok || json.errors) throw new Error(`${url}: ${JSON.stringify(json.errors ?? json).slice(0, 400)}`);
  return json;
}
const blob = (b) => createHash('sha1').update(`blob ${b.length}\0`).update(b).digest('hex');

const files = new Map(readdirSync(root, { recursive: true, withFileTypes: true }).filter((e) => e.isFile())
  .map((e) => path.join(e.parentPath, e.name)).filter((f) => !/[\\/](node_modules|\.git)[\\/]/.test(f))
  .map((f) => [path.relative(root, f).split(path.sep).join('/'), readFileSync(f)]));
let head = (await call(`/repos/${repo}/git/ref/heads/main`)).object.sha;
const tree = await call(`/repos/${repo}/git/trees/${head}?recursive=1`);
if (tree.truncated) throw new Error('the file list of the repository came back incomplete');
const there = new Map(tree.tree.filter((f) => f.type === 'blob').map((f) => [f.path, f.sha]));
const deletions = [...there.keys()].filter((p) => !files.has(p)).map((p) => ({ path: p }));
// Workflows last: the tests start once, on the finished tree.
const late = (p) => (p.startsWith('.github/workflows/') ? 1 : 0);
const changed = [...files].filter(([p, b]) => there.get(p) !== blob(b)).sort(([a], [b]) => late(a) - late(b) || (a < b ? -1 : 1));
if (changed.length + deletions.length === 0) {
  console.log('nothing to upload');
  process.exit(0);
}
const bytes = changed.reduce((n, [, b]) => n + b.length, 0);
const count = Math.min(Math.max(Number(wanted), Math.ceil(bytes / 2_000_000)), Math.max(changed.length, 1));
const parts = Array.from({ length: count }, () => []);
const last = changed.filter(([p]) => late(p));
const rest = changed.filter(([p]) => !late(p));
rest.forEach((f, i) => parts[Math.floor((i * (last.length && count > 1 ? count - 1 : count)) / rest.length)].push(f));
parts[count - 1].push(...last);
for (const [i, part] of parts.entries()) {
  const input = {
    branch: { repositoryNameWithOwner: repo, branchName: 'main' }, expectedHeadOid: head,
    message: { headline: count > 1 ? `${message} (${i + 1} of ${count})` : message },
    fileChanges: { additions: part.map(([p, b]) => ({ path: p, contents: b.toString('base64') })), deletions: i === count - 1 ? deletions : [] },
  };
  const { data } = await call('/graphql', { variables: { input },
    query: 'mutation($input:CreateCommitOnBranchInput!){createCommitOnBranch(input:$input){commit{oid author{email} signature{isValid}}}}' });
  const { commit } = data.createCommitOnBranch;
  if (!/@users\.noreply\.github\.com$/.test(commit.author.email)) throw new Error(`${commit.oid} shows a real e-mail address: stop and set the account's address to private`);
  if (!commit.signature?.isValid) throw new Error(`${commit.oid} is not signed`);
  head = commit.oid;
}
console.log(`${count} signed commits, ${changed.length} files, ${deletions.length} deleted, head ${head}`);
