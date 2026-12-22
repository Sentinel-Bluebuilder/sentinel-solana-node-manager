import { describe, expect, it } from 'vitest';
import { fixedWindowSize } from '../../src/main/window-size';

describe('window size', () => {
  it('is fixed at the owner\'s size', () => {
    expect(fixedWindowSize({ width: 1920, height: 1152 })).toEqual({
      width: 1367, height: 870, minWidth: 1367, minHeight: 870, maxWidth: 1367, maxHeight: 870,
    });
  });

  it('still fits on a smaller screen', () => {
    expect(fixedWindowSize({ width: 1280, height: 680 })).toEqual({
      width: 1264, height: 640, minWidth: 1264, minHeight: 640, maxWidth: 1264, maxHeight: 640,
    });
  });
});
