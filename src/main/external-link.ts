// ─── Links that leave the app ───
// The window hands every target="_blank" link here before the system opens it. Some addresses come
// from outside (GitHub's answers, the router address the system reports), so the check is about the
// address itself, not about who built it.

import { isAppPage } from './services/window-guard';
import { log } from './services/logger';

/** Longer addresses are not links the app shows; Windows also truncates what it passes on. */
const MAX_URL = 2048;

/** The router page is plain http on the local network: 10/8, 172.16/12, 192.168/16. */
function privateIpv4(host: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/** True when the link may be passed to the system browser. */
export function externalLinkAllowed(url: string): boolean {
  if (url.length > MAX_URL) return false;
  let u: URL;
  try {
    u = new URL(url);
  } catch (err) {
    log.debug('link address not readable', { err: (err as Error).message });
    return false;
  }
  // https://github.com@evil.example opens evil.example: a login in a link only hides the real host.
  if (u.username || u.password) return false;
  if (u.protocol === 'http:') return privateIpv4(u.hostname);
  if (u.protocol !== 'https:') return false;
  // A look-alike name in another alphabet (gіthub.com) arrives as xn--…; the app links to none.
  return u.hostname !== '' && !u.hostname.split('.').some((label) => label.startsWith('xn--'));
}

/** True when the app window may load this address itself: only the app's own page. */
export function inWindowNavigationAllowed(url: string, page: { file: string; devUrl?: string }): boolean {
  return isAppPage(url, page);
}
