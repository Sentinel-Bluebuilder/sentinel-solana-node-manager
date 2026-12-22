import { describe, expect, it } from 'vitest';
import {
  PORT_BLOCK_SIZE,
  PROTOCOLS,
  blockSizeFor,
  blocksOverlap,
  nodeBlockSize,
  nodeProtocols,
  normalizeProtocols,
  parseProtocolList,
  protocolMask,
  protocolPortNeed,
  protocolsFromBits,
  type ServiceType,
} from '../../src/main/services/chain';
import {
  allocateServicePorts,
  getKey,
  patchNodeConfig,
  pinServicePorts,
  removeKey,
} from '../../src/main/services/node-config';

// ─── Helpers ───

const ALL = PROTOCOLS.map((p) => p.type);

/** Every non-empty subset of the six protocols (63), each in PROTOCOLS order. */
function allCombos(): ServiceType[][] {
  const out: ServiceType[][] = [];
  for (let m = 1; m < 1 << ALL.length; m++) out.push(ALL.filter((_, i) => (m & (1 << i)) !== 0));
  return out;
}

const NODE = `country = 'US'
service = 'wireguard'

[api]
hosts = ['1.2.3.4']
port = 20000
`;

const XRAY = `api_port = 27224

[[inbounds]]
port = 42380
protocol = 'vless'
security = 'tls'
transport = 'ws'

[[inbounds]]
port = 23010
protocol = 'vmess'
security = 'tls'
transport = 'grpc'

[[inbounds]]
port = 12877
protocol = 'vless'
security = 'reality'
transport = 'tcp'

[inbounds.reality]
dest = 'www.apple.com:443'
`;

// ─── Protocol lists ───

describe('normalizeProtocols', () => {
  it('keeps order, so the first is the primary', () => {
    expect(normalizeProtocols(['v2ray', 'wireguard'])).toEqual(['v2ray', 'wireguard']);
  });
  it('rejects an empty list, repeats and unknown names', () => {
    expect(() => normalizeProtocols([])).toThrow(/at least one/);
    expect(() => normalizeProtocols(['wireguard', 'wireguard'])).toThrow(/twice/);
    expect(() => normalizeProtocols(['wireguard', 'ipsec'])).toThrow(/Unknown protocol/);
  });
  it('parses the CLI form', () => {
    expect(parseProtocolList(' wireguard , v2ray ')).toEqual(['wireguard', 'v2ray']);
    expect(() => parseProtocolList(' , ')).toThrow(/at least one/);
  });
});

// ─── On-chain mask ───

describe('protocolMask / protocolsFromBits', () => {
  it('a single protocol is its own bit (unchanged from one-protocol nodes)', () => {
    for (const p of PROTOCOLS) expect(protocolMask([p.type])).toBe(p.bit);
  });
  it('round-trips all 63 combinations', () => {
    for (const combo of allCombos()) {
      const mask = protocolMask(combo);
      expect(protocolsFromBits(mask).map((p) => p.type)).toEqual(combo);
    }
  });
  it('all six bits are distinct', () => {
    expect(new Set(PROTOCOLS.map((p) => p.bit)).size).toBe(6);
    expect(protocolMask(ALL)).toBe(PROTOCOLS.reduce((m, p) => m | p.bit, 0));
  });
});

// ─── Port blocks ───

describe('blockSizeFor', () => {
  it('one protocol keeps the five-port block', () => {
    for (const t of ALL) expect(blockSizeFor([t])).toBe(PORT_BLOCK_SIZE);
  });
  it('several: api + each protocol\'s ports', () => {
    expect(blockSizeFor(['wireguard', 'v2ray'])).toBe(1 + 1 + 3);
    expect(blockSizeFor(ALL)).toBe(1 + 1 + 1 + 3 + 3 + 1 + 1);
  });
});

describe('allocateServicePorts', () => {
  it('one protocol: shares the four service ports (switchable in place)', () => {
    const { api, byType } = allocateServicePorts(20000, ['xray'], 5);
    expect(api).toBe(20000);
    expect(byType.get('xray')).toEqual([20001, 20002, 20003, 20004]);
  });

  it('every combination: no shared port, all inside the block, api first', () => {
    for (const combo of allCombos()) {
      if (combo.length < 2) continue;
      const size = blockSizeFor(combo);
      const { api, byType } = allocateServicePorts(30000, combo, size);
      const used = combo.flatMap((t) => byType.get(t) ?? []);
      expect(api).toBe(30000);
      expect(new Set(used).size).toBe(used.length);
      expect(used.includes(api)).toBe(false);
      for (const p of used) expect(p >= 30001 && p < 30000 + size).toBe(true);
      for (const t of combo) expect(byType.get(t)).toHaveLength(protocolPortNeed(t));
    }
  });

  it('fails loudly when the block is too small for the set', () => {
    expect(() => allocateServicePorts(20000, ['xray', 'v2ray'], 5)).toThrow(/no room/);
  });

  it('an inbound protocol fits its slice after REALITY is stripped', () => {
    const { byType } = allocateServicePorts(20000, ['wireguard', 'xray'], blockSizeFor(['wireguard', 'xray']));
    const pinned = pinServicePorts('xray', XRAY, byType.get('xray') ?? []);
    expect(pinned.publicPorts).toEqual([20002, 20003]);
  });
});

