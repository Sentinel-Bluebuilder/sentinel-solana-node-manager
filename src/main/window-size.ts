/** The app's one window size, inside the frame (owner, 2026-12-14). On Windows the whole window is 1383 × 909. */
export const WINDOW_CONTENT = { width: 1367, height: 870 };

/** Room for the window frame and title bar, so the whole window fits on the screen. */
const FRAME = { width: 16, height: 40 };

interface Size {
  width: number;
  height: number;
}

/** Minimum and maximum are the same: the window cannot be resized. A smaller screen gets the largest size that fits. */
export function fixedWindowSize(workArea: Size): Size & { minWidth: number; minHeight: number; maxWidth: number; maxHeight: number } {
  const width = Math.min(WINDOW_CONTENT.width, workArea.width - FRAME.width);
  const height = Math.min(WINDOW_CONTENT.height, workArea.height - FRAME.height);
  return { width, height, minWidth: width, minHeight: height, maxWidth: width, maxHeight: height };
}
