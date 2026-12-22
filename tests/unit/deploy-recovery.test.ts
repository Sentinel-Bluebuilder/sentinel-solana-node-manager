import { classifySshFailure } from '../../src/main/services/ssh-failure';
import { serverKeyChanged } from '../../src/renderer/src/components/TrustServerKey';
import { describe, expect, it } from 'vitest';
import { SSH_CONNECT_ATTEMPTS, ctlImageChoice, failedDeployVerdict, firstRemovalStage, recoverFundedDeploy, sshConnectError, sshConnectRetryable } from '../../src/main/services/validate';

/**
 * A remote deploy whose open_node failed in SIMULATION (no transaction) must sweep the
 * funding back and drop the record. Seen on ddv-c6-remote (Q0322/Q0323): recovery read
 * the node account through dvpnctl on LOCAL Docker, the remote node's image was not
 * there, the read failed, the failure was taken as "opened", and the record was marked
 * on chain and parked in a removal that retried "No such image" forever, with
 * 0.05 SOL + 1 tDVPN left on the node key.
 */
describe('failedDeployVerdict', () => {
  it('opened when the node account exists', () => {
    expect(failedDeployVerdict('exists')).toBe('opened');
  });
  it('funded (sweep + drop) when the account is missing', () => {
    expect(failedDeployVerdict('missing')).toBe('funded');
  });
  it('keeps the record when the chain could not be read — never guesses "opened"', () => {
    expect(failedDeployVerdict('unknown')).toBe('keep');
    expect(failedDeployVerdict('unknown')).not.toBe('opened');
  });
});

/**
 * A deploy cancelled while open_node was on its way (live CLI lane, 2026-12-21): the chain still said "not opened",
 * recovery deleted the node's folder, open_node landed, the sweep failed on chain, and the bond sat in a node with
 * no config that crash-looped and could not be removed. The key is swept first (an empty key cannot open a node),
 * and the folder goes only once the key is empty and the node is not on chain.
 */
describe('recoverFundedDeploy', () => {
  const steps = (o: { sweepFails?: boolean; empty?: boolean; openedAfter?: boolean; state?: 'exists' | 'missing' | 'unknown' }) => {
    const done: string[] = [];
    let opened = false;
    return {
      done,
      s: {
        sweep: async () => {
          done.push('sweep');
          if (o.openedAfter) opened = true; // open_node lands while the sweep runs
          if (o.sweepFails) throw new Error('Transaction failed on chain: Custom 1');
        },
        keyEmpty: async () => o.empty ?? true,
        removeIfOpened: async () => {
          done.push('removeIfOpened');
          if (opened) done.push('removal');
          return opened;
        },
        nodeState: async () => o.state ?? (opened ? 'exists' : 'missing'),
        removeHome: async () => void done.push('removeHome'),
      },
    };
  };
  it('sweeps before it deletes the node folder', async () => {
    const { s, done } = steps({});
    await expect(recoverFundedDeploy(s)).resolves.toBe('forget');
    expect(done.indexOf('sweep')).toBeLessThan(done.indexOf('removeHome'));
  });
  it('open_node landed and the sweep failed: normal removal, the folder is kept', async () => {
    const { s, done } = steps({ sweepFails: true, openedAfter: true });
    await expect(recoverFundedDeploy(s)).resolves.toBe('removal');
    expect(done).not.toContain('removeHome');
  });
  it('open_node landed during a sweep that went through: removal, the folder is kept', async () => {
    const { s, done } = steps({ openedAfter: true, empty: false });
    await expect(recoverFundedDeploy(s)).resolves.toBe('removal');
    expect(done).not.toContain('removeHome');
  });
  it('a failed sweep with nothing on chain keeps the record and the folder', async () => {
    const { s, done } = steps({ sweepFails: true });
    await expect(recoverFundedDeploy(s)).rejects.toThrow(/Custom 1/);
    expect(done).not.toContain('removeHome');
  });
  it('a key still holding funds keeps the record and the folder', async () => {
    const { s, done } = steps({ empty: false });
    await expect(recoverFundedDeploy(s)).rejects.toThrow(/still holds/);
    expect(done).not.toContain('removeHome');
  });
  it('a chain that cannot be read keeps the record and the folder', async () => {
    const { s, done } = steps({ state: 'unknown' });
    await expect(recoverFundedDeploy(s)).rejects.toThrow(/could not read the chain/);
    expect(done).not.toContain('removeHome');
  });
});

