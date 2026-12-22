import { MIcon } from './MIcon';

interface Props {
  headingLevel?: 1 | 2;
  title: string;
  titleAction?: { label: string; onClick: () => void };
  /** Not shown: page titles stand alone (owner 2026-12-10). Kept so callers need no change. */
  subtitle?: string;
  right?: React.ReactNode;
  /** Where this page sits (e.g. the deploy job). Shown under the heading, never above it. */
  breadcrumb?: React.ReactNode;
}

/**
 * Page heading per the Sentinel Design Standard: plain white capitals, nothing above it
 * (rule 4). Sizes stay the app's own compact ones (owner 2026-12-10). The row has one fixed
 * height and centres its content, so the title sits in the same place on every page whether
 * or not there are buttons beside it.
 */
export function PageHeader({ title, titleAction, right, breadcrumb, headingLevel = 1 }: Props) {
  const Heading = headingLevel === 2 ? 'h2' : 'h1';
  return (
    <header className="page-header page-heading-divider">
      <div className={titleAction ? 'page-heading-with-action' : undefined}>
        <Heading className="page-title" title={title}><span className="row-text" dir="auto">{title}</span></Heading>
        {titleAction && (
          <button type="button" className="btn page-heading-action" aria-label={titleAction.label} title={titleAction.label} onClick={titleAction.onClick}>
            <MIcon name="dns" size={15} aria-hidden /><span className="page-heading-action-label">{titleAction.label}</span>
          </button>
        )}
        {breadcrumb && (
          <div className="text-[12px]" style={{ color: 'var(--text-dim)', marginTop: 3 }}>
            {breadcrumb}
          </div>
        )}
      </div>
      {right && <div className="ms-auto flex min-w-0 max-w-full items-center gap-2 flex-wrap justify-end">{right}</div>}
    </header>
  );
}
