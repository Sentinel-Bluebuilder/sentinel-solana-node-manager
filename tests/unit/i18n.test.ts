import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { LOCALES, matchLocale } from '../../src/renderer/src/i18n/config';
import { createTranslator, type Catalog } from '../../src/renderer/src/i18n/translate';
import { MAIN_LANGUAGES } from '../../src/main/services/main-text';

const DIR = path.resolve(__dirname, '../../src/renderer/src/i18n/locales');
const load = (code: string) => JSON.parse(fs.readFileSync(path.join(DIR, `${code}.json`), 'utf8')) as Catalog;
/** Placeholders and tags must survive translation. `{s}` is only the English plural ending. */
const tokens = (s: string) =>
  (s.match(/\{\w+\}|<\/?\d+\/?>/g) ?? [])
    .filter((x) => !/^\{s\d*\}$/.test(x))
    .sort()
    .join(' ');

const english = load('en');
const keys = Object.keys(english);
const translated = LOCALES.filter((l) => l.code !== 'en').map((l) => l.code);

describe('language files', () => {
  it('en.json lists every text in the source (fix: node tools/i18n-extract.mjs)', async () => {
    const { extract } = (await import(/* @vite-ignore */ '../../tools/i18n-extract.mjs' as string)) as {
      extract: () => { ui: string[]; main: string[] };
    };
    const { ui, main } = extract();
    expect(keys).toEqual([...ui, ...main]);
  });

  it('offers exactly the languages that have a file', () => {
    const files = fs.readdirSync(DIR).map((f) => f.replace('.json', ''));
    expect(files.sort()).toEqual(LOCALES.map((l) => l.code as string).sort());
  });

  it('the tray menu and notifications know the same languages', () => {
    expect([...MAIN_LANGUAGES].sort()).toEqual(LOCALES.map((l) => l.code as string).sort());
  });

  it('no text uses one placeholder for two values', () => {
    const repeated = keys.filter((k) => {
      const names = [...k.matchAll(/\{(\w+)\}/g)].map((m) => m[1]);
      return new Set(names).size !== names.length;
    });
    expect(repeated).toEqual([]);
  });

  it.each(translated)('%s is complete, with every placeholder and tag intact', (code) => {
    const catalog = load(code);
    expect(keys.filter((k) => !catalog[k]?.trim())).toEqual([]);
    expect(Object.keys(catalog).filter((k) => !(k in english))).toEqual([]);
    expect(keys.filter((k) => tokens(k) !== tokens(catalog[k]))).toEqual([]);
  });

  // A file filled with English would pass every check above.
  it.each(translated)('%s is really translated', (code) => {
    const catalog = load(code);
    const sentences = keys.filter((k) => k.split(' ').length > 4 && !/^Sentinel Node|^tribe/.test(k));
    expect(sentences.filter((k) => catalog[k] === k)).toEqual([]);
  });
});

describe('translator', () => {
  const es = createTranslator(load('es'));

  it('fills placeholders', () => {
    expect(es('Page {page} of {pageCount}', { page: 2, pageCount: 9 })).toBe('Página 2 de 9');
  });

  it('translates finished messages from the background process', () => {
    expect(es('Node alpha-1 started')).toBe('Nodo alpha-1 iniciado');
  });

  it('shows an unknown message in English, not half translated', () => {
    const translate = createTranslator({ 'The server {host}': 'Der Server {host}', 'Restart failed: {why}': 'Neustart fehlgeschlagen: {why}' });
    expect(translate('The server par-1.example.com')).toBe('Der Server par-1.example.com');
    expect(translate('The server said no. Try again.')).toBe('The server said no. Try again.');
    expect(translate('The server said no.')).toBe('The server said no.');
    expect(translate('Restart failed: No such file. Look again.')).toBe('Neustart fehlgeschlagen: No such file. Look again.');
  });

  it('keeps the needed and the available amount apart', () => {
    const text = es(
      "Your wallet needs at least 0.06 SOL and 1 tDVPN to start a node (1 tDVPN is the node's bond, returned when you remove it; 0.05 SOL pays its rent and fees). You have 0.01 SOL and 0.4 tDVPN.",
    );
    expect(text).toContain('necesita al menos 0.06 SOL y 1 tDVPN');
    expect(text).toContain('Tienes 0.01 SOL y 0.4 tDVPN');
  });

  it('leaves unknown text alone', () => {
    expect(es('zq raw tool output 17')).toBe('zq raw tool output 17');
  });
});

describe('language detection', () => {
  it.each([
    ['es-MX', 'es'],
    ['pt_BR', 'pt'],
    ['FR', 'fr'],
    ['zh-Hans-CN', 'zh'],
    ['xx', undefined],
    ['', undefined],
  ])('%s → %s', (tag, expected) => {
    expect(matchLocale(tag)).toBe(expected);
  });
});
