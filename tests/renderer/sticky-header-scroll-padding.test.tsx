// Journey 04 (run 50807019170): row 1's "Deploy anyway" on Batch deploy was scrolled into view right under the
// list's sticky column header, so a click (or keyboard focus) landed on the header instead of the control.
// Every scroller whose header sticks must keep scrolled-to rows below that header.
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const css = fs.readFileSync(path.join(__dirname, '../../src/renderer/src/styles/index.css'), 'utf8');

describe('sticky list headers', () => {
  it('scrollers keep scrolled-to rows below their sticky header', () => {
    const rule = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
      .find(([, sel, body]) => sel.includes('.list-scroll') && /scroll-padding-block-start\s*:/.test(body));
    expect(rule, 'a .list-scroll rule with scroll-padding-block-start').toBeTruthy();
    const pad = /scroll-padding-block-start\s*:\s*(\d+)px/.exec(rule![2]);
    // The Batch deploy header is 11 px text with 6 px padding and a border: about 30 px tall.
    expect(Number(pad?.[1])).toBeGreaterThanOrEqual(36);
    for (const scroller of ['.docker-inventory-scroll', '.nd-inventory-scroll', '.ac-scroll']) expect(rule![1]).toContain(scroller);
  });
});
