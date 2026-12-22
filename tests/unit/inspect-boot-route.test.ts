import { describe, expect, it } from 'vitest';
import { parseBootRoute } from '../../src/renderer/src/lib/inspect-hook';
import { INSPECT_PAGES } from '../../src/shared/inspect';

describe('inspect boot route', () => {
  it('reads page, tab and state from the address', () => {
    expect(parseBootRoute('/inspect/earnings/p2p', '')).toEqual({ page: 'earnings', tab: 'p2p' });
    expect(parseBootRoute('/inspect/overview', '')).toEqual({ page: 'overview' });
    expect(parseBootRoute('/inspect/node-details/overview/', '?state=serverDown')).toEqual({ page: 'node-details', tab: 'overview', state: 'serverDown' });
  });

  it('asks for nothing on any other address', () => {
    for (const p of ['/', '/index.html', '/inspect', '/inspect/', '/inspect/a/b/c', '/x/inspect/overview', '/inspect/../wallet']) {
      expect(parseBootRoute(p, '')).toBeNull();
    }
  });

  it('every openable page and tab has an address the parser reads back', () => {
    for (const page of INSPECT_PAGES.filter(p => p.openable)) {
      for (const tab of page.tabs.length ? page.tabs.map(t => t.id) : [undefined]) {
        const path = `/inspect/${page.id}${tab ? '/' + tab : ''}`;
        expect(parseBootRoute(path, ''), path).toEqual({ page: page.id, ...(tab ? { tab } : {}) });
      }
    }
  });
});
