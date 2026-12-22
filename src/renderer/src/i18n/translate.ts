// ─── Translation lookup ───
// The English sentence is the key, so the code stays readable and a missing entry shows English.
// Messages from the background process arrive as finished English sentences ("Node par1 is not live"):
// those are matched against the same entries' {placeholders}.

export type Catalog = Readonly<Record<string, string>>;
export type Params = Readonly<Record<string, unknown>>;

const PLACEHOLDER = /\{(\w+)\}/g;

export function fill(template: string, params?: Params): string {
  if (!params) return template;
  return template.replace(PLACEHOLDER, (whole, name: string) => {
    const value = params[name];
    return value === undefined || value === null ? (name in params ? '' : whole) : String(value);
  });
}

interface Pattern {
  key: string;
  names: string[];
  regex: RegExp;
  /** Ends with a placeholder that is a word of the sentence ("The server {host}"), not a text after a colon. */
  openEnd: boolean;
  /** Letters outside placeholders: the most specific pattern wins. */
  weight: number;
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function compile(keys: readonly string[]): Pattern[] {
  const patterns: Pattern[] = [];
  for (const key of keys) {
    const names = [...key.matchAll(PLACEHOLDER)].map((m) => m[1]);
    const fixed = key.replace(PLACEHOLDER, '');
    // "{a}: {b}" would match almost anything.
    if (names.length === 0 || (fixed.match(/[a-z]/gi) ?? []).length < 6 || key.includes('<0')) continue;
    const source = key.split(PLACEHOLDER).map((part, i) => (i % 2 ? '([\\s\\S]+?)' : escape(part))).join('');
    patterns.push({ key, names, regex: new RegExp(`^${source}$`), openEnd: /[^:\s]\s*\{\w+\}$/.test(key), weight: fixed.length });
  }
  return patterns.sort((a, b) => b.weight - a.weight);
}

export interface Translator {
  (text: string, params?: Params): string;
}

export function createTranslator(catalog: Catalog): Translator {
  let patterns: Pattern[] | undefined;
  const seen = new Map<string, string>();

  const whole = (text: string, depth: number): string | undefined => {
    const exact = catalog[text];
    if (exact !== undefined) return exact;
    if (!/[a-z]{2}/i.test(text)) return undefined;
    patterns ??= compile(Object.keys(catalog));
    for (const p of patterns) {
      const m = p.regex.exec(text);
      if (!m) continue;
      // Whole sentences do not fit there: this is another message, and its start alone would be translated.
      const tail = m[m.length - 1];
      if (p.openEnd && /[.!?](\s|$)/.test(tail) && whole(tail, 2) === undefined) continue;
      const params: Record<string, string> = {};
      // A value can be a known sentence itself ("Restart failed: Docker is not running").
      p.names.forEach((name, i) => {
        params[name] = depth < 2 ? (whole(m[i + 1], depth + 1) ?? m[i + 1]) : m[i + 1];
      });
      return fill(catalog[p.key], params);
    }
    return undefined;
  };

  return (text, params) => {
    const exact = catalog[text];
    if (exact !== undefined) return fill(exact, params);
    if (params) return fill(text, params);
    const known = seen.get(text);
    if (known !== undefined) return known;
    const result = whole(text, 0) ?? sentences(text) ?? text;
    if (seen.size > 2000) seen.clear();
    seen.set(text, result);
    return result;
  };

  /** Several known sentences joined into one message. */
  function sentences(text: string): string | undefined {
    const parts = text.split(/(?<=[.!?])\s+(?=[A-Z])/);
    if (parts.length < 2) return undefined;
    let hit = false;
    const out = parts.map((part) => {
      const translated = whole(part, 1);
      if (translated !== undefined) hit = true;
      return translated ?? part;
    });
    return hit ? out.join(' ') : undefined;
  }
}
