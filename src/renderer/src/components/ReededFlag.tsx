import { countryFlagUrl } from './CountryFlag';
import './reeded-flag.css';

export function ReededFlag({ code }: { code?: string }) {
  const src = countryFlagUrl(code);
  if (!src || code?.trim().toUpperCase() === 'XX') return null;

  return (
    <div className="workspace-reeded-flag" aria-hidden="true">
      <div className="reeded-flag-band">
        {/* Extend the edge colors across the card. The complete 4:3 asset retains its geometry. */}
        <svg viewBox="0 0 1 480" preserveAspectRatio="none" focusable="false">
          <image href={src} width="640" height="480" />
        </svg>
        <img src={src} alt="" draggable={false} />
        <svg viewBox="639 0 1 480" preserveAspectRatio="none" focusable="false">
          <image href={src} width="640" height="480" />
        </svg>
      </div>
    </div>
  );
}
