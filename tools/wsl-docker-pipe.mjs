#!/usr/bin/env node
// Docker Desktop stand-in for hosted Windows runners (TEST-LIST C3 / A11 on Windows, local node).
//
// Hosted runners have no Docker Desktop: their own engine runs Windows containers only, and the app rightly skips it.
// They do boot WSL2, so a Linux dockerd runs in an Ubuntu distro (.github/live/docker-desktop-wsl.sh) and listens on
// tcp 127.0.0.1:2375 (WSL forwards localhost). This proxy puts it behind the named pipe Docker Desktop itself opens,
// \\.\pipe\dockerDesktopLinuxEngine, so the app finds it the way it finds a real Docker Desktop, with no setting.
//
// Docker Desktop also translates Windows paths in bind mounts; a plain Linux dockerd does not. So on container create
// a bind source "D:\a\b" becomes "/mnt/d/a/b" (the same files, through WSL's drive mount). Nothing else is changed.
//
// Quitting this process removes the pipe: to the app that is "Docker Desktop quit". Stopping dockerd in WSL with the
// pipe up is "Docker Desktop's engine stopped": the proxy answers 502 so the app sees a dead engine, not a hang.
//
// Known limit: a client that half-closes stdin on an attach (`docker run -i` with piped input) gets its output but
// does not exit. The app never attaches stdin (no OpenStdin / hijack with stdin in src/main).
//
// Usage: node tools/wsl-docker-pipe.mjs [--pipe NAME] [--target HOST:PORT]   (SNM_PIPE_DEBUG=1 logs every call)
import http from 'node:http';
import net from 'node:net';

const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const PIPE = `\\\\.\\pipe\\${arg('--pipe', 'dockerDesktopLinuxEngine')}`;
const [HOST, PORT] = arg('--target', '127.0.0.1:2375').split(':');

/** "D:\a\b" or "D:/a/b" -> "/mnt/d/a/b"; anything else unchanged. */
export const wslPath = (p) => {
  const m = /^([A-Za-z]):[\\/](.*)$/.exec(p);
  return m ? `/mnt/${m[1].toLowerCase()}/${m[2].replace(/\\/g, '/')}` : p;
};
/** A bind "SRC:DST[:opts]" whose SRC is a Windows path: only SRC changes. */
export const wslBind = (b) => {
  const m = /^([A-Za-z]:[\\/][^:]*)(:.*)$/.exec(b);
  return m ? wslPath(m[1]) + m[2] : b;
};

function rewriteCreate(body) {
  const j = JSON.parse(body);
  const hc = j.HostConfig ?? {};
  if (Array.isArray(hc.Binds)) hc.Binds = hc.Binds.map(wslBind);
  if (Array.isArray(hc.Mounts)) for (const m of hc.Mounts) if (m.Type === 'bind' && m.Source) m.Source = wslPath(m.Source);
  return JSON.stringify(j);
}

const DEBUG = !!process.env.SNM_PIPE_DEBUG;
const server = http.createServer((req, res) => {
  if (DEBUG) { console.log(`> ${req.method} ${req.url}`); res.on('finish', () => console.log(`< ${res.statusCode} ${req.method} ${req.url}`)); }
  const create = req.method === 'POST' && /^(\/v[\d.]+)?\/containers\/create(\?|$)/.test(req.url);
  const forward = (body) => {
    const headers = { ...req.headers };
    if (body !== undefined) { headers['content-length'] = Buffer.byteLength(body); delete headers['transfer-encoding']; }
    const up = http.request({ host: HOST, port: Number(PORT), method: req.method, path: req.url, headers }, (r) => {
      res.writeHead(r.statusCode, r.headers);
      // Long polls (wait?condition=next-exit, events, logs -f) send their head at once and the client waits for it
      // before its next call (start): Node would hold the head until the first body byte.
      res.flushHeaders();
      r.pipe(res);
    });
    up.on('error', (err) => {
      if (!res.headersSent) { res.writeHead(502, { 'content-type': 'application/json' }); res.end(JSON.stringify({ message: `engine not answering: ${err.code ?? err.message}` })); }
      else res.destroy(err);
    });
    res.on('close', () => up.destroy());
    if (body !== undefined) up.end(body); else req.pipe(up);
  };
  if (!create) return forward();
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf8');
    let body = raw;
    try { body = rewriteCreate(raw); } catch (err) { console.error(`create body not JSON, sent as is: ${err.message}`); }
    if (body !== raw) console.log(`create: binds -> ${JSON.stringify(JSON.parse(body).HostConfig?.Binds ?? [])}`);
    forward(body);
  });
});

// attach / exec start with "Upgrade: tcp": a raw two-way stream once the head is through.
server.on('upgrade', (req, sock, head) => {
  if (DEBUG) console.log(`> UPGRADE ${req.method} ${req.url}`);
  const up = net.connect(Number(PORT), HOST, () => {
    const lines = [`${req.method} ${req.url} HTTP/1.1`];
    for (let i = 0; i < req.rawHeaders.length; i += 2) lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
    up.write(`${lines.join('\r\n')}\r\n\r\n`);
    if (head?.length) up.write(head);
    up.pipe(sock); sock.pipe(up);
  });
  const end = () => { up.destroy(); sock.destroy(); };
  up.on('error', end); sock.on('error', end); up.on('close', end); sock.on('close', end);
});

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop())) {
  server.on('error', (err) => { console.error(`pipe ${PIPE}: ${err.message}`); process.exit(1); });
  server.listen(PIPE, () => console.log(`Docker Desktop stand-in: ${PIPE} -> tcp ${HOST}:${PORT} (pid ${process.pid})`));
  for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => server.close(() => process.exit(0)));
}
