// ─── Counting hook for the real app (live measurement lane) ───
// Loaded with `electron -r tools/rpc-load/app-count.cjs .`; it changes nothing in the app's source, so any version
// (rc1 included) is measured by the same code. Counts, from inside the app's main process:
//   - database: statements run (prepared run/get/all/iterate + exec) and transactions committed (better-sqlite3)
//   - store.json writes (rename of the file in userData)
//   - IPC calls from the screens, per channel
//   - outside HTTP from the main process, per host (no paths, no queries: keys never reach the file)
// Written as JSON to SNM_COUNT_FILE every 5 s and at exit. Off unless SNM_COUNT_FILE is set.
'use strict';
const fs = require('fs');
const path = require('path');

const OUT = process.env.SNM_COUNT_FILE;
if (OUT) {
  const counted = {
    since: Date.now(), sqlStatements: 0, sqlCommits: 0, storeWrites: 0, ipcCalls: 0, ipcByChannel: {}, httpOut: 0, httpHosts: {},
    // Who: "<what> <- <first app function on the stack>" (out/main, the app's own bundle; libraries skipped).
    rpcByCaller: {}, dockerByCaller: {}, sqlCommitsByCaller: {}, storeWritesByCaller: {}, timersByCaller: {}, ipcBytes: {}, broadcasts: {}, broadcastBytes: {},
  };
  // Deep enough to get past web3, dockerode and promise frames to the app's own function.
  Error.stackTraceLimit = Math.max(Error.stackTraceLimit || 10, 40);
  const MAX_LABELS = 400;
  const bump = (map, label, n = 1) => {
    if (!(label in map) && Object.keys(map).length >= MAX_LABELS) label = '(more labels)';
    map[label] = (map[label] ?? 0) + n;
  };
  const PLUMBING = /^(RpcGateway\.|Connection\.|withRetry$|withRpcTimeout$|withDockerTimeout$|withDeadline$|rpc$|connection$|send$|request$|sendRequest$|_rpcRequest$|fetch$)/;
  /** The first `depth` frames of the app's own code, innermost first: `function` (or `file:line` without a name). */
  const appFrame = (stack, depth = 1) => {
    const out = [];
    for (const line of String(stack).split('\n').slice(1)) {
      if (!/[\\/]out[\\/]main[\\/]/.test(line) || /node_modules|app-count\.cjs/.test(line)) continue;
      const named = /at (?:async )?([\w$.<>]+) \(/.exec(line);
      const loc = /([\w.-]+\.c?js):(\d+)/.exec(line);
      const label = named && !/^(Object|Module|Promise)\./.test(named[1]) ? named[1] : loc ? `${loc[1]}:${loc[2]}` : 'out/main';
      // Plumbing every call goes through (gateway, deadlines, retries): it says nothing about who asked.
      if (PLUMBING.test(label)) continue;
      if (out[out.length - 1] !== label) out.push(label);
      if (out.length >= depth) break;
    }
    return out.length ? out.join(' < ') : '(not app code)';
  };
  const here = (depth = 1) => appFrame(new Error().stack, depth);

  // ─── Database ───
  try {
    const Database = require(require.resolve('better-sqlite3', { paths: [process.cwd()] }));
    const proto = Database.prototype;
    const prepare = proto.prepare;
    proto.prepare = function (...a) {
      const st = prepare.apply(this, a);
      for (const m of ['run', 'get', 'all', 'iterate']) {
        const f = st[m];
        if (typeof f === 'function') st[m] = (...b) => {
          counted.sqlStatements += 1;
          // A write outside a transaction is its own commit (and its own disk sync).
          if (m === 'run' && !st.reader && !st.database?.inTransaction) {
            counted.sqlCommits += 1;
            bump(counted.sqlCommitsByCaller, `autocommit <- ${here()}`);
          }
          return f.apply(st, b);
        };
      }
      return st;
    };
    const exec = proto.exec;
    proto.exec = function (...a) {
      counted.sqlStatements += 1;
      if (/\bCOMMIT\b/i.test(String(a[0]))) counted.sqlCommits += 1;
      return exec.apply(this, a);
    };
    const transaction = proto.transaction;
    proto.transaction = function (...a) {
      const tx = transaction.apply(this, a);
      const once = (fn) => (...b) => {
        // A transaction inside another one commits nothing by itself.
        const outer = !this.inTransaction;
        const r = fn(...b);
        if (outer) {
          counted.sqlCommits += 1;
          bump(counted.sqlCommitsByCaller, `transaction <- ${here()}`);
        }
        return r;
      };
      const wrapped = Object.assign(once(tx), tx);
      for (const k of ['deferred', 'immediate', 'exclusive']) if (typeof tx[k] === 'function') wrapped[k] = once(tx[k]);
      return wrapped;
    };
  } catch (err) {
    console.error('[app-count] database not counted:', err.message);
  }

  // ─── RPC by caller: where web3 builds the request, still synchronous from the app's own function ───
  try {
    const web3 = require(require.resolve('@solana/web3.js', { paths: [process.cwd()] }));
    const proto = web3.Connection.prototype;
    // The constructor assigns both as instance fields (web3 lib: this._rpcRequest = createRpcRequest(...)): an
    // accessor on the prototype catches each assignment and keeps a wrapped copy on the instance.
    const label = {
      _rpcRequest: (fn) => function (method, args) {
        bump(counted.rpcByCaller, `${method} <- ${here(3)}`);
        return fn.call(this, method, args);
      },
      _rpcBatchRequest: (fn) => function (requests) {
        const who = here(3);
        for (const r of requests ?? []) bump(counted.rpcByCaller, `${r?.methodName ?? '?'} <- ${who}`);
        return fn.call(this, requests);
      },
    };
    for (const [field, wrap] of Object.entries(label)) {
      Object.defineProperty(proto, field, {
        configurable: true,
        set(v) {
          let held = typeof v === 'function' ? wrap(v) : v;
          Object.defineProperty(this, field, {
            configurable: true, enumerable: true,
            get: () => held,
            set: (next) => { held = typeof next === 'function' ? wrap(next) : next; },
          });
        },
        get() {
          return undefined;
        },
      });
    }
  } catch (err) {
    console.error('[app-count] RPC callers not counted:', err.message);
  }

  // ─── Settings-store writes (store.ts: temp file, then rename onto store.json), by who asked ───
  const rename = fs.promises.rename;
  fs.promises.rename = function (from, to, ...rest) {
    if (/store\.json$/.test(String(to))) bump(counted.storeWritesByCaller, here(4));
    return rename.call(this, from, to, ...rest);
  };

  // ─── Outside HTTP (host only) ───
  const hostOf = (input) => {
    try {
      return new URL(typeof input === 'string' ? input : input.url ?? String(input)).host;
    } catch (err) {
      return 'unparsed:' + err.name;
    }
  };
  const fetch0 = globalThis.fetch;
  if (typeof fetch0 === 'function') {
    globalThis.fetch = (input, init) => {
      const host = hostOf(input);
      counted.httpOut += 1;
      counted.httpHosts[host] = (counted.httpHosts[host] ?? 0) + 1;
      return fetch0(input, init);
    };
  }
  for (const mod of ['http', 'https']) {
    const m = require(mod);
    const request = m.request;
    m.request = function (...a) {
      const first = a[0];
      // Docker (dockerode) talks HTTP over a socket file: counted apart, by the socket's name only.
      const host = typeof first === 'string' || first instanceof URL ? hostOf(first)
        : first?.socketPath ? `socket:${String(first.socketPath).split(/[\\/]/).pop()}`
        : `${first?.hostname ?? first?.host ?? '?'}${first?.port ? ':' + first.port : ''}`;
      counted.httpOut += 1;
      counted.httpHosts[host] = (counted.httpHosts[host] ?? 0) + 1;
      if (first?.socketPath) {
        // Docker Engine API by path family (ids masked), and who asked.
        const path = String(first.path ?? '').split('?')[0].replace(/[0-9a-f]{12,64}/g, '{id}').replace(/\/v1\.\d+/, '');
        bump(counted.dockerByCaller, `${first.method ?? 'GET'} ${path} <- ${here(3)}`);
      }
      return request.apply(this, a);
    };
    m.get = function (...a) {
      const req = m.request(...a);
      req.end();
      return req;
    };
  }

  // ─── Connections, DNS, TLS and bytes per host (every socket the background process opens) ───
  // A new connection per call costs a TCP + TLS handshake each time: opened vs calls per host shows the reuse.
  counted.connsByHost = {}; counted.tlsByHost = {}; counted.dnsByHost = {}; counted.bytesByHost = {};
  // Bytes of closed sockets, plus the live ones read at each write (kept-alive connections may never close).
  const closedBytes = {};
  const liveSockets = new Map();
  const bytesNow = () => {
    const out = {};
    const add = (key, up, down) => {
      if (!(key in out) && Object.keys(out).length >= MAX_LABELS) key = '(more hosts)';
      const b = (out[key] ??= { up: 0, down: 0, open: 0 });
      b.up += up; b.down += down;
      return b;
    };
    for (const [key, b] of Object.entries(closedBytes)) add(key, b.up, b.down);
    for (const [sock, key] of liveSockets) add(key, sock.bytesWritten ?? 0, sock.bytesRead ?? 0).open += 1;
    return out;
  };
  try {
    const net = require('net');
    const connect = net.Socket.prototype.connect;
    // Counting must never break a connection: any labelling error is logged once and the call goes on unchanged
    // (eff5 50898002810: a throw here on Node's normalized [options, cb] form cut the app off from Docker).
    let labelFailed = false;
    net.Socket.prototype.connect = function (...a) {
      try {
        // net.connect / http agents pass one normalized array [options, cb]; callers may pass (options), (port, host)
        // or (path).
        const first = Array.isArray(a[0]) ? a[0][0] : a[0];
        const o = first && typeof first === 'object' ? first
          : typeof first === 'string' && Number.isNaN(Number(first)) ? { path: first }
          : { port: first, host: typeof a[1] === 'string' ? a[1] : undefined };
        const key = o.path ? `socket:${String(o.path).split(/[\\/]/).pop()}` : `${String(o.servername ?? o.host ?? 'localhost')}:${String(o.port ?? '?')}`;
        bump(counted.connsByHost, key);
        liveSockets.set(this, key);
        this.once('close', () => {
          liveSockets.delete(this);
          const b = (closedBytes[key] ??= { up: 0, down: 0 });
          b.up += this.bytesWritten ?? 0; b.down += this.bytesRead ?? 0;
        });
      } catch (err) {
        if (!labelFailed) console.error('[app-count] connection not labelled:', err.message);
        labelFailed = true;
      }
      return connect.apply(this, a);
    };
    const tls = require('tls');
    const tlsConnect = tls.connect;
    tls.connect = function (...a) {
      const s = tlsConnect.apply(this, a);
      try {
        const o = a.find((x) => x && typeof x === 'object' && !Array.isArray(x)) ?? {};
        s.once('secureConnect', () => bump(counted.tlsByHost, `${String(o.servername ?? o.host ?? '?')}${s.isSessionReused?.() ? ' (resumed)' : ''}`));
      } catch (err) {
        console.error('[app-count] TLS not labelled:', err.message);
      }
      return s;
    };
    const dns = require('dns');
    const lookup = dns.lookup;
    dns.lookup = function (host, ...rest) {
      try { bump(counted.dnsByHost, String(host)); } catch (err) { console.error('[app-count] DNS not labelled:', err.message); }
      return lookup.call(this, host, ...rest);
    };
  } catch (err) {
    console.error('[app-count] connections not counted:', err.message);
  }

  // ─── Programs the app starts (docker CLI, network tools, image builds), by program and caller ───
  counted.procsByCaller = {};
  try {
    const cp = require('child_process');
    for (const fn of ['spawn', 'execFile', 'exec', 'fork', 'spawnSync', 'execFileSync', 'execSync']) {
      const orig = cp[fn];
      if (typeof orig !== 'function') continue;
      const label = (cmd) => {
        try { bump(counted.procsByCaller, `${fn} ${String(cmd).trim().split(/\s+/)[0].split(/[\\/]/).pop()} <- ${here(3)}`); } catch (err) { console.error('[app-count] program not labelled:', err.message); }
      };
      const wrapped = function (cmd, ...rest) {
        label(cmd);
        return orig.call(this, cmd, ...rest);
      };
      // util.promisify(execFile) uses its custom form (stdout + stderr): keep it, counted the same way.
      for (const sym of Object.getOwnPropertySymbols(orig)) {
        const custom = orig[sym];
        wrapped[sym] = typeof custom === 'function' ? function (cmd, ...rest) {
          label(cmd);
          return custom.call(this, cmd, ...rest);
        } : custom;
      }
      cp[fn] = wrapped;
    }
  } catch (err) {
    console.error('[app-count] programs not counted:', err.message);
  }

  // ─── SSH (ssh2): sessions opened and commands run, by caller ───
  counted.sshByCaller = {};
  try {
    const { Client } = require(require.resolve('ssh2', { paths: [process.cwd()] }));
    const sshConnect = Client.prototype.connect;
    Client.prototype.connect = function (cfg, ...rest) {
      try { bump(counted.sshByCaller, `connect ${String(cfg?.host ?? '?')} <- ${here(2)}`); } catch (err) { console.error('[app-count] SSH not labelled:', err.message); }
      return sshConnect.call(this, cfg, ...rest);
    };
    for (const m of ['exec', 'sftp', 'shell', 'forwardOut']) {
      const orig = Client.prototype[m];
      if (typeof orig !== 'function') continue;
      Client.prototype[m] = function (...a) {
        try { bump(counted.sshByCaller, `${m}${m === 'exec' ? ' ' + String(a[0]).trim().split(/\s+/)[0].split(/[\\/]/).pop().slice(0, 30) : ''} <- ${here(2)}`); } catch (err) { console.error('[app-count] SSH not labelled:', err.message); }
        return orig.apply(this, a);
      };
    }
  } catch (err) {
    console.error('[app-count] SSH not counted:', err.message);
  }

  // ─── IPC and store.json (need the app object) ───
  const { app, ipcMain, powerMonitor } = require('electron');
  // The system idle time main paces by (index.ts idleSec): proves the "away" phase was seen as away.
  counted.systemIdleSec = null;
  const idle = () => {
    try {
      counted.systemIdleSec = powerMonitor.getSystemIdleTime();
    } catch (err) {
      counted.systemIdleSec = 'unreadable: ' + err.message;
    }
  };
  const handle = ipcMain.handle.bind(ipcMain);
  const sizeOf = (v) => {
    try {
      return v === undefined ? 0 : Buffer.byteLength(JSON.stringify(v) ?? '');
    } catch (err) {
      return 'unsized:' + err.name;
    }
  };
  ipcMain.handle = (channel, fn) => handle(channel, (...a) => {
    counted.ipcCalls += 1;
    counted.ipcByChannel[channel] = (counted.ipcByChannel[channel] ?? 0) + 1;
    const out = fn(...a);
    // What the screen is sent back, in bytes (the copy a page gets each time it asks).
    Promise.resolve(out).then((v) => {
      const n = sizeOf(v);
      if (typeof n === 'number') bump(counted.ipcBytes, channel, n);
    }, () => undefined);
    return out;
  });
  // Main -> screen pushes (broadcast), count and bytes per channel.
  app.on('web-contents-created', (_e, wc) => {
    const send = wc.send.bind(wc);
    wc.send = (channel, ...a) => {
      bump(counted.broadcasts, channel);
      const n = sizeOf(a.length === 1 ? a[0] : a);
      if (typeof n === 'number') bump(counted.broadcastBytes, channel, n);
      return send(channel, ...a);
    };
  });

  // ─── Timers: each firing, by who set it ───
  for (const name of ['setTimeout', 'setInterval']) {
    const real = globalThis[name];
    globalThis[name] = function (fn, ms, ...rest) {
      if (typeof fn !== 'function') return real.call(this, fn, ms, ...rest);
      const label = `${name === 'setInterval' ? 'every' : 'once'} ${Number(ms) || 0}ms <- ${here()}`;
      return real.call(this, function (...b) {
        bump(counted.timersByCaller, label);
        return fn.apply(this, b);
      }, ms, ...rest);
    };
    // util.promisify(setTimeout) reads this symbol: keep it, or awaited sleeps would break.
    for (const k of Reflect.ownKeys(real)) if (!(k in globalThis[name])) {
      try {
        globalThis[name][k] = real[k];
      } catch (err) {
        console.warn(`[app-count] ${name}.${String(k)} not copied: ${err.message}`);
      }
    }
  }
  app.whenReady().then(() => {
    const home = app.getPath('userData');
    try {
      fs.watch(home, (event, file) => {
        if (file === 'store.json' && event === 'rename') counted.storeWrites += 1;
      });
    } catch (err) {
      console.error('[app-count] store.json not watched:', err.message);
    }
  }, (err) => console.error('[app-count] app never ready:', err.message));

  // ─── Window, memory, database files ───
  // SNM_WINDOW_CMD names a file the driver writes `hide`, `show`, `minimize` or `restore` into: the window does it, as
  // when someone closes it to the tray or minimises it. A window manager is not needed (Xvfb has none).
  const CMD = process.env.SNM_WINDOW_CMD;
  let lastCmd = '';
  const win = () => require('electron').BrowserWindow.getAllWindows()[0];
  const windowCmd = () => {
    if (!CMD || !app.isReady()) return;
    let cmd = '';
    try {
      cmd = fs.readFileSync(CMD, 'utf8').trim();
    } catch (err) {
      if (err.code !== 'ENOENT') console.error('[app-count] window command unreadable:', err.message);
      return;
    }
    if (!cmd || cmd === lastCmd) return;
    lastCmd = cmd;
    const w = win();
    if (!w) return;
    if (cmd === 'hide') w.hide();
    else if (cmd === 'show') w.show();
    else if (cmd === 'minimize') w.minimize();
    else if (cmd === 'restore') w.restore();
    console.log('[app-count] window ' + cmd);
  };
  const machine = () => {
    const w = win();
    counted.window = w ? { visible: w.isVisible(), minimized: w.isMinimized() } : null;
    counted.mainRssMb = Math.round(process.memoryUsage().rss / 1048576);
    const cpu = process.cpuUsage();
    counted.cpuMainMs = Math.round((cpu.user + cpu.system) / 1000);
    // Disk, as the OS counts it: write and read calls on every OS; on Linux also the bytes that reached the device
    // (database checkpoints included), which the WAL size alone does not show (data efficiency pass 3, DB2).
    const ru = process.resourceUsage();
    counted.fsWrites = ru.fsWrite;
    counted.fsReads = ru.fsRead;
    if (process.platform === 'linux') {
      try {
        const io = fs.readFileSync('/proc/self/io', 'utf8');
        counted.diskWriteBytes = Number(/^write_bytes: (\d+)/m.exec(io)?.[1] ?? NaN);
        counted.diskReadBytes = Number(/^read_bytes: (\d+)/m.exec(io)?.[1] ?? NaN);
      } catch (err) {
        counted.diskWriteBytes = null;
        counted.diskUnreadable = err.message;
      }
    }
    try {
      // Seconds of CPU since each process started, summed per kind (Browser, Tab, GPU, Utility).
      const byType = {};
      for (const m of app.getAppMetrics()) byType[m.type] = (byType[m.type] ?? 0) + (m.cpu?.cumulativeCPUUsage ?? 0);
      counted.cpuSecByType = byType;
      counted.idleWakeups = app.getAppMetrics().reduce((a, m) => a + (m.cpu?.idleWakeupsPerSecond ?? 0), 0);
    } catch (err) {
      counted.cpuSecByType = { unreadable: err.message };
    }
    try {
      counted.appMemMb = Math.round(app.getAppMetrics().reduce((a, m) => a + (m.memory?.workingSetSize ?? 0), 0) / 1024);
    } catch (err) {
      counted.appMemMb = 'unreadable: ' + err.message;
    }
    const files = {};
    try {
      const home = app.getPath('userData');
      for (const f of fs.readdirSync(home)) if (/\.(sqlite|db)(-wal|-shm)?$|^store\.json$/.test(f)) files[f] = fs.statSync(path.join(home, f)).size;
      // The ledgers live in userData/metrics/: missed before, so the live WAL size was never seen.
      const metricsDir = path.join(home, 'metrics');
      if (fs.existsSync(metricsDir)) for (const f of fs.readdirSync(metricsDir)) if (/\.sqlite(-wal|-shm)?$/.test(f)) files['metrics/' + f] = fs.statSync(path.join(metricsDir, f)).size;
      const wal = files['metrics/metrics.sqlite-wal'] ?? 0;
      counted.walMaxBytes = Math.max(counted.walMaxBytes ?? 0, wal);
    } catch (err) {
      files.unreadable = err.message;
    }
    counted.files = files;
    // Every file under userData by kind (logs, backups, crash dumps, node folders), so growth per hour shows.
    try {
      const sizes = {};
      const walk = (dir, kind, depth) => {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
          const p = path.join(dir, e.name);
          const k = kind ?? (e.isDirectory() ? e.name : 'top');
          if (e.isDirectory()) { if (depth < 6) walk(p, k, depth + 1); }
          else { try { sizes[k] = (sizes[k] ?? 0) + fs.statSync(p).size; } catch (err) { sizes.unreadable = err.code; } }
        }
      };
      walk(app.getPath('userData'), null, 0);
      counted.userDataBytes = sizes;
    } catch (err) {
      counted.userDataBytes = { unreadable: err.message };
    }
    // Open handles (sockets, timers, files, pipes): growth over a quiet phase = a leak.
    try {
      const hs = process._getActiveHandles?.() ?? [];
      const byKind = {};
      for (const h of hs) byKind[h?.constructor?.name ?? '?'] = (byKind[h?.constructor?.name ?? '?'] ?? 0) + 1;
      counted.handles = byKind;
    } catch (err) {
      counted.handles = { unreadable: err.message };
    }
  };
  // 30 s samples for growth per hour (memory, CPU, handles, disk), at most 12 h of them.
  counted.series = [];
  let lastSample = 0;
  const sample = () => {
    if (Date.now() - lastSample < 30_000) return;
    lastSample = Date.now();
    const handles = counted.handles && typeof counted.handles === 'object' ? Object.values(counted.handles).reduce((a, n) => a + (Number(n) || 0), 0) : null;
    const disk = counted.userDataBytes && typeof counted.userDataBytes === 'object' ? Object.values(counted.userDataBytes).reduce((a, n) => a + (Number(n) || 0), 0) : null;
    counted.series.push({ t: lastSample, rssMb: counted.mainRssMb, appMemMb: counted.appMemMb, cpuMainMs: counted.cpuMainMs, cpu: counted.cpuSecByType, handles, diskBytes: disk,
      walBytes: counted.files?.['metrics/metrics.sqlite-wal'] ?? null, fsWrites: counted.fsWrites ?? null, diskWriteBytes: counted.diskWriteBytes ?? null });
    if (counted.series.length > 1440) counted.series.shift();
  };
  if (CMD) setInterval(windowCmd, 2000).unref();

  // ─── Output ───
  const write = () => {
    if (app.isReady()) {
      idle();
      machine();
      counted.bytesByHost = bytesNow();
      sample();
    }
    const body = JSON.stringify({ ...counted, at: Date.now() });
    try {
      fs.mkdirSync(path.dirname(OUT), { recursive: true });
      fs.writeFileSync(OUT + '.tmp', body);
      fs.renameSync(OUT + '.tmp', OUT);
    } catch (err) {
      console.error('[app-count] not written:', err.message);
    }
  };
  setInterval(write, 5000).unref();
  process.on('exit', write);
  console.log('[app-count] counting into ' + OUT);
}
