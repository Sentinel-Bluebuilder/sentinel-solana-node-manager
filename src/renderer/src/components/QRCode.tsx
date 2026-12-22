import { useEffect, useState } from 'react';
import { t } from '../i18n';
import { keepAnswer, keptAnswer } from '../lib/kept-answers';

interface Props {
  value: string;
  size?: number;
}

/**
 * Renders an SVG QR code. The SVG is produced by the `qrcode` package in the
 * main process (via window.api.wallet.qrSvg) so we never pull the lib into
 * the renderer bundle. The inner SVG is inlined via dangerouslySetInnerHTML
 * — the main process is the trust boundary, and the input is a known app
 * address, not user-controlled HTML.
 */
export function QRCode({ value, size = 160 }: Props) {
  // The code of an address never changes: the last one drawn shows at once after a reload (it said "Rendering"
  // for ~1.3 s, screen audit 2026-12-16).
  const [svg, setSvg] = useState<string | null>(() => (value ? keptAnswer<string>(`qr:${value}`) ?? null : null));

  useEffect(() => {
    let cancelled = false;
    if (!value) {
      setSvg(null);
      return;
    }
    const kept = keptAnswer<string>(`qr:${value}`);
    setSvg(kept ?? null);
    if (kept) return;
    window.api.wallet.qrSvg(value).then((s) => {
      if (s) keepAnswer(`qr:${value}`, s);
      if (!cancelled) setSvg(s);
    }, (err: unknown) => {
      console.warn('[qr] code could not be drawn', (err as Error)?.message ?? String(err));
      if (!cancelled) setSvg('');
    });
    return () => {
      cancelled = true;
    };
  }, [value]);

  if (!svg) {
    return (
      <div
        className="rounded-lg bg-bg-input border border-border grid place-items-center"
        style={{ width: size, height: size }}
      >
        {svg === null && <span className="text-[11px] text-text-dim">{t('Rendering')}</span>}
      </div>
    );
  }

  return (
    <div
      style={{ width: size, height: size }}
      className="rounded-lg overflow-hidden bg-white p-2"
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  );
}