describe('ctlImageChoice', () => {
  it('uses the node image when this machine has it', () => {
    expect(ctlImageChoice({ nodeTag: 'node-manager/dvpnd:devnet-aaaa', nodeTagLocal: true, currentTag: 'node-manager/dvpnd:devnet-bbbb' }))
      .toEqual({ tag: 'node-manager/dvpnd:devnet-aaaa', build: false });
  });
  it('a remote node image absent here → the current source image, built on demand', () => {
    expect(ctlImageChoice({ nodeTag: 'node-manager/dvpnd:devnet-8b4aca54a4', nodeTagLocal: false, currentTag: 'node-manager/dvpnd:devnet-cf4c' }))
      .toEqual({ tag: 'node-manager/dvpnd:devnet-cf4c', build: true });
  });
  it('a node without a recorded tag → the current source image', () => {
    expect(ctlImageChoice({ nodeTag: undefined, nodeTagLocal: false, currentTag: 'node-manager/dvpnd:devnet-cf4c' }).tag)
      .toBe('node-manager/dvpnd:devnet-cf4c');
  });
});

describe('firstRemovalStage', () => {
  it('on-chain node starts at redeem', () => {
    expect(firstRemovalStage({ registeredOnChain: true, runtimeId: 'c1', nodePda: 'P', chainNodeId: '1' })).toBe('redeem');
  });
  it('a running container is stopped first', () => {
    expect(firstRemovalStage({ runtimeId: 'c1', nodePda: 'P', chainNodeId: '1' })).toBe('stop');
  });
  it('an unconfirmed open_node goes through delist (reads the chain) so a bond is never skipped', () => {
    expect(firstRemovalStage({ nodePda: 'P', chainNodeId: '1' })).toBe('delist');
  });
  it('nothing on chain and no container → sweep', () => {
    expect(firstRemovalStage({})).toBe('sweep');
  });
});

/**
 * ddv-c6-remote came back on a new IP; the node record kept the old one and every remote step
 * failed with a bare "connect ETIMEDOUT". DIR: the app must say clearly what is wrong.
 */
describe('sshConnectError', () => {
  it.each([
    'connect ETIMEDOUT 198.51.100.30:22',
    'connect EHOSTUNREACH 10.0.0.9:22',
    'connect ECONNREFUSED 1.2.3.4:22',
    'getaddrinfo ENOTFOUND old.example',
    'Timed out while waiting for handshake',
  ])('an address that does not answer names the IP-change cause: %s', (msg) => {
    const e = sshConnectError('198.51.100.30', 22, new Error(msg));
    expect(e.message).toContain('198.51.100.30:22 does not answer over SSH');
    expect(e.message).toContain('IP address changed');
    expect(e.message).toContain(msg);
  });
  it('a refused login is said in plain words and is still a wrong login (round 3, R2)', () => {
    const e = sshConnectError('h', 22, new Error('All configured authentication methods failed'));
    expect(e.message).toBe('h:22 did not accept this login. Check the username and the password or key, and try again.');
    expect(classifySshFailure(e.message)).toBe('wrong-login');
  });
  it('a changed server key says what it can mean, and is still recognised as one', () => {
    for (const newServer of [true, false]) {
      const e = sshConnectError('203.0.113.7', 2222, new Error('Host denied (verification failed)'), newServer);
      expect(e.message).toMatch(/^203\.0\.113\.7:2222 shows a different host key than before/);
      expect(classifySshFailure(e.message)).toBe('host-key-changed');
      expect(serverKeyChanged(e.message)).toBe(true);
    }
    expect(serverKeyChanged('All configured authentication methods failed')).toBe(false);
  });
});

/** Q0341: one stalled SSH handshake (1 of 6 protocol switches) failed the user's action. */
describe('sshConnectRetryable', () => {
  it('a stalled or reset handshake is retried', () => {
    expect(sshConnectRetryable('Timed out while waiting for handshake')).toBe(true);
    expect(sshConnectRetryable('read ECONNRESET')).toBe(true);
    expect(SSH_CONNECT_ATTEMPTS).toBeGreaterThan(1);
  });
  it.each([
    'connect ETIMEDOUT 198.51.100.30:22',
    'connect ECONNREFUSED 1.2.3.4:22',
    'getaddrinfo ENOTFOUND old.example',
    'All configured authentication methods failed',
    'Handshake failed: no matching host key format',
  ])('a dead address or a credentials/host-key failure is NOT retried: %s', (msg) => {
    expect(sshConnectRetryable(msg)).toBe(false);
  });
});
