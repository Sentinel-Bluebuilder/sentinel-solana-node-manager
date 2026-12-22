import { describe, expect, it } from 'vitest';
import { batchFunding, serverBlocks, singleServerPort, MAX_BATCH_ROWS, maxFirstPort, nextPortForHost, overlappingRowIds, parseBatchCsv, respacePorts, runHostPool, usesOnlyPublicRpc } from '../../src/renderer/src/lib/batch-pool';
import { nodePortCount } from '../../src/shared/port-block';

// ─── Batch deploy: several servers at once, never two deploys on one server ───

const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));

function recorder() {
  const log: string[] = [];
  let live = 0;
  let peak = 0;
  const liveHosts = new Map<string, number>();
  let hostClash = false;
  const run = (ms: number, fail?: string) => async (item: { id: string; host: string }) => {
    live++;
    peak = Math.max(peak, live);
    const h = item.host.trim().toLowerCase();
    liveHosts.set(h, (liveHosts.get(h) ?? 0) + 1);
    if ((liveHosts.get(h) ?? 0) > 1) hostClash = true;
    log.push(`${item.id}:in`);
    await tick(ms);
    log.push(`${item.id}:out`);
    liveHosts.set(h, (liveHosts.get(h) ?? 1) - 1);
    live--;
    if (fail === item.id) throw new Error(`${item.id} failed`);
  };
  return { log, run, peak: () => peak, hostClash: () => hostClash };
}

describe('runHostPool', () => {
  it('runs different servers at the same time, up to the limit', async () => {
    const r = recorder();
    const items = Array.from({ length: 8 }, (_, i) => ({ id: `n${i}`, host: `10.0.0.${i}` }));
    const t0 = Date.now();
    await runHostPool(items, 4, r.run(40));
    expect(r.peak()).toBe(4);
    expect(r.log.filter((l) => l.endsWith(':out'))).toHaveLength(8);
    // 8 items, 4 at a time, 40 ms each: two waves, far less than 8 × 40 ms one by one.
    expect(Date.now() - t0).toBeLessThan(8 * 40);
  });

  it('never runs two deploys on the same server at once', async () => {
    const r = recorder();
    const items = [
      { id: 'a1', host: '1.1.1.1' },
      { id: 'a2', host: '1.1.1.1 ' },
      { id: 'b1', host: '2.2.2.2' },
      { id: 'a3', host: '1.1.1.1' },
      { id: 'c1', host: '3.3.3.3' },
    ];
    await runHostPool(items, 10, r.run(20));
    expect(r.hostClash()).toBe(false);
    expect(r.peak()).toBe(3); // one per distinct server
    // The same server's nodes still go in list order.
    const order = r.log.filter((l) => l.startsWith('a') && l.endsWith(':in'));
    expect(order).toEqual(['a1:in', 'a2:in', 'a3:in']);
  });

  it('limit 1 is the old one-at-a-time behaviour', async () => {
    const r = recorder();
    await runHostPool([{ id: 'x', host: 'h1' }, { id: 'y', host: 'h2' }], 1, r.run(10));
    expect(r.log).toEqual(['x:in', 'x:out', 'y:in', 'y:out']);
  });

  it('a failed deploy does not stop the others', async () => {
    const r = recorder();
    const items = ['p', 'q', 'r'].map((id, i) => ({ id, host: `h${i}` }));
    await runHostPool(items, 2, r.run(10, 'p'));
    expect(r.log.filter((l) => l.endsWith(':out')).sort()).toEqual(['p:out', 'q:out', 'r:out']);
  });

  it('a stop lets running deploys finish and starts nothing new', async () => {
    const r = recorder();
    let stop = false;
    const items = Array.from({ length: 6 }, (_, i) => ({ id: `s${i}`, host: `h${i}` }));
    const done = runHostPool(items, 2, r.run(30), () => stop);
    await tick(10);
    stop = true;
    await done;
    expect(r.log).toEqual(['s0:in', 's1:in', 's0:out', 's1:out']);
  });
});

describe('batchFunding', () => {
  it('needs 0.06 SOL and 1 tDVPN per node', () => {
    expect(batchFunding(10, 1, 100)).toEqual({ needSol: 0.6, needDvpn: 10, ok: true, affordable: 10 });
  });

  it('reports the shortfall and how many nodes the wallet covers', () => {
    const f = batchFunding(1000, 8, 731_000);
    expect(f.ok).toBe(false);
    expect(f.needSol).toBe(60);
    expect(f.affordable).toBe(133);
  });

  it('tDVPN can be the limit too', () => {
    expect(batchFunding(5, 10, 3)).toMatchObject({ ok: false, affordable: 3 });
  });
});

