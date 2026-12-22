// ─── Counting proxy in front of a Solana RPC ───
// Every request goes through here, so the count does not depend on the app's own counter.
//   UPSTREAM=https://api.devnet.solana.com PORT=18899 [HOST=172.17.0.1] node tools/rpc-load/proxy.mjs
// GET /stats returns the counts (also per source address and per phase), POST /reset clears them,
// POST /mark?phase=<name> starts a phase, /mode?fail=429|503|hang|drop-send|stale-hash|stale-reads|slow-confirm|slow|none[&scope=app][&times=N][&ms=N] sets a fault (scope=app: the
// Docker containers keep their server). /stats okAt: per source, the time of its last good answer.
// WebSocket (the node daemon confirms transactions over it) is tunnelled to the same upstream; each JSON-RPC message
// the client sends on it is counted like an HTTP call (`ws:<method>`), so subscriptions show too.
// UPSTREAM may carry a key: only its host is ever printed.
import http from 'node:http';
import net from 'node:net';
import tls from 'node:tls';

// `||`: an unset secret arrives as an empty string.
const upstream = new URL(process.env.UPSTREAM || 'https://api.devnet.solana.com');
const port = Number(process.env.PORT ?? 18899);
const host = process.env.HOST ?? '127.0.0.1';
/** Helius price list: a program scan costs 10 credits, the other calls the app makes cost 1. */
const credits = (method) => (method === 'getProgramAccounts' || method === 'ws:getProgramAccounts' ? 10 : 1);

let stats;
let fault = 'none';
let faultScope = 'all';
let dropSendsLeft = 0;
// D4 (memory/TEST-LIST.md): stale-hash answers the next N getLatestBlockhash calls with one seen at least 90 s ago
// (expired or about to: a send signed with it cannot land), then clears itself; slow-confirm holds every
// getSignatureStatuses answer 90 s. Both leave the counting and the default path as they are.
let staleLeft = 0;
// D3: slow answers every call after `slowMs` (default 8 s): a server that works, slowly.
let slowMs = 8_000;
const seenHashes = []; // { at, value } of getLatestBlockhash answers, oldest first (kept 10 min)
// D9: stale-reads answers account reads with what the same request got at least 60 s earlier, until cleared: a
// server lagging behind, so a transfer landed since is missing from its balances.
const STALE_READS = new Set(['getBalance', 'getAccountInfo', 'getMultipleAccounts', 'getTokenAccountBalance', 'getTokenAccountsByOwner']);
const seenReads = new Map(); // method + params -> [{ at, result }], oldest first (kept 10 min)
let phase = 'start';
const emptyCount = () => ({ calls: 0, credits: 0, refused: 0, methods: {} });
function reset() {
  phase = 'start';
  stats = { since: Date.now(), calls: 0, credits: 0, refused: 0, connections: 0, wsConnections: 0, methods: {}, refusedMethods: {}, seconds: {}, bySource: {}, byPhase: {}, okAt: {}, phases: [{ phase, at: Date.now() }] };
}
reset();

/** IPv4 of the caller (::ffff:172.17.0.2 -> 172.17.0.2). */
const sourceOf = (socket) => String(socket.remoteAddress ?? '?').replace(/^::ffff:/, '');

function busiest10s(seconds) {
  let worst = 0;
  for (const k of Object.keys(seconds).map(Number)) {
    let sum = 0;
    for (let i = 0; i < 10; i++) sum += seconds[k + i] ?? 0;
    worst = Math.max(worst, sum);
  }
  return worst;
}

function bucket(source) {
  const bySource = (stats.bySource[source] ??= emptyCount());
  const inPhase = ((stats.byPhase[phase] ??= {})[source] ??= emptyCount());
  return [bySource, inPhase];
}

function count(methods, source) {
  const second = Math.floor(Date.now() / 1000);
  for (const m of methods) {
    stats.calls += 1;
    stats.credits += credits(m);
    stats.methods[m] = (stats.methods[m] ?? 0) + 1;
    stats.seconds[second] = (stats.seconds[second] ?? 0) + 1;
    for (const b of bucket(source)) {
      b.calls += 1;
      b.credits += credits(m);
      b.methods[m] = (b.methods[m] ?? 0) + 1;
    }
  }
}

function refuse(methods, source) {
  stats.refused += methods.length;
  for (const m of methods) stats.refusedMethods[m] = (stats.refusedMethods[m] ?? 0) + 1;
  for (const b of bucket(source)) b.refused += methods.length;
}

const methodsOf = (text) => {
  try {
    const parsed = JSON.parse(text);
    return (Array.isArray(parsed) ? parsed : [parsed]).map((r) => r?.method ?? '?');
  } catch (err) {
    console.error('unreadable request', err.message);
    return ['?'];
  }
};

