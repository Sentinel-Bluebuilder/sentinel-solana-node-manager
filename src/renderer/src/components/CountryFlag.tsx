import type { CSSProperties } from 'react';

interface Props {
  /** ISO-3166-1 alpha-2 country code (e.g. 'US', 'DE'). */
  code?: string;
  className?: string;
}

/**
 * Flag images from `flag-icons` (MIT), bundled offline. Windows has no flag emoji, so an emoji
 * flag rendered as two letters; the design standard asks for a 20 × 14 flag, radius 2, always
 * next to the full country name.
 */
const FLAGS = import.meta.glob<string>('../../../../node_modules/flag-icons/flags/4x3/*.svg', {
  eager: true,
  query: '?url',
  import: 'default',
});

const byCode = new Map<string, string>();
for (const [path, url] of Object.entries(FLAGS)) {
  const m = /\/([a-z0-9-]+)\.svg$/.exec(path);
  if (m) byCode.set(m[1].toUpperCase(), url);
}

const BOX: CSSProperties = {
  display: 'inline-block',
  width: 'var(--country-flag-width, 20px)',
  height: 'var(--country-flag-height, 14px)',
  flexShrink: 0,
  borderRadius: 2,
  verticalAlign: 'middle',
};

export function countryFlagUrl(code?: string) {
  const cc = (code ?? '').trim().toUpperCase();
  return /^[A-Z]{2}$/.test(cc) ? byCode.get(cc) : undefined;
}

export function CountryFlag({ code, className }: Props) {
  const src = countryFlagUrl(code);
  if (!src) {
    return (
      <span
        className={className ? `country-flag-unknown ${className}` : 'country-flag-unknown'}
        aria-hidden
        style={{ ...BOX, display: 'inline-grid', placeItems: 'center', background: 'var(--bg-input)', boxShadow: 'inset 0 0 0 1px var(--border)' }}
      />
    );
  }
  return (
    <img
      className={className}
      src={src}
      alt=""
      aria-hidden
      draggable={false}
      style={{ ...BOX, objectFit: 'cover', boxShadow: '0 0 0 1px var(--border)' }}
    />
  );
}
