import { useMemo, type PropsWithChildren } from 'react';
import { useApp } from '../store/app';
import { Sidebar } from './Sidebar';
import { Topbar } from './Topbar';
import { ToastStack } from './Toast';
import { ConfirmModal } from './ConfirmModal';
import { Onboarding } from './Onboarding';
import { SeedPhraseModal } from './SeedPhraseModal';

// The page fade is for moving between pages. The first page after start-up (and the start-up route changes in
// its first second) shows at once: fading it from opacity 0 made every load look empty (screen audit 2026-12-16).
const FIRST_PAGE_MS = 1000;
let layoutMountedAt = 0;

export function Layout({ children }: PropsWithChildren) {
  if (!layoutMountedAt) layoutMountedAt = performance.now();
  const route = useApp((s) => s.route);
  const walletEpoch = useApp((s) => s.walletEpoch);
  const pageKey = route.name === 'earnings' || route.name === 'usage' ? `${route.name}:${route.nodeId ?? ''}`
    : route.name === 'node-details' ? `${route.name}:${route.id}` : route.name;
  // Decided once per page (per key): adding the class to a page already on screen restarts the fade, which faded a
  // loaded page mid-load on a later re-render (screen audit 2026-12-16).
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const animate = useMemo(() => performance.now() - layoutMountedAt > FIRST_PAGE_MS, [pageKey]);
  return (
    <div className="flex h-full overflow-hidden">
      <Sidebar />
      <div className="flex-1 flex flex-col min-w-0 h-full">
        <Topbar />
        <main
          key={pageKey}
          className={`flex-1 min-h-0 overflow-y-auto${animate ? ' page-transition' : ''}`}
          style={{ padding: '18px 32px var(--page-bottom-padding, 24px)' }}
        >
          <div className={`page-body mx-auto flex flex-col ${route.name === 'system' || route.name === 'on-chain-specs' ? 'max-w-[1520px] min-h-full' : 'max-w-[1280px]'}`}>
            {children}
          </div>
        </main>
        <ToastStack />
      </div>
      <ConfirmModal />
      <Onboarding />
      <SeedPhraseModal key={walletEpoch} />
    </div>
  );
}
