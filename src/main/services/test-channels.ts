import { PublicKey } from '@solana/web3.js';
import { readAccount } from './account-cache';
import { MINT, PROGRAM_ID } from './chain';
import { chainClockOffset, chainSecondsAsLocal } from './chain-read';
import { ctl, ctlConfigToml, programParams, type TxResult } from './dvpnctl';
import { camelKeys } from './ctl-json';
import type { NodeRuntime } from './node-runtime';
import { openWalletCtl } from './node-manager';
import { appKeypair, tokenAccount } from './wallet';
import { keypairToJson } from './keys';
import { getSettings } from './settings';
import { pickRPC } from './solana-client';
import { readStore, writeStore } from './store';
import { RESERVED_RUNTIME_HOME_IDS, shouldLogRepeat, sweepIsDue } from './validate';
import { addEvent } from './events';
import { log } from './logger';

/**
 * Close the voucher and stream channels that "Test node" opened and return their
 * unspent escrow to the app wallet.
 *
 *   open (0)     → start_close_channel (starts the 7200 s grace that lets the
 *                  node redeem outstanding vouchers)
 *   closing (1)  → once closeStartedAt + grace has passed: close_channel, which
 *                  credits escrow − redeemed to the wallet's User balance
 *   finally      → withdraw_user_balance to the wallet's token account
 *   stream       → close_channel at once (settles the time used; no grace)
 *
 * Only channels recorded in store.testChannels are touched — never anything
 * else the same wallet may own. The User balance is withdrawn only when this
 * sweep closed a channel (or a previous sweep closed one and its withdraw
 * failed — `testChannelRefundPending`), so a wallet shared with other tools
 * never has its balance moved underneath them.
 */

// A dedicated scratch id (UUID shape is required by the runtime). Taken from the shared
// reserved list so host-leftover cleanup passes over it.
const WALLET_CTL_ID = RESERVED_RUNTIME_HOME_IDS[1];
// Key-less home for read-only channel listings, apart from the sweep's signing home.
const CHANNEL_LIST_ID = RESERVED_RUNTIME_HOME_IDS[2];

interface RawChannel {
  owner: string;
  node: string;
  status: number;
  mode: number;
  escrow: number;
  redeemed: number;
  closeStartedAt: number;
  rentPayer?: string;
}

export interface SweepResult {
  /** True when nothing was sent: `startedClose` / `closed` list what WOULD be sent. */
  dryRun: boolean;
  startedClose: string[];
  closed: string[];
  pending: Array<{ channel: string; maturesAt: string }>;
  withdrawnBase: number;
  /** Base units sitting in the wallet's User balance after this sweep (0 when withdrawn). */
  userBalanceBase: number;
  errors: string[];
}

type Store = Awaited<ReturnType<typeof readStore>>;

const ours = (s: Store, mark: string | undefined): boolean => Boolean(mark && mark === s.wallet?.address);

/** Deposits of the wallet that is signed in. Another wallet's cannot be closed with this key: they wait for it. */
const ownChannels = (s: Store): NonNullable<Store['testChannels']> => (s.testChannels ?? []).filter((c) => ours(s, c.wallet));

function pendingRefunds(s: Store, wallet: string): Record<string, number | null> {
  return {
    ...(s.testChannelRefundPending && s.testChannelRefundWallet === wallet ? { legacy: null } : {}),
    ...(s.testChannelRefunds?.[wallet] ?? {}),
  };
}

function refundTotal(refunds: Record<string, number | null>): number | null {
  let total = 0;
  for (const amount of Object.values(refunds)) {
    if (amount === null || !Number.isSafeInteger(amount) || amount < 0) return null;
    total += amount;
  }
  return Number.isSafeInteger(total) ? total : null;
}

