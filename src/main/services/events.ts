import { BrowserWindow } from 'electron';
import crypto from 'node:crypto';
import { readStore, writeStore } from './store';
import { eventsOf, knownNodeWallets } from './wallet-scope';
import { IPC, type AppEvent } from '../../shared/types';

/**
 * Event log powering the UI's "Recent Activity" cards.
 *
 * Anyone appending to this log should go through {@link addEvent} so that
 * the renderer gets a broadcast push immediately (EVENTS_CHANGED).
 */

// A 1,000-node batch writes about three events a node (started, funded, online): 200 kept only the
// last few dozen nodes. The Activity page pages through what is kept.
export const MAX_EVENTS = 5000;

export async function addEvent(
  partial: Omit<AppEvent, 'id' | 'timestamp'>,
): Promise<AppEvent> {
  const store = await readStore();
  const event: AppEvent = {
    ...partial,
    id: crypto.randomUUID(),
    timestamp: new Date().toISOString(),
  };
  store.events = [event, ...store.events].slice(0, MAX_EVENTS);
  await writeStore(store);
  broadcast(IPC.EVENTS_CHANGED, null);
  return event;
}

export async function listEvents(limit = 50): Promise<AppEvent[]> {
  const store = await readStore();
  const address = store.wallet?.address;
  const events = address ? eventsOf(address, store.events, knownNodeWallets(store)) : [];
  return events.slice(0, limit).map(plainSeparators);
}

/**
 * Events written before the design standard joined their parts with " · "; the standard bans dot
 * separators, so older titles and subtitles are shown with commas instead. The stored log is left
 * as it was.
 */
function plainSeparators(e: AppEvent): AppEvent {
  const fix = (t: string): string => (t ? t.split(' · ').join(', ') : t);
  let subtitle = fix(e.subtitle);
  // Entries from before 2026-12 carried raw data: a JSON dump, a bare link (the row has its own link)
  // and base units.
  if (e.kind === 'node-redeemed' && subtitle.startsWith('{')) subtitle = 'User payments settled on chain';
  else if (e.kind === 'node-delisted' && /^https?:/.test(subtitle)) subtitle = 'New users can no longer find it';
  else if (e.kind === 'node-test-passed') {
    subtitle = subtitle.replace(/^(\d+) B through the tunnel, revenue \+(\d+)$/, (_, b: string, r: string) => `${(Number(b) / 1_000_000).toFixed(1)} MB through the tunnel, earned ${Number(r) / 1_000_000} tDVPN`);
  }
  return { ...e, title: fix(e.title), subtitle };
}

function broadcast(channel: string, payload: unknown) {
  for (const win of BrowserWindow.getAllWindows()) {
    win.webContents.send(channel, payload);
  }
}
