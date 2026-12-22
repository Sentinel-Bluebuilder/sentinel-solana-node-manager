import { pathToFileURL } from 'node:url';
import { ipcMain, session, type IpcMainInvokeEvent } from 'electron';
import { IPC } from '../../shared/types';
import { AppLockedError, isLocked } from './app-password';
import { log } from './logger';

/** What the lock screen needs. Everything else waits for the app password. */
const WHILE_LOCKED = new Set<string>([
  IPC.SECURITY_STATUS, IPC.SECURITY_UNLOCK, IPC.SECURITY_FORGET_PASSWORD, IPC.SYSTEM_SET_LANGUAGE, IPC.SYSTEM_LOW_GRAPHICS,
]);

/** The simulation view's own session. Its page may only reach the sample reads it registers itself. */
export const SAMPLE_PARTITION = 'node-manager-samples';

// Rules 5, 13 and 17 of Electron's security checklist (electron/electron docs/tutorial/security.md).

/** True only for the app's own page: the built index.html, or the dev server while developing. */
export function isAppPage(url: string | undefined, page: { file: string; devUrl?: string }): boolean {
  if (!url) return false;
  try {
    const u = new URL(url);
    if (page.devUrl) return u.origin === new URL(page.devUrl).origin;
    const own = pathToFileURL(page.file);
    const same = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
    return u.protocol === 'file:' && u.host === own.host && same(decodeURIComponent(u.pathname)) === same(decodeURIComponent(own.pathname));
  } catch (err) {
    log.debug('page address not readable', { err: (err as Error).message });
    return false;
  }
}

/**
 * Every call from a window is answered only for the main frame of the app's own page. Called once,
 * before any handler is registered, so a handler added later cannot miss the check.
 */
export function guardIpc(page: { file: string; devUrl?: string }): void {
  const handle = ipcMain.handle.bind(ipcMain);
  ipcMain.handle = (channel, listener) => handle(channel, (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    const frame = event.senderFrame;
    // A channel the simulation does not answer falls through to here: refuse it in words the user understands.
    if (event.sender.session === session.fromPartition(SAMPLE_PARTITION) && frame && !frame.parent && isAppPage(frame.url, page)) {
      throw new Error('This action is unavailable in simulation.');
    }
    if (event.sender.session !== session.defaultSession || !frame || frame.parent || !isAppPage(frame.url, page)) {
      log.warn('refused a call that did not come from the app window', { channel });
      throw new Error('Window unavailable');
    }
    if (isLocked() && !WHILE_LOCKED.has(channel)) throw new AppLockedError();
    return listener(event, ...args);
  });
}

/** The window needs one web permission: putting text on the clipboard. Everything else is refused. */
export function guardPermissions(): void {
  const allowed = (permission: string) => permission === 'clipboard-sanitized-write';
  session.defaultSession.setPermissionRequestHandler((_web, permission, answer) => answer(allowed(permission)));
  session.defaultSession.setPermissionCheckHandler((_web, permission) => allowed(permission));
}