/** A fault with scope=app hits only the app: the containers (172.17.0.2 and up) keep their server. */
// APP_SOURCE (Mac lanes): the app is the caller from that one address; the containers come from the VM's.
const appSource = process.env.APP_SOURCE || '';
const isApp = (source) => (appSource ? source === appSource : !/^172\.17\.0\.(?!1$)\d+$/.test(source));
const hit = (source) => fault !== 'none' && (faultScope !== 'app' || isApp(source));

async function forward(req, res, body) {
  const source = sourceOf(req.socket);
  const methods = methodsOf(body.toString());
  count(methods, source);
  if (hit(source) && fault === 'hang') {
    // Held until the caller gives up; answered then so the socket is not kept for ever.
    setTimeout(() => {
      if (!res.writableEnded) {
        res.writeHead(504);
        res.end('hung');
      }
    }, 120_000).unref();
    return;
  }
  if (hit(source) && (fault === '429' || fault === '503')) {
    refuse(methods, source);
    res.writeHead(Number(fault), fault === '429' ? { 'retry-after': '2' } : {});
    res.end('busy');
    return;
  }
  try {
    const r = await fetch(upstream, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    const text = Buffer.from(await r.arrayBuffer());
    // Some servers refuse inside a 200 answer (-32429 and the like).
    if (r.status === 429 || /"code":\s*-32(0)?429\b/.test(text.subarray(0, 4096).toString())) refuse(methods, source);
    const headers = { 'content-type': r.headers.get('content-type') ?? 'application/json' };
    const after = r.headers.get('retry-after');
    if (after) headers['retry-after'] = after;
    for (const [k, v] of r.headers) if (k.startsWith('x-ratelimit-')) headers[k] = v; // the app learns its limits from these
    if (r.status === 200 && !/"code":\s*-32(0)?429\b/.test(text.subarray(0, 4096).toString())) stats.okAt[source] = Date.now();
    // Bytes answered, split evenly over a batch's methods (a single call gets them all).
    for (const b of [stats, ...bucket(source)]) {
      b.bytes = (b.bytes ?? 0) + text.length;
      b.bytesByMethod ??= {};
      for (const m of methods) b.bytesByMethod[m] = (b.bytesByMethod[m] ?? 0) + Math.round(text.length / methods.length);
    }
    let out = text;
    if (r.status === 200 && methods.length === 1 && methods[0] === 'getLatestBlockhash') {
      try {
        const j = JSON.parse(text.toString());
        if (j?.result?.value?.blockhash) {
          seenHashes.push({ at: Date.now(), value: j.result.value });
          while (seenHashes.length && Date.now() - seenHashes[0].at > 600_000) seenHashes.shift();
          if (hit(source) && fault === 'stale-hash') {
            const old = seenHashes.find((h) => Date.now() - h.at >= 90_000);
            if (old) {
              j.result.value = old.value;
              out = Buffer.from(JSON.stringify(j));
              staleLeft -= 1;
              console.log(`stale-hash: answered a blockhash ${Math.round((Date.now() - old.at) / 1000)} s old (${staleLeft} left)`);
              if (staleLeft <= 0) fault = 'none';
            } else console.log('stale-hash: no blockhash 90 s old seen yet, answered the fresh one');
          }
        }
      } catch (err) {
        console.log(`blockhash answer not read: ${err.message}`);
      }
    }
    if (r.status === 200 && methods.length === 1 && STALE_READS.has(methods[0])) {
      try {
        const asked = JSON.parse(body.toString());
        const key = `${asked.method} ${JSON.stringify(asked.params ?? [])}`;
        const j = JSON.parse(out.toString());
        if (j && 'result' in j) {
          const list = seenReads.get(key) ?? [];
          list.push({ at: Date.now(), result: j.result });
          while (list.length && Date.now() - list[0].at > 600_000) list.shift();
          seenReads.set(key, list);
          const old = hit(source) && fault === 'stale-reads' ? list.find((x) => Date.now() - x.at >= 60_000) : null;
          if (old) {
            j.result = old.result;
            out = Buffer.from(JSON.stringify(j));
            console.log(`stale-reads: ${asked.method} answered as ${Math.round((Date.now() - old.at) / 1000)} s ago`);
          }
        }
      } catch (err) {
        console.log(`read answer not kept: ${err.message}`);
      }
    }
    if (hit(source) && fault === 'slow') {
      await new Promise((r2) => setTimeout(r2, slowMs));
      if (res.writableEnded || req.socket.destroyed) return;
    }
    if (hit(source) && fault === 'slow-confirm' && methods.includes('getSignatureStatuses')) {
      await new Promise((r2) => setTimeout(r2, 90_000));
      if (res.writableEnded || req.socket.destroyed) return;
    }
    if (hit(source) && fault === 'drop-send' && methods.includes('sendTransaction')) {
      // The transaction reached the chain, but its answer is lost: the caller must find out by itself, never send twice.
      dropSendsLeft -= 1;
      console.log(`drop-send: answer of a sent transaction cut (${dropSendsLeft} left)`);
      if (dropSendsLeft <= 0) fault = 'none';
      req.socket.destroy();
      return;
    }
    res.writeHead(r.status, headers);
    res.end(out);
  } catch (err) {
    res.writeHead(502);
    res.end(`upstream ${upstream.host}: ${err.message}`);
  }
}

// ─── WebSocket: tunnel, and count what the client asks ───
/** Reads client→server frames (always masked) and counts each text message's JSON-RPC methods. */
function frameCounter(source) {
  let buf = Buffer.alloc(0);
  let parts = [];
  return (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      if (buf.length < 2) return;
      const fin = (buf[0] & 0x80) !== 0;
      const opcode = buf[0] & 0x0f;
      const masked = (buf[1] & 0x80) !== 0;
      let len = buf[1] & 0x7f;
      let off = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        len = Number(buf.readBigUInt64BE(2));
        off = 10;
      }
      const maskAt = off;
      if (masked) off += 4;
      if (buf.length < off + len) return;
      const payload = Buffer.from(buf.subarray(off, off + len));
      if (masked) for (let i = 0; i < payload.length; i++) payload[i] ^= buf[maskAt + (i % 4)];
      buf = buf.subarray(off + len);
      if (opcode === 0x1 || (opcode === 0x0 && parts.length)) {
        parts.push(payload);
        if (fin) {
          count(methodsOf(Buffer.concat(parts).toString()).map((m) => `ws:${m}`), source);
          parts = [];
        }
      }
    }
  };
}

