/** Copies a recovery phrase. The app takes it off the clipboard again after a minute. */
export async function copySecret(text: string): Promise<void> {
  await navigator.clipboard.writeText(text);
  try {
    await window.api.system.forgetClipboard(text);
  } catch (err) {
    console.warn('the clipboard will not be emptied', (err as Error).message);
  }
}
