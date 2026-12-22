import { CountryFlag } from './CountryFlag';

interface Props {
  name: string;
  label: string;
  onOpen: () => void;
  country?: string;
  detail: string;
}

export function NodeReportLink({ name, label, onOpen, country, detail }: Props) {
  return (
    <button type="button" className="node-report-link" aria-label={label} title={label}
      onClick={event => { event.stopPropagation(); onOpen(); }}>
      {country && <CountryFlag code={country} />}
      <span className="node-report-copy">
        <span className="tbl-line er-name node-name-label" dir="auto">{name}</span>
        {detail && <span className="node-report-detail row-text" title={detail}>{detail}</span>}
      </span>
    </button>
  );
}
