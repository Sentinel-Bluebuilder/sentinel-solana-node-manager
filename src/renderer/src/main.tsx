import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import { LockGate } from './components/LockGate';
import { ErrorBoundary } from './components/ErrorBoundary';
import './styles/index.css';
import './styles/rtl.css';
import './components/popup.css';
import { initLocale } from './i18n';
import { installDialogFocus } from './lib/dialog-focus';
import { installRowTextScroll } from './lib/row-text-scroll';
import { removeLegacyPageData } from './lib/usage-view';
import { installInspectHook } from './lib/inspect-hook';
import { installRendererLog } from './lib/renderer-log';
import { keepStatusesAcrossReload } from './lib/kept-statuses';

// First, so even a failure during start-up reaches app.log (and diagnostics), not only this window's console.
const removeRendererLog = installRendererLog();
import.meta.hot?.dispose(removeRendererLog);

// Pre-paint theme: avoids light/dark flash on reload. Inlined here (rather
// than in index.html as a <script>) so the CSP can drop `script-src
// 'unsafe-inline'`. Runs synchronously before React mounts.
try {
  const t = localStorage.getItem('theme');
  document.documentElement.setAttribute('data-theme', t === 'light' ? 'light' : 'dark');
} catch (err) {
  console.warn('[theme] saved theme unavailable before first paint; using dark', (err as Error)?.message ?? String(err));
  document.documentElement.setAttribute('data-theme', 'dark');
}

try {
  removeLegacyPageData(window.localStorage);
} catch (err) {
  console.warn('Could not clear saved page data', err);
}

// Q0582: without GPU compositing, backdrop blur + endless animations keep both CPU cores busy and
// starve the main process (an SSH handshake then misses its 12 s deadline). Checked at start and
// again later, since Chromium can fall back to software after the GPU process starts.
const applyLowGraphics = () =>
  window.api.system
    .lowGraphics()
    .then((low) => document.documentElement.classList.toggle('low-graphics', low))
    .catch((err: unknown) => console.warn('low-graphics check failed', err));
void applyLowGraphics();
setTimeout(() => void applyLowGraphics(), 10_000);

installDialogFocus();
// After a window reload every screen starts from the last node statuses instead of "checking" (screen audit).
keepStatusesAcrossReload();
// Reached only by main's executeJavaScript, used by Screen inspection (off by default).
installInspectHook();
const removeRowTextScroll = installRowTextScroll();
import.meta.hot?.dispose(removeRowTextScroll);

window.addEventListener('unhandledrejection', (e) => {
  // eslint-disable-next-line no-console
  console.error('[unhandledrejection]', e.reason);
});
window.addEventListener('error', (e) => {
  // eslint-disable-next-line no-console
  console.error('[window.error]', e.error ?? e.message);
});

// The icon font (font-display: block) and the interface face arrived ~1.3 s after the first paint and moved the
// sidebar 10px (screen audit LAYOUT_SHIFT). Both are bundled files, so React mounts once they are in, or after
// 1.5 s at the latest: a missing font never holds the app back. The start-up spinner covers the wait.
const fontsReady = Promise.race([
  Promise.all([
    document.fonts.load('20px "Material Symbols Outlined"', 'home'),
    document.fonts.load('400 13px "Outfit Variable"'),
  ]).catch((err: unknown) => console.warn('fonts not preloaded', err)),
  new Promise((resolve) => setTimeout(resolve, 1500)),
]);

void Promise.all([initLocale(), fontsReady]).then(() => ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ErrorBoundary>
      <LockGate>
        <App />
      </LockGate>
    </ErrorBoundary>
  </React.StrictMode>,
));