async function savePendingRefunds(wallet: string, refunds: Record<string, number | null>): Promise<void> {
  const s = await readStore();
  const next = { ...s.testChannelRefunds };
  if (Object.keys(refunds).length) next[wallet] = { ...refunds };
  else delete next[wallet];
  s.testChannelRefunds = next;
  if (s.testChannelRefundWallet === wallet) {
    s.testChannelRefundPending = false;
    delete s.testChannelRefundWallet;
  }
  await writeStore(s);
}

export async function recordTestChannel(channel: string, node: string, wallet: string): Promise<void> {
  const s = await readStore();
  s.testChannels = s.testChannels ?? [];
  const previous = s.testChannels.find((c) => c.channel === channel);
  if (previous && previous.wallet === wallet) return;
  if (previous) previous.wallet = wallet;
  else s.testChannels.push({ channel, node, wallet, openedAt: new Date().toISOString() });
  await writeStore(s);
}

/**
 * The app wallet's channels to `node` that exist on chain now (read-only, no key).
 * The self-test lists them before and after its run, so a channel whose open landed
 * while `session start` still failed (RPC 429, daemon error) is recorded too; its
 * escrow would otherwise never come back.
 */
export async function walletChannelsTo(node: string, owner: string, imageTag?: string): Promise<Set<string>> {
  const rt = await openWalletCtl(CHANNEL_LIST_ID, imageTag); // local Docker, else a connected server (fix A)
  try {
    await rt.prepare();
    await rt.writeFile('ctl/config.toml', ctlConfigToml(await pickRPC()), 0o600);
    const rows = await ctl<Array<{ address: string; value: unknown }>>(rt, ['channel', 'search', '--owner', owner], 'listing the wallet channels');
    return new Set(rows.filter((r) => (camelKeys(r.value) as RawChannel).node === node).map((r) => r.address));
  } finally {
    await rt.removeHome().catch((err: unknown) => log.debug('channel list home cleanup failed', { err: (err as Error).message }));
    await rt.close();
  }
}

export function userPda(owner: string): string {
  return PublicKey.findProgramAddressSync([Buffer.from('user'), new PublicKey(owner).toBuffer()], new PublicKey(PROGRAM_ID))[0].toBase58();
}

const gap = () => new Promise((r) => setTimeout(r, 7_000));

async function userBalance(rt: NodeRuntime, owner: string): Promise<number> {
  try {
    const user = await ctl<{ value: { balance: number } }>(rt, ['user', 'show', userPda(owner)], 'reading the wallet user balance');
    return user.value.balance;
  } catch (err) {
    // No User account yet means nothing was ever credited: balance 0.
    if (/not found|does not exist|account .*empty|no data/i.test((err as Error).message)) return 0;
    throw err;
  }
}

/** Read fresh, never from the cache. Unsure counts as "still there": the channel is looked at again next time. */
async function channelGone(channel: string): Promise<boolean> {
  try {
    return !(await readAccount(channel)).info;
  } catch (err) {
    log.debug('test channel not read; kept for the next sweep', { channel, err: (err as Error).message });
    return false;
  }
}

let sweepQueue: Promise<unknown> = Promise.resolve();

/**
 * One sweep at a time. The command and the app's own sweep used to run side by side: both sent a
 * close for the same channels, and the slower one reported errors for money that had come back
 * (Mac, 2026-12-13). A second caller now waits and then works on what is left.
 */
export function sweepTestChannels(opts: { dryRun?: boolean } = {}): Promise<SweepResult> {
  const requestedWallet = readStore().then((store) => store.wallet);
  const run = sweepQueue.then(async () => {
    const wallet = await requestedWallet;
    if (!wallet?.address) throw new Error('No wallet yet.');
    if ((await readStore()).wallet !== wallet) throw new Error('The connected wallet changed. Check the wallet and try again.');
    return sweepNow(opts, wallet.address);
  });
  // The caller of a failed sweep gets its error from `run`; the next one in line must still start.
  sweepQueue = run.catch((err: unknown) => log.debug('test channel sweep failed, next may start', { err: (err as Error).message }));
  return run;
}