describe('nextPortForHost', () => {
  it('a fresh server starts at 41000; the next node takes the next block', () => {
    expect(nextPortForHost([], 5)).toBe(41000);
    expect(nextPortForHost([41000], 5)).toBe(41005);
    expect(nextPortForHost([41000, 41005], 5)).toBe(41010);
  });

  it('fills a gap a removed row left, and skips a block a custom port overlaps', () => {
    expect(nextPortForHost([41000, 41010], 5)).toBe(41005);
    expect(nextPortForHost([41003], 5)).toBe(41010);
  });

  it('multi-protocol blocks are wider', () => {
    expect(nextPortForHost([41000], 8)).toBe(41008);
  });
});

describe('usesOnlyPublicRpc', () => {
  it('the free devnet endpoint (or nothing set) is public; any own endpoint is not', () => {
    expect(usesOnlyPublicRpc(undefined)).toBe(true);
    expect(usesOnlyPublicRpc(['https://api.devnet.solana.com'])).toBe(true);
    expect(usesOnlyPublicRpc(['https://devnet.helius-rpc.com/?api-key=x'])).toBe(false);
    expect(usesOnlyPublicRpc(['https://api.devnet.solana.com', 'https://my.rpc'])).toBe(false);
  });
});

// ─── Scale: a full 1,000-row batch ───
describe('a 1,000-node batch', () => {
  it('is allowed', () => {
    expect(MAX_BATCH_ROWS).toBe(1000);
  });

  it('runs at most N at once, never two on one server, and every node gets a valid port', async () => {
    // 100 servers × 10 nodes, listed server by server like a pasted CSV.
    const ports = new Map<string, number[]>();
    const items = Array.from({ length: 1000 }, (_, i) => {
      const host = `10.0.${Math.floor(i / 10)}.1`;
      const taken = ports.get(host) ?? [];
      const port = nextPortForHost(taken, 5);
      ports.set(host, [...taken, port]);
      return { id: `n${i}`, host, port };
    });
    for (const it of items) {
      expect(it.port).toBeGreaterThanOrEqual(1024);
      expect(it.port + 4).toBeLessThanOrEqual(65535);
    }
    expect(Math.max(...items.map((i) => i.port))).toBe(41045); // 10 per server: blocks 41000…41045

    let live = 0;
    let peak = 0;
    const busy = new Set<string>();
    let clash = false;
    let done = 0;
    await runHostPool(items, 20, async (item) => {
      if (busy.has(item.host)) clash = true;
      busy.add(item.host);
      live++;
      peak = Math.max(peak, live);
      await new Promise((r) => setTimeout(r, 1));
      live--;
      busy.delete(item.host);
      done++;
    });
    expect(done).toBe(1000);
    expect(peak).toBe(20);
    expect(clash).toBe(false);
  });
});

describe('parseBatchCsv', () => {
  it('skips column names on the first line only', () => {
    const names = 'host, user, sshPort, moniker, nodePort';
    expect(parseBatchCsv(`\uFEFF\n${names}\n1.1.1.1`, 65531).lines.map((l) => l.host)).toEqual(['1.1.1.1']);
    expect(parseBatchCsv(`1.1.1.1\n${names}`, 65531).problems).toEqual([{ line: 2, kind: 'ssh-port', value: 'sshPort' }]);
  });

  it('reports bad values with their line in the pasted text, empty lines counted', () => {
    const { lines, problems } = parseBatchCsv('1.1.1.1\r\n\r\n2.2.2.2, root, 22.5\r\n, root\r\n3.3.3.3, root, 22, a, 80\r\n4.4.4.4, root, , b, 65531', 65531);
    expect(lines.map((l) => l.host)).toEqual(['1.1.1.1', '4.4.4.4']);
    expect(problems.map((p) => [p.line, p.kind])).toEqual([[3, 'ssh-port'], [4, 'host'], [5, 'node-port']]);
  });
});

