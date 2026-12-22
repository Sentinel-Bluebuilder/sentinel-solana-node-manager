import { intlLocale } from '../i18n';

let names: { locale: string; format: Intl.DisplayNames } | undefined;

/** Country name in the chosen language, from its two-letter code. */
export function countryName(code: string): string {
  const locale = intlLocale() ?? 'en';
  try {
    if (names?.locale !== locale) names = { locale, format: new Intl.DisplayNames([locale], { type: 'region' }) };
    return names.format.of(code) ?? code;
  } catch (err) {
    console.warn('no display name for country code', code, err);
    return code;
  }
}