async function sweepNow(opts: { dryRun?: boolean }, owner: string): Promise<SweepResult> {
  const dryRun = !!opts.dryRun;
  const out: SweepResult = { dryRun, startedClose: [], closed: [], pending: [], withdrawnBase: 0, userBalanceBase: 0, errors: [] };
  const store = await readStore();
  const tracked = (store.testChannels ?? []).filter((channel) => channel.wallet === owner);
  const refunds = pendingRefunds(store, owner);
  const wallet = await appKeypair(owner);
  const rt = await openWalletCtl(WALLET_CTL_ID); // local Docker, else a connected server (fix A)
  try {
    await rt.prepare();
    await rt.writeFile('ctl/keys/owner.json', keypairToJson(wallet), 0o600);
    await rt.writeFile('ctl/config.toml', ctlConfigToml(await pickRPC(), undefined, (await getSettings()).priorityFeeMicroLamports), 0o600);
    const params = await programParams(rt);
    // camelKeys: newer dvpnctl prints snake_case keys (see ctl-json.ts).
    const live = (await ctl<Array<{ address: string; value: unknown }>>(rt, ['channel', 'search', '--owner', owner], 'listing channels')).map(
      (r) => ({ address: r.address, value: camelKeys(r.value) as RawChannel }),
    );
    const byAddr = new Map(live.filter((c) => c.value.owner === owner).map((c) => [c.address, c.value]));
    // The grace runs on the chain's clock; the times kept are on this computer's, for sweepIsDue (round 3).
    const offset = await chainClockOffset({ maxAgeMs: 10 * 60_000 });
    const now = Math.floor((Date.now() + offset) / 1000);
    const keep: typeof tracked = [];
    const unconfirmedCloses = new Set<string>();
    let hasUnattributedBalance: boolean | undefined;

    for (const t of tracked) {
      const v = byAddr.get(t.channel);
      if (!v) {
        // Not in the search answer. Gone only when the account itself is gone: a search served by a server that is
        // behind misses a channel opened seconds ago (this sweep runs right after each test), and a channel dropped
        // from this list never gets its escrow back.
        if (dryRun || !(await channelGone(t.channel))) keep.push(t);
        continue;
      }
      try {
        if (v.status === 0 && v.mode === 0) {
          if (!dryRun) await ctl<TxResult>(rt, ['channel', 'start-close-channel', '--channel', t.channel], 'start-closing a test channel');
          out.startedClose.push(t.channel);
          out.pending.push({ channel: t.channel, maturesAt: chainSecondsAsLocal(now + params.channelCloseGraceSeconds, offset) });
          keep.push(dryRun ? t : { ...t, closeMaturesAt: chainSecondsAsLocal(now + params.channelCloseGraceSeconds, offset) });
          if (!dryRun) await gap();
        } else if (v.status === 1 || (v.status === 0 && v.mode === 1)) {
          // A stream channel (nodes.test --mode stream, F2) has no grace: close_channel settles the time used and
          // returns the rest at once; start_close_channel refuses it (ModeNotVoucher). Before this it was kept open
          // for ever (chaos30 51137128221: 0.2 tDVPN held per per-hour test).
          const ready = v.mode === 1 ? now : v.closeStartedAt + params.channelCloseGraceSeconds;
          if (now < ready) {
            out.pending.push({ channel: t.channel, maturesAt: chainSecondsAsLocal(ready, offset) });
            keep.push({ ...t, closeMaturesAt: chainSecondsAsLocal(ready, offset) });
            continue;
          }
          if (!dryRun) {
            if (!(t.channel in refunds)) {
              if (hasUnattributedBalance === undefined) {
                const previous = await userBalance(rt, owner).catch(() => undefined);
                hasUnattributedBalance = previous === undefined || previous !== refundTotal(refunds);
              }
              const credit = v.escrow - v.redeemed;
              refunds[t.channel] = !hasUnattributedBalance && Number.isSafeInteger(credit) && credit >= 0 ? credit : null;
              // A close can land even if the process stops before it receives the answer.
              await savePendingRefunds(owner, refunds);
            }
            unconfirmedCloses.add(t.channel);
            await ctl<TxResult>(
              rt,
              ['channel', 'close-channel', '--channel', t.channel, '--node', v.node, '--user', userPda(owner), '--rent-payer', v.rentPayer ?? owner],
              'closing a test channel',
            );
            unconfirmedCloses.delete(t.channel);
            await gap();
          } else {
            keep.push(t);
          }
          out.closed.push(t.channel);
        } else {
          keep.push(t);
        }
      } catch (err) {
        out.errors.push(`${t.channel}: ${(err as Error).message}`);
        keep.push(t);
        // A close that timed out may still have landed and credited the User
        // balance: make sure the next sweep withdraws whatever is there.
      }
    }

    // Refund: only what our own closes credited (this run, or a previous run
    // whose withdraw failed). Never touch a balance we did not create.
    if (Object.keys(refunds).length) {
      try {
        const bal = await userBalance(rt, owner);
        out.userBalanceBase = bal;
        const expected = refundTotal(refunds);
        const awaitingClose = unconfirmedCloses.size > 0 || keep.some((channel) => channel.channel in refunds);
        if (bal > 0 && !awaitingClose && expected !== bal) {
          out.errors.push('The wallet user balance does not match the recorded test refunds. It was left in the wallet user account.');
        } else if (bal > 0 && !awaitingClose) {
          if (!dryRun) {
            await ctl<TxResult>(
              rt,
              ['user', 'withdraw-user-balance', '--owner-token', tokenAccount(owner).toBase58(), '--mint', MINT, '--vault', params.vault, '--rent-payer', owner],
              'withdrawing the user balance',
            );
            out.withdrawnBase = bal;
            out.userBalanceBase = 0;
            await savePendingRefunds(owner, {});
          }
        } else if (!bal && !awaitingClose && !dryRun) {
          await savePendingRefunds(owner, {});
        }
      } catch (err) {
        out.errors.push(`withdraw-user-balance: ${(err as Error).message}`);
      }
    }

    if (!dryRun) {
      const s = await readStore();
      // Merge: a test session that finished while this sweep ran may have
      // recorded a new channel; it must not be dropped.
      const seen = new Set(tracked.map((t) => t.channel));
      s.testChannels = [...keep, ...(s.testChannels ?? []).filter((c) => c.wallet !== owner || !seen.has(c.channel))];
      await writeStore(s);
      if (out.closed.length || out.startedClose.length) {
        await addEvent({
          kind: 'withdraw-sent',
          wallet: owner,
          title: 'Test channels swept',
          subtitle: `${out.startedClose.length} closing, ${out.closed.length} closed, ${out.withdrawnBase / 1e6} tDVPN back, ${out.pending.length} waiting`,
        });
      }
    }
  } finally {
    await rt.removeFile('ctl/keys/owner.json').catch((err: unknown) => log.warn('wallet ctl key cleanup failed', { err: String(err) }));
    // Throwaway reserved home; on a helper server (fix A) nothing of the wallet may stay behind.
    await rt.removeHome().catch((err: unknown) => log.warn('wallet ctl home cleanup failed', { err: String(err) }));
    await rt.close();
  }
  return out;
}

