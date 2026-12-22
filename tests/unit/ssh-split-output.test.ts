// ─── Text from a server keeps its letters however the connection cuts it (audit 2026-12-19) ───
// A node's config is read this way and written back: a name cut inside a letter came back damaged.
import { EventEmitter } from 'node:events';
import type { Client } from 'ssh2';
import { expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => '' } }));
const { runRemote } = await import('../../src/main/services/ssh');

function clientThatSends(out: Buffer[], err: Buffer[] = []): Client {
  return {
    exec: (_command: string, ready: (e: undefined, stream: unknown) => void) => {
      const stream = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), close: () => undefined });
      ready(undefined, stream);
      for (const part of out) stream.emit('data', part);
      for (const part of err) stream.stderr.emit('data', part);
      stream.emit('close', 0);
    },
  } as unknown as Client;
}
const cutEverywhere = (text: string): Buffer[] => [...Buffer.from(text)].map((b) => Buffer.from([b]));

it('puts letters cut between two packets together again', async () => {
  const text = 'moniker = "Zürich 東京 🛰"\n';
  const seen: string[] = [];
  const r = await runRemote(clientThatSends(cutEverywhere(text), cutEverywhere('größe')), 'cat config.toml', (t) => seen.push(t));
  expect(r).toEqual({ code: 0, stdout: text, stderr: 'größe' });
  expect(seen.join('')).toBe(`${text}größe`);
});
