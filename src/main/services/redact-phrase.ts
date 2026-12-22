import { wordlist } from '@scure/bip39/wordlists/english';

const WORDS = new Set(wordlist);
const RUN = /[A-Za-z]+(?:[\s,]+[A-Za-z]+){11,}/g;
const KEY_NUMBERS = /\[\s*(?:\d{1,3}\s*,\s*){31,}\d{1,3}\s*\]/g;

/** Hosts whose long path parts are public (transactions, addresses, releases), not keys. */
const PUBLIC_HOSTS = /(^|\.)(explorer\.solana\.com|solscan\.io|solana\.fm|github\.com|githubusercontent\.com)$/i;
const URL_PATH = /\b(https?|wss?):\/\/([^\s/?#'"\\]+)(\/[^\s?#'"\\]*)/gi;
/** A path part that looks like a provider key: 20+ letters, digits, - or _. */
const KEY_PART = /^[A-Za-z0-9_-]{20,}$/;

/**
 * Hides RPC provider keys kept in a URL path (`https://x.quiknode.pro/<key>/`, `…/v2/<key>`), which the
 * query-string redaction missed (audit 2026-12-16). Public explorer and release links keep their paths.
 */
export function redactUrlKeys(text: string): string {
  return text.replace(URL_PATH, (whole, scheme: string, host: string, pathPart: string) => {
    if (PUBLIC_HOSTS.test(host.replace(/:\d+$/, ''))) return whole;
    const parts = pathPart.split('/').map((p) => (KEY_PART.test(p) ? '<redacted>' : p));
    return `${scheme}://${host}${parts.join('/')}`;
  });
}

/**
 * Hides a recovery phrase (12 or more words of the BIP-39 list in a row) and the number list of a key
 * file, wherever they stand in a text. The field names of a log line say nothing about a phrase that
 * ended up inside an error message.
 */
export function redactPhrases(text: string): string {
  return text.replace(KEY_NUMBERS, '[redacted]').replace(RUN, (run) => {
    const parts = run.split(/([\s,]+)/); // word, gap, word, gap, …
    const out: string[] = [];
    for (let i = 0; i < parts.length; ) {
      let end = i;
      while (end < parts.length && WORDS.has(parts[end].toLowerCase())) end += 2;
      if ((end - i) / 2 >= 12) {
        out.push('[redacted]');
        i = end - 1; // the gap after the last word
      } else {
        end = Math.max(end - 1, i + 1);
        out.push(...parts.slice(i, end));
        i = end;
      }
      if (i < parts.length) out.push(parts[i]); // the gap
      i += 1;
    }
    return out.join('');
  });
}
