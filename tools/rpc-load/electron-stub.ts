// ─── Electron stand-in for the RPC load tool ───
// The main-process services run in plain Node. Nothing here shows a window or encrypts anything.
import { EventEmitter } from 'node:events';

const userData = process.env.RPC_LOAD_HOME ?? '';
if (!userData) throw new Error('RPC_LOAD_HOME is not set');

export const app = Object.assign(new EventEmitter(), {
  getPath: () => userData,
  getAppPath: () => process.cwd(),
  getVersion: () => '0.0.0-rpc-load',
  getLocale: () => 'en',
  isPackaged: false,
  quit: () => undefined,
});
export const BrowserWindow = Object.assign(class {}, { getAllWindows: () => [] as unknown[], getFocusedWindow: () => null });
export const safeStorage = {
  isEncryptionAvailable: () => false,
  encryptString: (s: string) => Buffer.from(s),
  decryptString: (b: Buffer) => b.toString(),
};
// Handlers are kept so PAGES=all can call them as the window does.
const shared = globalThis as { __rpcLoadHandlers?: Map<string, (...a: unknown[]) => unknown> };
const ipcHandlers = (shared.__rpcLoadHandlers ??= new Map<string, (...a: unknown[]) => unknown>());
export const ipcMain = { handle: (channel: string, fn: (...a: unknown[]) => unknown) => void ipcHandlers.set(channel, fn), on: () => undefined, removeHandler: (channel: string) => void ipcHandlers.delete(channel) };
export const shell = { openExternal: async () => undefined };
export const dialog = {};
export const nativeImage = {};
export const powerMonitor = new EventEmitter();
export const net = { isOnline: () => true };
export default { app, BrowserWindow, safeStorage, ipcMain, shell, dialog, nativeImage, powerMonitor, net };
