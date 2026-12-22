import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// ─── Every RPC call and every repeating timer of the main process has one way in (data efficiency pass 3) ───
// The call budgets per job are tested in scheduler.test.ts (callsPerDay) and setInterval in renderer-timers.test.ts.
// This guards the ways around them: a connection or a fetch to the RPC server outside rpc-gateway.ts, which the
// gateway would neither pace nor count, and a setTimeout that schedules its own function again, a timer the scheduler
// does not know about.

const sources = (fs.readdirSync('src/main', { recursive: true }) as string[])
  .filter((f) => /\.ts$/.test(f) && !/\.test\./.test(f))
  .map((f) => path.join('src/main', f).replace(/\\/g, '/'));
const read = (f: string): string => fs.readFileSync(f, 'utf8');

/** `file:line` of each match of `re` in the code (comments left out). */
function where(re: RegExp, files = sources): string[] {
  const out: string[] = [];
  for (const f of files) {
    read(f).split('\n').forEach((line, i) => {
      if (/^\s*(\/\/|\*)/.test(line)) return;
      if (re.test(line)) out.push(`${f}:${i + 1}`);
    });
  }
  return out;
}

/**
 * setTimeout calls whose callback calls the function the setTimeout is in: a hand-made interval. The enclosing
 * function is the nearest declaration above (function NAME, or a method NAME(...) {).
 */
export function selfRearming(file: string, code: string): string[] {
  const lines = code.split('\n');
  const out: string[] = [];
  const header = /^\s*(?:export\s+)?(?:async\s+)?function\s+(\w+)|^\s*(?:(?:private|public|protected|static|async)\s+)*(\w+)\s*\([^)]*\)\s*(?::[^={]+)?\{\s*$|^\s*(?:export\s+)?const\s+(\w+)\s*=\s*(?:async\s*)?\(/;
  lines.forEach((line, i) => {
    const at = line.indexOf('setTimeout(');
    if (at < 0 || /^\s*(\/\/|\*)/.test(line)) return;
    let name: string | undefined;
    // The nearest declaration above whose braces are still open at the setTimeout (a closed sibling is not it).
    for (let j = i; j >= 0 && !name; j--) {
      const m = lines[j].match(header);
      if (!m) continue;
      const between = [...lines.slice(j, i), line.slice(0, at)].join('\n');
      let depth = 0;
      let opened = false;
      let closed = false;
      for (const ch of between) {
        if (ch === '{') { depth += 1; opened = true; } else if (ch === '}') { depth -= 1; if (opened && depth <= 0) closed = true; }
      }
      if (opened && !closed) name = m[1] ?? m[2] ?? m[3];
    }
    if (!name || ['if', 'for', 'while', 'switch', 'catch'].includes(name)) return;
    // The callback: from setTimeout( to its closing parenthesis.
    const rest = [line.slice(at + 'setTimeout('.length), ...lines.slice(i + 1, i + 15)].join('\n');
    let depth = 1;
    let end = 0;
    for (; end < rest.length && depth > 0; end++) {
      if (rest[end] === '(') depth += 1;
      else if (rest[end] === ')') depth -= 1;
    }
    const callback = rest.slice(0, end);
    if (new RegExp(`(^|[^\\w.])(this\\.)?${name}\\s*\\(|setTimeout\\(\\s*(this\\.)?${name}\\b`).test(`setTimeout(${callback}`)) out.push(`${file}:${i + 1} ${name}`);
  });
  return out;
}

/** Repeats by design, each with its reason. */
const REARMS: Record<string, string> = {
  'src/main/services/rpc-gateway.ts pump': 'the request queue: runs only while requests wait, stops when the lanes are empty',
  'src/main/services/metrics.ts purgeNode': "a removed node's samples, a day a pass: stops when none are left or the database closed",
};

describe('efficiency guards', () => {
  it('only rpc-gateway.ts makes a Solana Connection', () => {
    expect(where(/new Connection\(/).filter((l) => !l.startsWith('src/main/services/rpc-gateway.ts:'))).toEqual([]);
    expect(where(/new Connection\(/).length).toBe(1);
  });

  it('no code fetches the RPC server itself', () => {
    const outside = where(/\bfetch\([^)]*\b(rpc|rpcUrl|rpcUrls|endpoint)\b/i).filter((l) => !l.startsWith('src/main/services/rpc-gateway.ts:'));
    expect(outside).toEqual([]);
    // Every other fetch of the main process goes to a known host, each for its own reason (docs/DATA-INVENTORY.md).
    const files = [...new Set(where(/\bfetch\(/).map((l) => l.split(':')[0]))].sort();
    expect(files).toEqual([
      'src/main/services/docker.ts', // the node image download, once per version
      'src/main/services/geoip.ts', // country of this computer and of each server, cached
      'src/main/services/github-verify.ts', // release check of the image source, on request
      'src/main/services/outside-check.ts', // the reachability check of a node port, on request
      'src/main/services/provider-api.ts', // a subscription provider's plans, on its page
      'src/main/services/rpc-gateway.ts',
    ]);
  });

  it('the guard against hand-made intervals trips on one', () => {
    const fake = `function poll(): void {\n  void read();\n  setTimeout(() => {\n    poll();\n  }, 5000);\n}\nclass Q {\n  private pump(): void {\n    this.timer = setTimeout(() => this.pump(), 10);\n  }\n}\nfunction once(): void {\n  setTimeout(() => done(), 10);\n}\nconst loop = () => {\n  setTimeout(loop, 1000);\n};\nfunction wait(): void {\n  const finish = () => {\n    clear();\n  };\n  setTimeout(() => finish(), 10);\n}\n`;
    expect(selfRearming('fake.ts', fake)).toEqual(['fake.ts:3 poll', 'fake.ts:9 pump', 'fake.ts:16 loop']);
  });

  it('no setTimeout in the main process schedules its own function again, but the named ones', () => {
    const found = sources.flatMap((f) => selfRearming(f, read(f)));
    expect(found.filter((f) => !REARMS[f.replace(/:\d+ /, ' ')])).toEqual([]);
    for (const k of Object.keys(REARMS)) expect(found.map((f) => f.replace(/:\d+ /, ' '))).toContain(k);
  });
});
