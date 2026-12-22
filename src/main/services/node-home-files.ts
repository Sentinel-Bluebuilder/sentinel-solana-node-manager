import fs from 'node:fs/promises';
import path from 'node:path';
import { log } from './logger';
import { shellQuote } from './ssh';

// ─── Files in a node's folder on a server, handled as root ───
// The node container writes to that folder too, as root. A hacked node could put a link there and have the app follow
// it on the server: `cp -p config.toml` of a link to /etc/shadow put the password file where the container reads it
// (OpenHack scan 2026-12-19). A look beforehand is not enough, the container can swap a folder for a link right after it.
// So each step goes into the folder first (from then on it works on that very folder, whatever its name points to),
// makes sure that it is the real one, and uses plain names inside it.

/** Exit code of a script that met a link, or a thing that is not a file, where a node file belongs. */
export const LINK_FOUND = 88;
/** Exit code when an upload did not arrive whole. */
export const UPLOAD_CUT = 86;

/** Shell line that names the server's kernel; its answer goes to notLinuxError. */
export const KERNEL_PROBE = 'echo "KERNEL $(uname -s 2>/dev/null)"';

/**
 * These scripts need Linux (sha256sum, /proc). On another system the upload check failed and the app blamed a full
 * disk (Mac lane 11, macOS host over SSH, run 50786722926). Null when the server is Linux or did not answer the probe.
 */
export function notLinuxError(server: string, probeOutput: string): Error | null {
  const kernel = /^KERNEL (\S+)/m.exec(probeOutput)?.[1];
  if (!kernel || kernel === 'Linux') return null;
  return new Error(`${server} runs ${kernel}, not Linux. Nodes run on a Linux server: pick a Linux server and deploy again. Nothing was changed there and nothing was paid.`);
}

export const linkFoundError =(server: string): Error =>
  new Error(`The node's folder on ${server} holds a link where a file belongs, so nothing was read or written there. The node may have been tampered with: remove it and deploy a new one.`);

/**
 * `into <home> <path> [make]`: enter the folder of a file, one step at a time. Leaves its name in $f.
 * The home itself is safe: the container has it as its own root and cannot replace it.
 */
const INTO = `
linked() { echo "a link is in the way: $1" >&2; exit ${LINK_FOUND}; }
into() {
  cd -P -- "$1" || exit 1
  at=$(pwd -P); f=$2
  while [ "\${f#*/}" != "$f" ]; do
    d=\${f%%/*}; f=\${f#*/}
    [ -n "$d" ] && [ "$d" != . ] || continue
    [ ! -L "./$d" ] || linked "$d"
    [ -d "./$d" ] || { [ -n "\${3:-}" ] && ( umask 022; mkdir "./$d" ); } || { echo "No such folder: $d" >&2; exit 1; }
    cd -P "./$d" || exit 1
    at="$at/$d"
    [ "$(pwd -P)" = "$at" ] || linked "$d"
  done
}
`;

/**
 * The scripts travel on stdin, and a shell runs what it has read so far: cut in the middle, one would put the first
 * of several files in place and not the rest. Inside braces nothing runs until the closing one has arrived.
 */
const allOrNothing = (script: string): string => `{\n${script}\n}\n`;

/** Prints one file. What is printed is the file that was opened, checked by its real place after opening. */
export function readScript(home: string, rel: string): string {
  return allOrNothing(`${INTO}
into ${shellQuote([home, rel])}
[ ! -L "./$f" ] || linked "$f"
[ -e "./$f" ] || { echo "$f: No such file or directory" >&2; exit 1; }
[ -f "./$f" ] || linked "$f"
exec 3<"./$f" || exit 1
[ "$(readlink /proc/$$/fd/3)" = "$at/$f" ] || linked "$f"
cat <&3
`);
}

export function removeScript(home: string, rel: string): string {
  // Folder already gone: nothing to remove.
  return allOrNothing(`${INTO}
[ -d ${shellQuote([home])} ] || exit 0
[ -d ${shellQuote([`${home}/${rel.split('/').slice(0, -1).join('/')}`])} ] || exit 0
into ${shellQuote([home, rel])}
rm -f "./$f"
`);
}

export interface StagedFile {
  /** Where the upload landed, a file of this login. */
  tmp: string;
  sha: string;
  rel: string;
}

/**
 * Puts uploads in place: all are checked whole and written beside the old files first, then renamed, so a cut
 * connection leaves all old or all new ones. The file that is replaced is kept once as `.snm-old`.
 */
export function writeScript(home: string, files: readonly StagedFile[], mode: number): string {
  const each = (step: (file: StagedFile) => string): string => files.map((file) => `( into ${shellQuote([home, file.rel])} make\n${step(file)}\n) || exit $?`).join('\n');
  // noclobber (set -C) makes the shell create the file itself and refuse one, or a link, that is there already.
  return allOrNothing(`${INTO}
[ -d ${shellQuote([home])} ] || mkdir -p ${shellQuote([home])} || exit 1
${files.map((file) => `printf '%s  %s\\n' ${file.sha} ${shellQuote([file.tmp])} | sha256sum -c >/dev/null 2>&1 || exit ${UPLOAD_CUT}`).join('\n')}
umask ${(0o777 & ~mode).toString(8).padStart(3, '0')}
${each((file) => `rm -f "./$f.snm-new" || exit 1\nset -C\ncat ${shellQuote([file.tmp])} > "./$f.snm-new" || { rm -f "./$f.snm-new"; exit 1; }`)}
${each(() => `[ ! -L "./$f" ] || linked "$f"\n[ ! -s "./$f" ] || { rm -f "./$f.snm-old" && ln "./$f" "./$f.snm-old"; } || exit 1`)}
${each(() => `[ ! -d "./$f" ] || linked "$f"\nmv -f "./$f.snm-new" "./$f" || exit 1`)}
`);
}

// ─── The same folder on this computer ───

/**
 * Refuses a file of a local node folder when it, or a folder on the way to it, is a link. A look beforehand, so a
 * container that swaps at the right moment, or closes its folders to this user, can still get past it
 * (docs/KEY-SECURITY.md). Root is only used there on Linux with passwordless sudo; everywhere else the app reads
 * and writes as the user.
 */
export async function refuseLocalLinks(home: string, rel: string): Promise<void> {
  let at = home;
  for (const part of rel.split('/')) {
    at = path.join(at, part);
    try {
      if ((await fs.lstat(at)).isSymbolicLink()) throw linkFoundError('this computer');
    } catch (err) {
      const { code } = err as NodeJS.ErrnoException;
      if (code === 'ENOENT') return;
      if (code !== 'EACCES' && code !== 'EPERM') throw err;
      log.debug('node folder closed to this user: not checked for links', { at, code });
      return;
    }
  }
}
