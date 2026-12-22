import { expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp/snm-test', isPackaged: false, getAppPath: () => '/tmp' } }));
const { stripDockerFrames } = await import('../../src/main/services/docker');

const frame = (text: string): Buffer => {
  const body = Buffer.from(text);
  const head = Buffer.alloc(8);
  head[0] = 1;
  head.writeUInt32BE(body.length, 4);
  return Buffer.concat([head, body]);
};

it('reads whole frames', () => {
  expect(stripDockerFrames(Buffer.concat([frame('one '), frame('two')]))).toBe('one two');
});

// The size was read past the end: an error inside a stream event, which ends the app.
it('does not fail on output cut at any place', () => {
  const all = Buffer.concat([frame('first line\n'), frame('second line\n')]);
  for (let cut = 0; cut <= all.length; cut++) expect(() => stripDockerFrames(all.subarray(0, cut))).not.toThrow();
  expect(stripDockerFrames(all.subarray(0, all.length - 5))).toBe('first line\nsecond ');
  expect(stripDockerFrames(Buffer.from('ok'))).toBe('ok');
});