// All six protocols are ticked by default on the batch screen (owner 12-21): an 11-port block, not 5.
describe('port blocks when the protocols change', () => {
  const ALL = nodePortCount(['wireguard', 'amneziawg', 'v2ray', 'xray', 'openvpn', 'hysteria2']);
  const row = (id: string, host: string, nodePort: number) => ({ id, host, nodePort });

  it('all six protocols take 11 ports, and the last first port moves down with them', () => {
    expect(ALL).toBe(11);
    expect(maxFirstPort(5)).toBe(65531);
    expect(maxFirstPort(ALL)).toBe(65525);
  });
  it('two nodes 5 apart on one server overlap once the block is 11', () => {
    const rows = [row('a', 'S1', 41000), row('b', 's1 ', 41005), row('c', 'other', 41000)];
    expect(overlappingRowIds(rows, 5).size).toBe(0);
    expect([...overlappingRowIds(rows, ALL)].sort()).toEqual(['a', 'b']);
  });
  it('rows without a server are never called overlapping', () => {
    expect(overlappingRowIds([row('a', '', 41000), row('b', ' ', 41000)], ALL).size).toBe(0);
  });
  it('re-spacing moves only the later clashing row, to the next free block of that server', () => {
    const moved = respacePorts([row('a', 's1', 41000), row('b', 's1', 41005), row('c', 's2', 41005)], ALL);
    expect([...moved]).toEqual([['b', 41011]]);
  });
  it('a row that is deploying or deployed is never moved; the next one makes room around it', () => {
    const moved = respacePorts([row('a', 's1', 41000), row('b', 's1', 41005), row('c', 's1', 41011)], ALL, (id) => id !== 'b');
    expect(moved.get('b')).toBeUndefined();
    expect(moved.get('c')).toBe(41022);
  });
  it('a port too high for the bigger block moves down to a free one', () => {
    expect(respacePorts([row('a', 's1', 65530)], ALL).get('a')).toBe(41000);
  });
  it('nothing moves when nothing clashes', () => {
    expect(respacePorts([row('a', 's1', 41000), row('b', 's1', 41011)], ALL).size).toBe(0);
  });
});

// D1 (category hunt 4b): batch ports came from the batch's own rows only. Nodes already on that server must count,
// each with its own block (old single-protocol nodes have 5 ports, multi-protocol ones their portCount), or row 1 on a
// used server gets 41000 and the deploy refuses it with "Ports overlap".
describe('nodes already on the server (D1)', () => {
  const row = (id: string, host: string, nodePort: number) => ({ id, host, nodePort });
  const node = (host: string, port: number, portCount?: number, extra: Record<string, unknown> = {}) =>
    ({ target: 'remote' as const, host, port, ...(portCount === undefined ? {} : { portCount }), ...extra });

  it('serverBlocks keeps remote nodes that hold their ports, each with its own block size', () => {
    const blocks = serverBlocks([
      node('S1', 41000),
      node('s1', 41005, 11),
      { target: 'local' as const, port: 41000 },
      node('s1', 42000, undefined, { removalStage: 'close' }),
      node('s1', 43000, undefined, { removalStage: 'stop' }),
    ]);
    expect(blocks).toEqual([
      { host: 's1', port: 41000, size: 5 },
      { host: 's1', port: 41005, size: 11 },
      { host: 's1', port: 43000, size: 5 },
    ]);
  });
  it('the first new row on a used server skips the node there, with that node\'s own block size', () => {
    expect(nextPortForHost([], 5, [{ port: 41000, size: 5 }])).toBe(41005);
    expect(nextPortForHost([], 5, [{ port: 41000, size: 11 }])).toBe(41015);
    expect(nextPortForHost([], 11, [{ port: 41000, size: 5 }])).toBe(41011);
    expect(nextPortForHost([41005], 5, [{ port: 41000, size: 5 }])).toBe(41010);
  });
  it('a row typed onto a node\'s ports is marked overlapping; another server is not', () => {
    const existing = [{ host: 's1', port: 41000, size: 11 }];
    expect([...overlappingRowIds([row('a', 'S1 ', 41010)], 5, existing)]).toEqual(['a']);
    expect(overlappingRowIds([row('a', 's2', 41000), row('b', 's1', 41011)], 5, existing).size).toBe(0);
  });
  it('re-spacing moves a row off a node already on the server', () => {
    const existing = [{ host: 's1', port: 41000, size: 5 }];
    const moved = respacePorts([row('a', 's1', 41000), row('b', 's1', 41005)], 5, () => true, existing);
    expect([...moved]).toEqual([['a', 41010]]);
  });
});

// Phase 4b-D sweep, D2: the one-server SSH deploy screen always offered 41000, so on a server already running a node the
// deploy was refused ("Ports overlap") and the screen never said so beforehand.
describe('single-server deploy: the first port counts the nodes already on that server', () => {
  const nodes = [
    { target: 'remote' as const, host: 'S1', port: 41000 },
    { target: 'remote' as const, host: 's1', port: 41005, portCount: 11 },
    { target: 'remote' as const, host: 's2', port: 41000, removalStage: 'close' },
  ];
  it('suggests the first free block on that server, 41000 on a fresh one', () => {
    expect(singleServerPort(nodes, ' s1 ', 5).suggested).toBe(41020);
    expect(singleServerPort(nodes, 's2', 5).suggested).toBe(41000);
    expect(singleServerPort(nodes, '', 11).suggested).toBe(41000);
  });
  it('names the node block a typed port overlaps, before the deploy is tried', () => {
    expect(singleServerPort(nodes, 's1', 5, 41010).clash).toEqual({ port: 41005, size: 11 });
    expect(singleServerPort(nodes, 's1', 5, 41016).clash).toBeUndefined();
    expect(singleServerPort(nodes, 's3', 5, 41000).clash).toBeUndefined();
  });
});