// ─── Test escrow: status + automatic reclaim (fix B, 0.3.1) ───

export interface TestEscrowStatus {
  /** Test channels whose escrow is not home yet. */
  channels: number;
  /** Open channels (close not started). */
  open: number;
  /** Earliest time a closing channel can be closed (ISO), if any is waiting. */
  nextMaturesAt?: string;
  /** A close credited the wallet's User balance and its withdraw still has to run. */
  refundPending: boolean;
  lastError?: { message: string; at: number };
  lastSweepAt?: number;
}

let lastAutoSweep = 0;
let lastSweepAt: number | undefined;
let lastSweepError: { message: string; at: number } | undefined;
let lastSweepWallet: string | undefined;
// The last failure written to app.log (T4: a failure that repeats every tick is logged once an hour).
let lastLoggedSweepFail: { message: string; at: number } | undefined;
let sweepRunning = false;
const AUTO_SWEEP_MIN_GAP_MS = 10 * 60_000;

export async function testEscrowStatus(): Promise<TestEscrowStatus> {
  const s = await readStore();
  const tracked = ownChannels(s);
  const waiting = tracked.map((t) => t.closeMaturesAt).filter((x): x is string => !!x).sort();
  return {
    channels: tracked.length,
    open: tracked.filter((t) => !t.closeMaturesAt).length,
    nextMaturesAt: waiting[0],
    refundPending: Boolean(s.wallet?.address && Object.keys(pendingRefunds(s, s.wallet.address)).length),
    lastError: lastSweepWallet === s.wallet?.address ? lastSweepError : undefined,
    lastSweepAt: lastSweepWallet === s.wallet?.address ? lastSweepAt : undefined,
  };
}

