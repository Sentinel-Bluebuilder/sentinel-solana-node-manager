import { useSyncExternalStore } from 'react';

export type Theme = 'light' | 'dark';

const STORAGE_KEY = 'theme';

function read(): Theme {
  try {
    const v = localStorage.getItem(STORAGE_KEY);
    return v === 'light' ? 'light' : 'dark';
  } catch (err) {
    console.warn('[theme] localStorage unavailable; using the dark theme', (err as Error)?.message ?? String(err));
    return 'dark';
  }
}

function apply(t: Theme) {
  document.documentElement.setAttribute('data-theme', t);
  try {
    localStorage.setItem(STORAGE_KEY, t);
  } catch (err) {
    console.warn('[theme] localStorage unavailable; theme not persisted', (err as Error).message);
  }
}

function subscribe(listener: () => void) {
  window.addEventListener('manager-theme-change', listener);
  return () => {
    window.removeEventListener('manager-theme-change', listener);
  };
}

function setTheme(theme: Theme) {
  apply(theme);
  window.dispatchEvent(new Event('manager-theme-change'));
}

function current(): Theme {
  const theme = document.documentElement.dataset.theme;
  return theme === 'light' || theme === 'dark' ? theme : read();
}

export function useTheme(): [Theme, (next: Theme) => void, () => void] {
  const theme = useSyncExternalStore(subscribe, current);
  return [theme, setTheme, () => setTheme(current() === 'dark' ? 'light' : 'dark')];
}
