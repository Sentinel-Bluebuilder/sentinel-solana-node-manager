import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { rich } from '../../src/renderer/src/i18n';

afterEach(() => cleanup());

describe('rich(): a value filled into a sentence stays text', () => {
  it('cannot place the sentence\'s link where the value says', () => {
    const { container } = render(<p>{rich('Node {name} is ready.', { name: '<0>Pay the bond here</0>' }, [<a href="#settings" />])}</p>);
    expect(container.querySelectorAll('a')).toHaveLength(0);
    expect(container.textContent).toBe('Node <0>Pay the bond here</0> is ready.');
  });

  it('cannot repeat the sentence\'s own element', () => {
    const { container } = render(<p>{rich('Open <0>Settings</0> for {name}.', { name: '<0/>' }, [<a href="#settings" />])}</p>);
    expect(container.querySelectorAll('a')).toHaveLength(1);
    expect(container.textContent).toBe('Open Settings for <0/>.');
  });

  it('still fills values inside and around elements', () => {
    const { container } = render(<p>{rich('<0>{done}</0> done of {all}', { done: 3, all: 5 }, [<b />])}</p>);
    expect(container.querySelector('b')?.textContent).toBe('3');
    expect(container.textContent).toBe('3 done of 5');
    const empty = render(<p>{rich('Unlocks <0/>{value}.', { value: undefined }, [<i>soon</i>])}</p>);
    expect(empty.container.textContent).toBe('Unlocks soon.');
  });
});
