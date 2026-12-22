import { cloneElement, Fragment, type ReactElement, type ReactNode } from 'react';
import { create } from 'zustand';
import { DEFAULT_LOCALE, INTL_TAG, LOCALE_STORAGE_KEY, matchLocale, RTL_LOCALES, type Locale } from './config';
import { createTranslator, type Catalog, type Params, type Translator } from './translate';

// ─── Active language ───

const loaders = import.meta.glob<{ default: Catalog }>('./locales/*.json');
const english: Translator = createTranslator({});
let translate: Translator = english;

interface LocaleState {
  locale: Locale;
}

/** Screens re-render from App when this changes; `t()` itself is a plain function. */
export const useLocale = create<LocaleState>(() => ({ locale: DEFAULT_LOCALE }));

function savedLocale(): Locale | undefined {
  try {
    return matchLocale(window.localStorage.getItem(LOCALE_STORAGE_KEY));
  } catch (err) {
    console.warn('[i18n] saved language unavailable', (err as Error).message);
    return undefined;
  }
}

/** The saved choice, else the first system language this app has, else English. */
export function detectLocale(): Locale {
  const saved = savedLocale();
  if (saved) return saved;
  for (const tag of window.navigator.languages ?? [window.navigator.language]) {
    const match = matchLocale(tag);
    if (match) return match;
  }
  return DEFAULT_LOCALE;
}

async function activate(locale: Locale): Promise<void> {
  if (locale === DEFAULT_LOCALE) translate = english;
  else translate = createTranslator((await loaders[`./locales/${locale}.json`]()).default);
  document.documentElement.lang = (INTL_TAG[locale] ?? locale).split('-u-')[0];
  document.documentElement.dir = RTL_LOCALES.has(locale) ? 'rtl' : 'ltr';
  useLocale.setState({ locale });
  void window.api?.system
    ?.setLanguage?.(locale)
    .catch((err: unknown) => console.warn('[i18n] tray menu keeps its language', (err as Error).message));
}

/** Called once before the first paint, so the app never flashes English first. */
export async function initLocale(): Promise<void> {
  try {
    await activate(detectLocale());
  } catch (err) {
    console.error('[i18n] could not load the language; using English', err);
  }
}

export async function setLocale(locale: Locale): Promise<void> {
  await activate(locale);
  try {
    window.localStorage.setItem(LOCALE_STORAGE_KEY, locale);
  } catch (err) {
    console.warn('[i18n] language not saved', (err as Error).message);
  }
}

// ─── Text ───

/** Text marked by `msg()`. Not a string on purpose: showing it without `t()` does not compile. */
export interface Msg {
  readonly untranslated: true;
}
type Text = string | Msg;

/** Translate an English sentence. `{name}` takes its value from `params`. */
export function t(text: Text, params?: Params): string;
export function t(text: Text | undefined, params?: Params): string | undefined;
export function t(text: Text | null | undefined, params?: Params): string | null | undefined;
export function t(text: Text | null | undefined, params?: Params): string | null | undefined {
  return text ? translate(text as string, params) : (text as string | null | undefined);
}

/** Mark text in a constant for translation; the screen that shows it calls `t()`. */
export const msg = (text: string): Msg => text as unknown as Msg;

/**
 * A sentence with elements inside: `rich('Open <0>My Nodes</0> to see it.', undefined, [<a … />])`.
 * The translation may move `<0>…</0>` anywhere. `<0/>` places an element that keeps its own content.
 * Values are filled in after the tags are read, so a value (a node name, a server's message) is never a tag.
 */
export function rich(text: string, params: Params | undefined, elements: readonly ReactElement[]): ReactNode {
  // Each {name} first becomes a private-use mark, which no translation or value contains.
  const marks = params && Object.fromEntries(Object.keys(params).map((name) => [name, `${name}`]));
  const translated = translate(text, marks);
  const put = (part: string): string => (params ? part.replace(/(\w+)/g, (_, name: string) => {
    const value = params[name];
    return value === undefined || value === null ? '' : String(value);
  }) : part);
  const out: ReactNode[] = [];
  const tag = /<(\d+)\/>|<(\d+)>([\s\S]*?)<\/\2>/g;
  let last = 0;
  for (let m = tag.exec(translated); m; m = tag.exec(translated)) {
    if (m.index > last) out.push(put(translated.slice(last, m.index)));
    const element = elements[Number(m[1] ?? m[2])];
    if (element) out.push(m[1] !== undefined ? cloneElement(element, { key: m.index }) : cloneElement(element, { key: m.index }, put(m[3])));
    last = m.index + m[0].length;
  }
  out.push(put(translated.slice(last)));
  return <Fragment>{out}</Fragment>;
}

/** For `Intl` and `toLocale…`: the chosen language, or the system's own format in English. */
export function intlLocale(): string | undefined {
  const { locale } = useLocale.getState();
  return locale === DEFAULT_LOCALE ? undefined : (INTL_TAG[locale] ?? locale);
}

/** `toFixed` with the chosen language's decimal mark. For showing only, never for an input or a command. */
export function fixed(value: number, digits: number): string {
  const locale = intlLocale();
  return locale ? value.toLocaleString(locale, { minimumFractionDigits: digits, maximumFractionDigits: digits, useGrouping: false }) : value.toFixed(digits);
}

const timeUnits = new Map<string, Intl.NumberFormat>();

/** "7h", "5m" in the chosen language. Persian has no narrow form of its own: it would print the English one. */
export function timeUnit(value: number, unit: 'second' | 'minute' | 'hour' | 'day'): string {
  const locale = intlLocale() ?? 'en';
  const key = `${locale} ${unit}`;
  let formatter = timeUnits.get(key);
  if (!formatter) timeUnits.set(key, (formatter = new Intl.NumberFormat(locale, { style: 'unit', unit, unitDisplay: useLocale.getState().locale === 'fa' ? 'short' : 'narrow' })));
  return formatter.format(value);
}

/** A formatter kept in a constant that still follows the language when it changes. */
function perLocale<F, V>(make: (locale: string | undefined) => F, format: (f: F, value: V) => string): { format: (value: V) => string } {
  let made: { locale: string | undefined; formatter: F } | undefined;
  return {
    format(value) {
      const locale = intlLocale();
      if (!made || made.locale !== locale) made = { locale, formatter: make(locale) };
      return format(made.formatter, value);
    },
  };
}

export const dateFormat = (options: Intl.DateTimeFormatOptions) =>
  perLocale((l) => new Intl.DateTimeFormat(l, options), (f, value: Date | number) => f.format(value));

export const numberFormat = (options: Intl.NumberFormatOptions) =>
  perLocale((l) => new Intl.NumberFormat(l, options), (f, value: number) => f.format(value));
