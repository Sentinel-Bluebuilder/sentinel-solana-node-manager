// ─── Languages ───
// `label` is the language's own name, so someone who cannot read the current language still finds theirs.

export const LOCALES = [
  { code: 'en', label: 'English', english: 'English' },
  { code: 'es', label: 'Español', english: 'Spanish' },
  { code: 'pt', label: 'Português (Brasil)', english: 'Portuguese' },
  { code: 'fr', label: 'Français', english: 'French' },
  { code: 'de', label: 'Deutsch', english: 'German' },
  { code: 'ru', label: 'Русский', english: 'Russian' },
  { code: 'zh', label: '简体中文', english: 'Chinese' },
  { code: 'ja', label: '日本語', english: 'Japanese' },
  { code: 'ko', label: '한국어', english: 'Korean' },
  { code: 'fa', label: 'فارسی', english: 'Persian' },
  { code: 'ar', label: 'العربية', english: 'Arabic' },
] as const;

export type Locale = (typeof LOCALES)[number]['code'];

export const DEFAULT_LOCALE: Locale = 'en';
export const LOCALE_STORAGE_KEY = 'locale';

/** Languages read from right to left: the whole window is mirrored (`dir="rtl"`, styles/rtl.css). */
export const RTL_LOCALES: ReadonlySet<Locale> = new Set<Locale>(['ar', 'fa']);

/**
 * Dates and numbers: a region where the language needs one. Arabic and Persian keep the digits 0–9, so an
 * amount, port or address reads the same here, in a command and on the block explorer.
 */
export const INTL_TAG: Partial<Record<Locale, string>> = {
  pt: 'pt-BR',
  zh: 'zh-CN',
  ar: 'ar-u-nu-latn',
  fa: 'fa-u-nu-latn',
};

const codes = new Set<string>(LOCALES.map((l) => l.code));

/** `es-MX`, `pt_BR`, `FR` → a language this app has; undefined when it has none. */
export function matchLocale(value: string | null | undefined): Locale | undefined {
  const base = String(value ?? '').trim().toLowerCase().split(/[-_]/)[0];
  return codes.has(base) ? (base as Locale) : undefined;
}