describe('blocksOverlap', () => {
  it('detects any shared port, with blocks of different sizes', () => {
    expect(blocksOverlap(20000, 5, 20004, 5)).toBe(true);
    expect(blocksOverlap(20000, 5, 20005, 5)).toBe(false);
    expect(blocksOverlap(20000, 11, 20010, 5)).toBe(true);
    expect(blocksOverlap(20010, 5, 20000, 11)).toBe(true);
    expect(blocksOverlap(20000, 11, 20011, 5)).toBe(false);
  });
});

describe('stored node defaults (records from before multi-protocol)', () => {
  it('an old record serves its one protocol with the five-port block', () => {
    expect(nodeProtocols({ serviceType: 'openvpn' })).toEqual(['openvpn']);
    expect(nodeBlockSize({})).toBe(5);
  });
  it('a multi-protocol record keeps its list and size', () => {
    expect(nodeProtocols({ serviceType: 'wireguard', serviceTypes: ['wireguard', 'v2ray'] })).toEqual(['wireguard', 'v2ray']);
    expect(nodeBlockSize({ portCount: 5 + 0 })).toBe(5);
    expect(nodeBlockSize({ portCount: 9 })).toBe(9);
  });
});

// ─── Node config ───

describe('patchNodeConfig services', () => {
  it('several: primary in `service`, full list in `services`', () => {
    const out = patchNodeConfig(NODE, { services: ['v2ray', 'wireguard'] });
    expect(getKey(out, '', 'service')).toBe('v2ray');
    expect(getKey(out, '', 'services')).toBe("['v2ray', 'wireguard']");
    expect(getKey(out, 'api', 'port')).toBe('20000');
  });
  it('back to one: `services` line removed, `service` set', () => {
    const multi = patchNodeConfig(NODE, { services: ['v2ray', 'wireguard'] });
    const single = patchNodeConfig(multi, { services: ['openvpn'] });
    expect(getKey(single, '', 'service')).toBe('openvpn');
    expect(getKey(single, '', 'services')).toBeUndefined();
  });
  it('one protocol on a fresh file writes no `services` line (single nodes unchanged)', () => {
    const out = patchNodeConfig(NODE, { services: ['wireguard'] });
    expect(out).toBe(NODE);
  });
  it('rejects an empty list', () => {
    expect(() => patchNodeConfig(NODE, { services: [] })).toThrow(/at least one/);
  });
});

describe('removeKey', () => {
  it('removes only the key in the named section', () => {
    const toml = "services = ['a']\n\n[api]\nservices = 'keep'\n";
    expect(removeKey(toml, '', 'services')).toBe("\n[api]\nservices = 'keep'\n");
    expect(removeKey(toml, 'api', 'services')).toBe("services = ['a']\n\n[api]\n");
  });
  it('is a no-op when absent', () => {
    expect(removeKey(NODE, '', 'services')).toBe(NODE);
  });
});

describe('deploy screens and main process agree on the port block', () => {
  it('nodePortCount matches blockSizeFor for all 63 protocol sets', async () => {
    const { nodePortCount } = await import('../../src/shared/port-block');
    const all = ['wireguard', 'v2ray', 'openvpn', 'amneziawg', 'xray', 'hysteria2'] as const;
    for (let mask = 1; mask < 64; mask++) {
      const set = all.filter((_, i) => mask & (1 << i));
      expect(nodePortCount(set)).toBe(blockSizeFor([...set]));
    }
  });
});

describe('rate-limited chain reads', () => {
  it('recognises the public RPC 429 and nothing else', async () => {
    const { isRateLimited } = await import('../../src/main/services/dvpnctl');
    expect(isRateLimited('Code: (int) 429, Message: "Connection rate limits exceeded"')).toBe(true);
    expect(isRateLimited('transient rpc error: rpc error 429')).toBe(true);
    expect(isRateLimited('account not found')).toBe(false);
    expect(isRateLimited('slot 4290001 confirmed')).toBe(false);
    // The first import of dvpnctl loads its whole module graph: 7 s on a shared macOS runner (CI 12-19).
  }, 30_000);
});

describe('multi-protocol needs node image 0.3.8 or later', () => {
  it('reads prebuilt versions and compares them', async () => {
    const { prebuiltImageVersion, imageRunsMultiProtocol } = await import('../../src/shared/node-image');
    expect(prebuiltImageVersion('node-manager/dvpnd:prebuilt-0.3.8')).toEqual([0, 3, 8]);
    expect(prebuiltImageVersion('node-manager/dvpnd:devnet-1a2b3c')).toBeNull();
    expect(prebuiltImageVersion(undefined)).toBeNull();
    expect(imageRunsMultiProtocol('node-manager/dvpnd:prebuilt-0.3.7')).toBe(false);
    expect(imageRunsMultiProtocol('node-manager/dvpnd:prebuilt-0.3.8')).toBe(true);
    expect(imageRunsMultiProtocol('node-manager/dvpnd:prebuilt-0.3.10')).toBe(true);
    expect(imageRunsMultiProtocol('node-manager/dvpnd:prebuilt-0.4.0')).toBe(true);
    expect(imageRunsMultiProtocol('node-manager/dvpnd:prebuilt-1.0.0')).toBe(true);
    expect(imageRunsMultiProtocol('node-manager/dvpnd:prebuilt-0.2.9')).toBe(false);
    expect(imageRunsMultiProtocol('node-manager/dvpnd:devnet-abc')).toBe(false);
  });
});
