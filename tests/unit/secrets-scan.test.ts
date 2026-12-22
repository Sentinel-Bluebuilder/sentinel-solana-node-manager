// Phase 6 secrets scan (FINAL-TEST-PLAN): tools/secrets-scan.mjs must find every kind of secret the campaign could
// leave in an artifact (key file, base58 / hex secret key, recovery phrase, RPC key, a test password), inside zips
// too, and must stay quiet on what looks alike but is not secret (a transaction signature, an address, prose).
import { Keypair } from '@solana/web3.js';
import { generateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english';
import AdmZip from 'adm-zip';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// @ts-expect-error plain .mjs tool without types
const { scanText, scanDir, base58 } = await import('../../tools/secrets-scan.mjs');

const kp = Keypair.generate();
const keyArray = JSON.stringify(Array.from(kp.secretKey));
const keyB58 = base58(kp.secretKey);
const keyHex = Buffer.from(kp.secretKey).toString('hex');
const phrase = generateMnemonic(wordlist, 256);
const opts = { rpcKeys: ['abcdef0123456789abcdef01'], passwords: ['journey eight horse battery'] };
const kinds = (text: string) => scanText(text, opts).map((h: { kind: string }) => h.kind);

describe('secrets scan', () => {
  it('finds a key file, a base58 key and a hex key', () => {
    expect(kinds(`saved ${keyArray}`)).toContain('key-file');
    expect(kinds(`key: ${keyB58}`)).toContain('secret-key-base58');
    expect(kinds(`key=${keyHex}`)).toContain('secret-key-hex');
  });

  it('finds a recovery phrase, also with numbers between the words (a screenshot of the reveal grid)', () => {
    expect(kinds(`words: ${phrase}`)).toContain('phrase');
    const grid = phrase.split(' ').map((w, i) => `${i + 1} ${w}`).join('\n');
    expect(kinds(grid)).toContain('phrase');
  });

  it('finds an SSH / PEM private key, also its header read by OCR from a key field', () => {
    expect(kinds('-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\n-----END OPENSSH PRIVATE KEY-----')).toContain('private-key');
    expect(kinds('-----BEGIN RSA PRIVATE KEY-----')).toContain('private-key');
    expect(scanText('Set ---+-BEGIN OPENSSH PRIVATE KEY- 427. a', { ocr: true }).map((h: { kind: string }) => h.kind)).toEqual(['private-key']);
    expect(kinds('-----BEGIN PUBLIC KEY----- and the label "SSH private key"')).toEqual([]);
  });

  it('finds the RPC key and a test password', () => {
    expect(kinds('GET https://devnet.helius-rpc.com/?api-key=abcdef0123456789abcdef01')).toContain('rpc-key');
    expect(kinds('typed journey eight horse battery')).toContain('password');
  });

  it('is quiet on signatures, addresses, a 64-byte array that is no key, and prose', () => {
    const sig = base58(new Uint8Array(64).map((_, i) => (i * 91 + 7) % 256));
    const notKey = JSON.stringify(Array.from({ length: 64 }, (_, i) => (i * 37) % 256));
    const prose = 'The node is ready. Open My Nodes to see its status, then add funds to the wallet before the next deploy.';
    expect(kinds(`tx ${sig} from ${kp.publicKey.toBase58()}\n${notKey}\n${prose}`)).toEqual([]);
  });

  it('OCR text: finds a phrase split by other screen text, quiet on the app menu (its labels are BIP-39 words)', () => {
    // Fixed words, not the random phrase: ~4% of random phrases hold 5+ words the app's own text uses (wallet,
    // network, ...), and the OCR rule rightly ignores those, so a random phrase made this test flaky (CI 50892748766).
    const w = 'zebra walnut oyster lobster kangaroo giraffe dolphin panda hamster squirrel turtle pumpkin mango olive cactus tornado'.split(' ');
    expect(w.every((x) => wordlist.includes(x))).toBe(true);
    const shot = `Enter your recovery phrase Back ${w.slice(0, 8).join(' ')} Sites es opeiet Earnings ${w.slice(8, 16).join(' ')} Wallet`;
    expect(scanText(shot, { ocr: true }).map((h: { kind: string }) => h.kind)).toEqual(['phrase']);
    const menu = 'Overview My Nodes Activity Deploy locally Deploy via SSH Manage Docker Network Usage Earnings Wallet System '
      + 'On-Chain Specs GitHub Verify Settings Help Log out Simulation Recovery phrase Pricing Payment Hosting Country Total Traffic '
      + 'recorded over time Users Idle Idle Done Add host Password Passphrase optional Each host needs its own key or password';
    expect(scanText(menu, { ocr: true })).toEqual([]);
  });

  it('a JSON report with long UI text is not read with the loose OCR rule when --ocr is on', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'secrets-scan-'));
    const ui = 'Usage Earnings Wallet System Network Settings Help Simulation Pricing Payment Country Total Traffic over time '.repeat(3);
    fs.writeFileSync(path.join(dir, 'report.json'), JSON.stringify({ text: ui }));
    expect(scanDir(dir, { ocr: true }).hits).toEqual([]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('reads files and zips in a folder, and never prints the secret itself', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'secrets-scan-'));
    fs.writeFileSync(path.join(dir, 'clean.log'), 'all good\n');
    const zip = new AdmZip();
    zip.addFile('diag/app.log', Buffer.from(`restore ${phrase}\n`));
    zip.writeZip(path.join(dir, 'diagnostics.zip'));
    const r = scanDir(dir, opts);
    expect(r.files).toBe(2);
    expect(r.hits.map((h: { file: string; kind: string }) => `${h.file} ${h.kind}`)).toEqual(['diagnostics.zip!diag/app.log phrase']);
    expect(JSON.stringify(r)).not.toContain(phrase.split(' ').slice(0, 3).join(' '));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('skips only the paths --exclude names (a node runtime key file the daemon needs), still finds the rest', () => {
    // A lane's app profile: nodes/<id>/keys/*.json and nodes/<id>/ctl/keys/owner.json are key files by design (0600,
    // the daemon signs with them); the store, settings and logs beside them must still hold no secret.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'secrets-scan-'));
    fs.mkdirSync(path.join(dir, 'nodes', 'n1', 'keys'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'nodes', 'n1', 'ctl', 'keys'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'logs'));
    fs.writeFileSync(path.join(dir, 'nodes', 'n1', 'keys', 'node.json'), keyArray);
    fs.writeFileSync(path.join(dir, 'nodes', 'n1', 'ctl', 'keys', 'owner.json'), keyArray);
    fs.writeFileSync(path.join(dir, 'logs', 'main.log'), `imported ${keyArray}\n`);
    const exclude = [/^nodes\/[^/]+\/(ctl\/)?keys\//];
    const r = scanDir(dir, { ...opts, exclude });
    expect(r.hits.map((h: { file: string; kind: string }) => `${h.file} ${h.kind}`)).toEqual(['logs/main.log key-file']);
    expect([...r.excluded].sort()).toEqual(['nodes/n1/ctl/keys/owner.json', 'nodes/n1/keys/node.json']);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('--rpc-key-ok lets only the named files hold the RPC key (the user\'s own settings.json), every other check still runs there', () => {
    // settings.json keeps the RPC URL the user typed (the app needs it to work; KEY-SECURITY: keys stay out of logs,
    // exports and the window). The key anywhere else is a leak; a phrase or key in settings.json still is one too.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'secrets-scan-'));
    const k = opts.rpcKeys[0];
    fs.writeFileSync(path.join(dir, 'settings.json'), `{"rpcUrls":["https://devnet.helius-rpc.com/?api-key=${k}"]}`);
    fs.writeFileSync(path.join(dir, 'settings.json.bak'), `{"rpcUrls":["https://devnet.helius-rpc.com/?api-key=${k}"],"x":"${phrase}"}`);
    fs.writeFileSync(path.join(dir, 'app.log'), `rpc https://devnet.helius-rpc.com/?api-key=${k}\n`);
    const r = scanDir(dir, { ...opts, rpcKeyOk: [/^settings\.json(\.bak)?$/] });
    expect(r.hits.map((h: { file: string; kind: string }) => `${h.file} ${h.kind}`).sort()).toEqual(['app.log rpc-key', 'settings.json.bak phrase']);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
