import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/snm-test', getVersion: () => '0.0.0', on: () => undefined, isPackaged: false },
  safeStorage: { isEncryptionAvailable: () => false },
  BrowserWindow: { getAllWindows: () => [] },
}));

import { MAIN_COMMANDS } from '../../src/main/services/cli-registry';

// Everything the window can ask for must also work from the command line, so a script can test all of it.
// A new function in src/preload/index.ts needs a command here, or a reason why it cannot have one.

/** Functions whose command has another name. The rest are matched by name: NODES_SET_HOST is nodes.setHost. */
const COMMAND: Record<string, string> = {
  CHAIN_HEALTH: 'settings.chainHealth', RPC_USAGE: 'settings.rpcUsage', RPC_OLD_NODES: 'settings.nodesOnOldRpc',
  CHAIN_HOST_GET: 'nodes.chainHost', CHAIN_HOST_SET: 'nodes.chainHost', DEPLOY_CANCEL: 'deploy.cancel',
  NETWORK_NODES: 'nodes.network', NODES_ADOPT_HOST: 'nodes.adopt', NODES_SET_HANDSHAKE_DNS: 'nodes.setHns',
  NODES_PUBLISH_SPECS: 'nodes.publishSpecs', NODES_SSH_STATUS: 'nodes.sshStatus', NODES_EXPORT_MNEMONIC: 'nodes.revealMnemonic',
  SSH_LOGINS_LIST: 'logins.list', SSH_LOGINS_FORGET: 'logins.forget', SYSTEM_DIAGNOSTICS: 'system.exportDiagnostics',
  TEST_ESCROW_STATUS: 'nodes.testEscrow', TEST_ESCROW_RECLAIM: 'nodes.testEscrow', WALLET_QR: 'wallet.qrSvg',
  CHECK: 'updater.check', INSTALL: 'updater.install', STATUS: 'updater.status',
};

const ONLY_WINDOW: Record<string, string> = {
  SIMULATION_SWITCH: 'switches the desktop window between the live session and sample data',
  SIMULATION_NODE_STATE: 'changes a sample node in the desktop simulation',
  SIMULATION_CONNECT_SERVER: 'answers a sample server login in the desktop simulation',
  WALLET_DRAFT: 'a phrase shown in the window before it is checked; wallet.create prints it and saves at once',
  WALLET_DRAFT_DISCARD: 'drops that phrase',
  WALLET_REVEAL_PHRASE: 'the wallet phrase is shown on the screen only, behind the app password',
  WALLET_PHRASE_CHECKED: 'words typed back in the window',
  WALLET_PHRASE_WALLETS: 'the list to choose from on the restore page; wallet.restore has --path',
  WALLET_SET_ASIDE: 'a button for a wallet file that does not open; on the command line wallet.logout clears it',
  CLI_COMMANDS: 'the list behind the command-line page; `help` prints it',
  CLI_EXEC: 'runs a command typed on the command-line page',
  CLI_RUN: 'runs a command typed on the command-line page',
  CLI_START: 'without the CLI server there is nobody to ask',
  CLI_STOP: 'would cut off the command itself',
  CLI_STATUS: 'a reply is the answer',
  CLI_OPEN_POWERSHELL: 'opens a terminal window',
  DOCKER_OPEN_SETTINGS: 'brings the Docker Desktop window to the front',
  NODES_VIEWING: 'tells which node page is open in the window; nodes.status and nodes.logs read the log tail when asked',
  SYSTEM_LIVE_STATS_START: 'a stream for the System page; system.report has the same figures',
  SYSTEM_LIVE_STATS_STOP: 'ends that stream',
  SYSTEM_LOW_GRAPHICS: 'whether the window draws without effects',
  SYSTEM_FORGET_CLIPBOARD: 'takes a phrase copied in the window off the clipboard',
  SYSTEM_RENDERER_LOG: 'the window\'s own console errors, written to app.log; nothing to run from a terminal',
  SECURITY_FORGET_PASSWORD: 'gives up the keys the password protects; only a person at the lock screen decides that',
  SYSTEM_SET_LANGUAGE: 'the language of the tray menu, set by the window',
  REPORT_HISTORY: 'rows of a report page; earnings.* and usage.* return the same records',
  REPORT_TABLE_EXPORT: 'saves the table on screen; earnings.export and usage.export write the records',
  EARNINGS_CANCEL_RECEIPT_CHECK: 'cancels the receipt check started by this Electron window',
};

const preload = readFileSync(path.resolve(__dirname, '../../src/preload/index.ts'), 'utf8');
const asked = [...new Set([...preload.matchAll(/invoke(?:<[^(]*>)?\(\s*IPC(?:_UPDATER)?\.([A-Z_]+)/g)].map((m) => m[1]))].sort();
const commands = new Set(MAIN_COMMANDS.map((c) => c.name));
const byName = (channel: string): string => {
  const [group, ...rest] = channel.toLowerCase().split('_');
  return `${group}.${rest.map((w, i) => (i ? w[0].toUpperCase() + w.slice(1) : w)).join('')}`;
};

describe('the command line covers the window', () => {
  it('finds the functions of the window', () => expect(asked.length).toBeGreaterThan(100));

  it.each(asked)('%s', (channel) => {
    if (ONLY_WINDOW[channel]) return expect(COMMAND[channel]).toBeUndefined();
    expect(commands, `add a command for ${channel}, or a reason in ONLY_WINDOW`).toContain(COMMAND[channel] ?? byName(channel));
  });

  it('keeps no entry for a function that is gone', () => {
    expect([...Object.keys(COMMAND), ...Object.keys(ONLY_WINDOW)].filter((c) => !asked.includes(c))).toEqual([]);
  });
});
