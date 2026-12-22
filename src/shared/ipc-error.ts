// ─── IPC error text ───
// Electron rejects a failed handler with "Error invoking remote method '<channel>': Error: <message>".
// That prefix reached every error banner and toast (v0.3.2: Reconnect servers, wallet create). The
// preload strips it once, so the renderer only ever sees the message the main process wrote.
const IPC_ERROR_PREFIX = /^Error invoking remote method '[^']+': (?:[A-Za-z]*Error: )?/;

export function cleanIpcError(err: unknown, sampleData = false): unknown {
  if (err instanceof Error && err.message.includes('No handler registered')) {
    if (sampleData) return new Error('This action is unavailable in simulation.');
    // The window loads its files from disk each time, the process behind it does not: closing the window can
    // hide it in the tray, and a reload keeps it, so after an update a new window can talk to the old process.
    return new Error('The app was updated while it was running. Quit it from its tray icon, then open it again.');
  }
  if (err instanceof Error && IPC_ERROR_PREFIX.test(err.message)) {
    const clean = new Error(err.message.replace(IPC_ERROR_PREFIX, ''));
    clean.name = err.name;
    return clean;
  }
  return err;
}
