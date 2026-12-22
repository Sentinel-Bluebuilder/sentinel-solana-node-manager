import { log } from './logger';
import { isPublicIPv4 } from './validate';

interface GeoipResult {
  country: string;
  countryName: string;
}

const cache = new Map<string, GeoipResult>();

/**
 * Resolve a host / IP to an ISO-3166-1 alpha-2 country code using the free
 * https://ipwho.is/ endpoint (no API key, no rate-limit headers in normal
 * use). Falls back to undefined on any failure — callers must handle that.
 * Results are cached per-process.
 */
export async function resolveCountry(host: string): Promise<GeoipResult | undefined> {
  const key = host.trim().toLowerCase();
  if (!key) return undefined;
  if (cache.has(key)) return cache.get(key);

  // Skip obviously private / loopback literals — they will just return a
  // private-network error and waste a request.
  if (
    key === 'localhost' ||
    key.startsWith('127.') ||
    key.startsWith('10.') ||
    key.startsWith('192.168.') ||
    key.startsWith('172.16.') ||
    key.startsWith('172.17.') ||
    key.startsWith('172.18.') ||
    key.startsWith('172.19.') ||
    key.startsWith('172.2') ||
    key.startsWith('172.30.') ||
    key.startsWith('172.31.')
  ) {
    return undefined;
  }

  try {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 5000);
    const res = await fetch(`https://ipwho.is/${encodeURIComponent(key)}`, {
      signal: ctl.signal,
    });
    clearTimeout(timer);
    if (!res.ok) return undefined;
    const body = (await res.json()) as {
      success?: boolean;
      country_code?: string;
      country?: string;
    };
    if (!body.success || !body.country_code) return undefined;
    const out: GeoipResult = {
      country: body.country_code.toUpperCase(),
      countryName: body.country ?? body.country_code.toUpperCase(),
    };
    cache.set(key, out);
    return out;
  } catch (err) {
    log.debug('geoip lookup failed', { host: key, err: (err as Error).message });
    return undefined;
  }
}

/**
 * This machine's public IPv4, for a local deploy without an explicit host: the same ipwho.is
 * call as resolveOwnCountry (no new service contacted), then checkip.amazonaws.com. Undefined
 * when neither answers with a public IPv4 within 5 s each.
 */
export async function resolveOwnPublicIp(): Promise<string | undefined> {
  const sources: Array<[string, (r: Response) => Promise<string | undefined>]> = [
    ['https://ipwho.is/', async (r) => ((await r.json()) as { ip?: string }).ip],
    ['https://checkip.amazonaws.com/', async (r) => (await r.text()).trim()],
  ];
  for (const [url, read] of sources) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
      if (!res.ok) continue;
      const ip = await read(res);
      if (ip && isPublicIPv4(ip)) return ip;
    } catch (err) {
      log.debug('public IP lookup failed', { url, err: (err as Error).message });
    }
  }
  return undefined;
}

/** Country of this machine's public IP (ipwho.is with no argument = caller). */
export async function resolveOwnCountry(): Promise<GeoipResult | undefined> {
  const key = '__self__';
  if (cache.has(key)) return cache.get(key);
  try {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 5000);
    const res = await fetch('https://ipwho.is/', { signal: ctl.signal });
    clearTimeout(timer);
    if (!res.ok) return undefined;
    const body = (await res.json()) as { success?: boolean; country_code?: string; country?: string };
    if (!body.success || !body.country_code) return undefined;
    const out: GeoipResult = { country: body.country_code.toUpperCase(), countryName: body.country ?? body.country_code };
    cache.set(key, out);
    return out;
  } catch (err) {
    log.debug('own geoip lookup failed', { err: (err as Error).message });
    return undefined;
  }
}

export interface OwnNetwork {
  ip: string;
  provider?: string;
  asn?: number;
  country?: string;
  city?: string;
}

const networks = new Map<string, Omit<OwnNetwork, 'ip'>>();

/** Who runs a node's public address, and where. The service resolveCountry already asks about the same address. */
export async function resolveNetworkOf(ip: string): Promise<Omit<OwnNetwork, 'ip'> | undefined> {
  const known = networks.get(ip);
  if (known || !isPublicIPv4(ip)) return known;
  try {
    const res = await fetch(`https://ipwho.is/${ip}`, { signal: AbortSignal.timeout(5000) });
    const b = (await res.json()) as { success?: boolean; country_code?: string; city?: string; connection?: { asn?: number; isp?: string; org?: string } };
    if (!res.ok || !b.success) return undefined;
    const found = { provider: b.connection?.isp || b.connection?.org || undefined, asn: b.connection?.asn || undefined, country: b.country_code || undefined, city: b.city || undefined };
    networks.set(ip, found);
    return found;
  } catch (err) {
    log.debug('node network lookup failed', { err: (err as Error).message });
    return undefined;
  }
}

/** Public IPv4 with its provider, for the Network page. Same services as resolveOwnPublicIp; the address alone when only the second answers. */
export async function resolveOwnNetwork(): Promise<OwnNetwork | undefined> {
  try {
    const res = await fetch('https://ipwho.is/', { signal: AbortSignal.timeout(5000) });
    const b = (await res.json()) as { ip?: string; country_code?: string; city?: string; connection?: { asn?: number; isp?: string; org?: string } };
    if (res.ok && b.ip && isPublicIPv4(b.ip)) {
      return { ip: b.ip, provider: b.connection?.isp || b.connection?.org || undefined, asn: b.connection?.asn || undefined, country: b.country_code || undefined, city: b.city || undefined };
    }
  } catch (err) {
    log.debug('own network lookup failed', { err: (err as Error).message });
  }
  const ip = await resolveOwnPublicIp();
  return ip ? { ip } : undefined;
}
