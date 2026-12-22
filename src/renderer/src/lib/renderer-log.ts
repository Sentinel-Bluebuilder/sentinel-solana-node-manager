// ─── The window's errors in app.log ───
// console.error / console.warn and uncaught errors stay in the window's console as before, and a copy goes to
// main (window.api.system.log), which scrubs, caps and rate-limits it. So diagnostics show what went wrong here too.

type Level = 'error' | 'warn';

const MAX = 1_000;

function describe(value: unknown): string {
  if (value instanceof Error) return `${value.name}: ${value.message}${value.stack ? '\n' + value.stack.split('\n').slice(1, 4).join('\n') : ''}`;
  if (typeof value === 'string') return value;
  if (value === undefined || value === null || typeof value !== 'object') return String(value);
  try {
    return JSON.stringify(value) ?? String(value);
  } catch (err) {
    return `[${(value as object).constructor?.name ?? 'object'} not shown: ${(err as Error).message}]`;
  }
}

export function formatLogArgs(args: readonly unknown[]): string {
  const text = args.map(describe).join(' ');
  return text.length > MAX ? text.slice(0, MAX) + '…' : text;
}

/** Install once at start-up. Returns a function that puts everything back (tests, hot reload). */
export function installRendererLog(target: Window & typeof globalThis = window): () => void {
  const original = { error: target.console.error, warn: target.console.warn };
  let sending = false;
  const send = (level: Level, args: readonly unknown[]): void => {
    // A failure while sending would log again and send again: one at a time, and its own failure is not sent.
    if (sending || !target.api?.system?.log) return;
    sending = true;
    try {
      void target.api.system.log(level, formatLogArgs(args)).catch((err: unknown) => {
        original.warn.call(target.console, '[log] window line not written to app.log', err);
      });
    } finally {
      sending = false;
    }
  };
  target.console.error = (...args: unknown[]) => {
    original.error.apply(target.console, args);
    send('error', args);
  };
  target.console.warn = (...args: unknown[]) => {
    original.warn.apply(target.console, args);
    send('warn', args);
  };
  return () => {
    target.console.error = original.error;
    target.console.warn = original.warn;
  };
}
