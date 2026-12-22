import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/snm-test', getVersion: () => '0.0.0', on: () => undefined, isPackaged: false },
  safeStorage: { isEncryptionAvailable: () => false },
  BrowserWindow: { getAllWindows: () => [] },
}));

import { MAIN_COMMANDS } from '../../src/main/services/cli-registry';

// docs/CLI.md must describe exactly the commands and arguments the app has.

const doc = readFileSync(path.resolve(__dirname, '../../docs/CLI.md'), 'utf8').replace(/\r\n/g, '\n');

/** Text under each "### `command`" heading, up to the next heading. */
const sections = new Map<string, string>();
for (const part of doc.split(/^### /m).slice(1)) {
  const name = /^`([^`]+)`/.exec(part)?.[1];
  if (name) sections.set(name, part.split(/^#{1,2} /m)[0]);
}

describe('docs/CLI.md', () => {
  it('documents every command once, and no command that does not exist', () => {
    expect([...sections.keys()].sort()).toEqual(MAIN_COMMANDS.map((c) => c.name).sort());
    expect(doc.match(/^### `/gm)?.length).toBe(MAIN_COMMANDS.length);
  });

  it.each(MAIN_COMMANDS.map((c) => [c.name, c] as const))('%s: same arguments as the app', (name, cmd) => {
    const text = sections.get(name) ?? '';
    const inTable = [...text.matchAll(/^\| `(--[\w-]+|<[\w-]+>)` \| ([^|]+) \|/gm)].map((m) => m[1]);
    const inApp = cmd.args.map((a) => (a.kind === 'positional' ? `<${a.name}>` : `--${a.name}`));
    expect([...inTable].sort()).toEqual([...inApp].sort());

    const usage = /^Usage: `([^\n]+)`$/m.exec(text)?.[1] ?? '';
    expect(usage.split(' ')[0]).toBe(name);
    const known = new Set(inApp);
    for (const [flag] of usage.matchAll(/--[\w-]+/g)) expect(known).toContain(flag);
    expect(text).toContain('\nReturns ');
  });

  it.each(MAIN_COMMANDS.map((c) => [c.name, c] as const))('%s: required arguments are marked', (name, cmd) => {
    const text = sections.get(name) ?? '';
    for (const a of cmd.args) {
      const label = a.kind === 'positional' ? `<${a.name}>` : `--${a.name}`;
      const row = text.split('\n').find((l) => l.startsWith(`| \`${label}\` |`)) ?? '';
      expect(row.split(' | ')[1] === 'yes', `${name} ${label}`).toBe(Boolean(a.required));
    }
  });
});
