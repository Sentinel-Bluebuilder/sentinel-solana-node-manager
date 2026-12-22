// ─── RPC addresses: which are accepted, and how they are shown ───
// An address can hold a provider's API key: in the query (Helius), in the path (Alchemy, QuickNode) or before
// an @. The window only ever gets the masked form; a masked line that comes back means "the one on record".

export const KEY_MASK = '••••';

/** Hosts plain http may be used for: this machine and private networks, where a team runs its own gateway. */
export function httpRpcHostAllowed(hostname: string): boolean {
  const h = hostname.toLowerCase();
  if (h === 'localhost' || h === '::1' || h === '[::1]') return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (!m) return false;
  const [a, b, c, d] = m.slice(1).map(Number);
  if ([a, b, c, d].some((x) => x > 255)) return false;
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/** Reachable only from this computer itself: inside a container the same address is the container. */
export function rpcIsThisComputer(url: string): boolean {
  return URL.canParse(url) && /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/i.test(new URL(url).hostname);
}

/** Whether an address can be saved. The page and the main process use this same check. */
export function isValidRpcUrl(raw: string): boolean {
  // It is written as it is into the node's config files: no spaces, quotes, brackets or control characters.
  if ([...raw].some((c) => c <= ' ' || '\'"<>\u007f•'.includes(c)) || !URL.canParse(raw)) return false;
  const u = new URL(raw);
  // Plain http to a public host would show signed transactions to everyone on the way.
  return u.protocol === 'https:' || (u.protocol === 'http:' && httpRpcHostAllowed(u.hostname));
}

/** The last four characters tell two keys of one provider apart. */
const hide = (secret: string): string => (secret.length >= 16 ? KEY_MASK + secret.slice(-4) : KEY_MASK);

export function maskRpcUrl(url: string): string {
  if (!URL.canParse(url)) return url.includes('@') || url.includes('?') ? KEY_MASK : url;
  const u = new URL(url);
  // Short words such as /v2 or /rpc stay readable.
  const path = u.pathname.split('/').map((s) => (s.length >= 12 ? hide(s) : s)).join('/');
  const query = [...u.searchParams].map(([k, v]) => `${k}=${hide(v)}`).join('&');
  return `${u.protocol}//${u.username || u.password ? `${KEY_MASK}@` : ''}${u.host}${path === '/' && !url.endsWith('/') && !query ? '' : path}${query ? `?${query}` : ''}`;
}

/** Put the stored address back where a line still shows its mask. Each stored address is used once. */
export function unmaskRpcUrls(lines: readonly string[], stored: readonly string[]): string[] {
  const left = [...stored];
  return lines.map((line) => {
    if (!line.includes(KEY_MASK)) return line;
    const i = left.findIndex((s) => maskRpcUrl(s) === line.trim());
    return i < 0 ? line : left.splice(i, 1)[0];
  });
}
