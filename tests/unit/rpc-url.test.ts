import { describe, expect, it } from 'vitest';
import { isValidRpcUrl, maskRpcUrl, unmaskRpcUrls } from '../../src/shared/rpc-url';

const HELIUS = 'https://devnet.helius-rpc.com/?api-key=11111111-2222-3333-4444-555555555555';
const HELIUS_2 = 'https://devnet.helius-rpc.com/?api-key=11111111-2222-3333-4444-666666666666';
const ALCHEMY = 'https://solana-devnet.g.alchemy.com/v2/AbCdEfGhIjKlMnOpQrStUv';
const QUICKNODE = 'https://some-name.solana-devnet.quiknode.pro/0123456789abcdef0123456789abcdef/';
const LOGIN = 'https://user:password@rpc.example.com/path';
const PLAIN = 'https://api.devnet.solana.com';

describe('RPC addresses', () => {
  it('are shown without their key', () => {
    expect(maskRpcUrl(HELIUS)).toBe('https://devnet.helius-rpc.com/?api-key=••••5555');
    expect(maskRpcUrl(ALCHEMY)).toBe('https://solana-devnet.g.alchemy.com/v2/••••StUv');
    expect(maskRpcUrl(QUICKNODE)).toBe('https://some-name.solana-devnet.quiknode.pro/••••cdef/');
    expect(maskRpcUrl(LOGIN)).not.toMatch(/user|password/);
    expect(maskRpcUrl(PLAIN)).toBe(PLAIN);
    expect(maskRpcUrl('http://127.0.0.1:8899')).toBe('http://127.0.0.1:8899');
  });

  it('come back as they are on record after any change of the list', () => {
    const stored = [HELIUS, HELIUS_2, ALCHEMY, PLAIN];
    const shown = stored.map(maskRpcUrl);
    expect(unmaskRpcUrls(shown, stored)).toEqual(stored);
    expect(unmaskRpcUrls([shown[3], shown[1], 'https://new.example', shown[0]], stored)).toEqual([PLAIN, HELIUS_2, 'https://new.example', HELIUS]);
    // A masked line someone changed is no address: it is refused, not saved.
    const changed = unmaskRpcUrls([shown[0].replace('5555', '5556')], stored)[0];
    expect(isValidRpcUrl(changed)).toBe(false);
  });

  it('are accepted only when they can be used and are safe', () => {
    for (const u of [HELIUS, ALCHEMY, PLAIN, 'http://localhost:8899', 'http://10.1.2.3:8899']) expect(isValidRpcUrl(u), u).toBe(true);
    for (const u of ['', 'x', 'http://rpc.example.com', 'ftp://a.example', 'https://a.example/"x', 'https://a b.example', 'https://a.example/<redacted>', 'http://8.8.8.8']) expect(isValidRpcUrl(u), u).toBe(false);
  });
});
