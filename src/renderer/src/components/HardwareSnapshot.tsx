import { MIcon } from './MIcon';
import '../screens/system.css';
import { t } from '../i18n';

const hardwareBrands = [
  { name: 'AMD', file: 'amd.svg', model: /\bamd\b|authenticamd|ryzen|epyc|threadripper/i },
  { name: 'Intel', file: 'intel.svg', model: /intel|\bcore\s*(?:i[3579]|ultra)\b|xeon|pentium|celeron/i },
  { name: 'NVIDIA', file: 'nvidia.svg', model: /nvidia|geforce|quadro|tegra|\b(?:tesla|grace|orin|jetson)\b/i },
  { name: 'Apple', file: 'apple.svg', model: /\bapple\b|^m\d+(?:\s+(?:pro|max|ultra))?$/i },
  { name: 'Qualcomm', file: 'qualcomm.svg', model: /qualcomm|snapdragon/i },
  // Manufacturer artwork from https://amperecomputing.com/icons/ampere-nav.png
  { name: 'Ampere', file: 'ampere.png', model: /\bampere(?:one|altra)?\b/i },
  { name: 'Arm', file: 'arm.svg', model: /\barm(?:64|v\d+\w*)?\b|aarch64|cortex|neoverse/i },
  { name: 'AMD', file: 'amd.svg', model: /radeon/i },
];

export function ProcessorMark({ model, showFallback = true }: { model: string; showFallback?: boolean }) {
  const brand = hardwareBrands.find(brand => brand.model.test(model.trim()));
  if (!brand && !showFallback) return null;
  return (
    <span className="sy-vendor">
      {brand
        ? <img src={`./brand/hardware/${brand.file}`} alt={brand.name} draggable={false} />
        : <MIcon name="memory" size={18} />}
    </span>
  );
}

export function ProcessorIdentity({ model, heading, showFallback = true, modelClassName }: {
  model: string; heading?: string; showFallback?: boolean; modelClassName?: string;
}) {
  return (
    <div className="sy-cpu sy-cpu-box">
      <ProcessorMark model={model} showFallback={showFallback} />
      <div className="min-w-0">
        {heading ? <h3 className="sy-label">{heading}</h3> : <div className="sy-label">{t('Processor')}</div>}
        <div className={modelClassName ? `sy-row-title ${modelClassName}` : 'sy-row-title'}
          title={modelClassName ? model : undefined} dir="auto">{model}</div>
      </div>
    </div>
  );
}

export function NodeShare({
  name,
  available,
  total,
  ratio,
}: {
  name: string;
  available?: string;
  total: string;
  ratio?: number;
}) {
  return (
    <div className="sy-meter sy-tone-accent">
      <div className="sy-meter-top">
        <span className="sy-label">{name}</span>
        <span className="sy-text sy-num">
          {available === undefined ? total : <>{available} <span className="sy-of">{t('of {total}', { total })}</span></>}
        </span>
      </div>
      {ratio !== undefined && <div className="sy-bar" aria-hidden="true">
        <i style={{ width: `${Math.max(0, Math.min(1, ratio)) * 100}%` }} />
      </div>}
    </div>
  );
}