function tunnel(req, client, head) {
  const source = sourceOf(req.socket);
  stats.wsConnections += 1;
  const secure = upstream.protocol === 'https:';
  const upPort = Number(upstream.port || (secure ? 443 : 80));
  const server = secure ? tls.connect({ host: upstream.hostname, port: upPort, servername: upstream.hostname }) : net.connect({ host: upstream.hostname, port: upPort });
  const ready = secure ? 'secureConnect' : 'connect';
  server.once(ready, () => {
    // Same path and query as the HTTP upstream (where a provider keeps its key), the client's own upgrade headers.
    const lines = [`GET ${upstream.pathname}${upstream.search} HTTP/1.1`, `Host: ${upstream.host}`];
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      const k = req.rawHeaders[i];
      if (!/^host$/i.test(k)) lines.push(`${k}: ${req.rawHeaders[i + 1]}`);
    }
    server.write(lines.join('\r\n') + '\r\n\r\n');
    if (head?.length) server.write(head);
    const counter = frameCounter(source);
    if (head?.length) counter(head);
    client.on('data', counter);
    client.pipe(server);
    server.pipe(client);
  });
  const close = (err) => {
    if (err) console.error(`websocket ${source}: ${err.message}`);
    client.destroy();
    server.destroy();
  };
  server.on('error', close);
  client.on('error', close);
  server.on('close', () => client.destroy());
  client.on('close', () => server.destroy());
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/stats') {
    const { seconds, ...rest } = stats;
    res.end(JSON.stringify({ ...rest, phase, minutes: (Date.now() - stats.since) / 60_000, busiestSecond: Math.max(0, ...Object.values(seconds)), busiest10s: busiest10s(seconds) }));
    return;
  }
  if (url.pathname === '/reset') {
    reset();
    res.end('ok');
    return;
  }
  if (url.pathname === '/mark') {
    phase = url.searchParams.get('phase') ?? 'unnamed';
    stats.phases.push({ phase, at: Date.now() });
    console.log(`phase ${phase}`);
    res.end(phase);
    return;
  }
  if (url.pathname === '/mode') {
    fault = url.searchParams.get('fail') ?? 'none';
    faultScope = url.searchParams.get('scope') ?? 'all';
    // drop-send: only the next N sends lose their answer (default 1); then the fault clears itself.
    dropSendsLeft = Number(url.searchParams.get('times') ?? 1) || 1;
    staleLeft = dropSendsLeft;
    slowMs = Number(url.searchParams.get('ms') ?? 8_000) || 8_000;
    console.log(`fault ${fault} (${faultScope})`);
    res.end(fault);
    return;
  }
  const parts = [];
  req.on('data', (c) => parts.push(c));
  req.on('end', () => void forward(req, res, Buffer.concat(parts)));
});
server.on('upgrade', tunnel);
server.on('connection', () => {
  stats.connections += 1;
});
server.listen(port, host, () => console.log(`proxy on ${host}:${port} -> ${upstream.host}`));