/**
 * Run the sweep when it has work (called after every self-test and by the poller).
 * `force` skips the 10-minute gap (right after a test, or the user's button).
 * Failures are kept for the Wallet card (fix F), never only logged.
 */
export async function autoSweepTestChannels(opts: { force?: boolean } = {}): Promise<SweepResult | null> {
  if (sweepRunning) return null;
  const s = await readStore();
  const wallet = s.wallet?.address;
  if (!wallet) return null;
  const tracked = ownChannels(s);
  const st = { open: tracked.filter((t) => !t.closeMaturesAt).length, refundPending: Object.keys(pendingRefunds(s, wallet)).length > 0 };
  const maturities = tracked.map((t) => t.closeMaturesAt).filter((x): x is string => !!x);
  if (!sweepIsDue(st, maturities, Date.now())) return null;
  if (!opts.force && Date.now() - lastAutoSweep < AUTO_SWEEP_MIN_GAP_MS) return null;
  const unlocked = await appKeypair().then(() => true, (err: unknown) => (log.debug('auto sweep: no wallet', { err: (err as Error).message }), false));
  if (!unlocked) return null;
  if ((await readStore()).wallet?.address !== wallet) return null;
  lastAutoSweep = Date.now();
  if (lastSweepWallet !== wallet) lastSweepAt = undefined;
  lastSweepWallet = wallet;
  sweepRunning = true;
  try {
    const r = await sweepTestChannels();
    lastSweepAt = Date.now();
    lastSweepError = r.errors.length ? { message: r.errors.join('; ').slice(0, 400), at: Date.now() } : undefined;
    const fields = { startedClose: r.startedClose.length, closed: r.closed.length, pending: r.pending.length, withdrawnBase: r.withdrawnBase, errors: r.errors.length };
    // A sweep that only waited on grace periods sends nothing: debug, or it repeats every 10 min (T4).
    if (r.startedClose.length || r.closed.length || r.withdrawnBase) log.info('test escrow sweep', fields);
    else if (lastSweepError && shouldLogRepeat(lastLoggedSweepFail, lastSweepError.message, Date.now())) {
      lastLoggedSweepFail = { message: lastSweepError.message, at: Date.now() };
      log.warn('test escrow sweep', { ...fields, firstError: lastSweepError.message });
    } else log.debug('test escrow sweep', fields);
    if (!lastSweepError) lastLoggedSweepFail = undefined;
    return r;
  } catch (err) {
    const message = (err as Error).message.slice(0, 400);
    lastSweepError = { message, at: Date.now() };
    if (shouldLogRepeat(lastLoggedSweepFail, message, Date.now())) {
      lastLoggedSweepFail = { message, at: Date.now() };
      log.warn('test escrow sweep failed (repeats are logged once an hour; the Wallet card shows the latest)', { err: message });
    } else log.debug('test escrow sweep failed', { err: message });
    throw err;
  } finally {
    sweepRunning = false;
  }
}
