// ─── Docker Engine API on a server, over the SSH session ───
// The docker command line cannot say which /proc paths stay read-only: it can only empty the whole list
// (`--security-opt systempaths=unconfined`), which let a node write /proc/sys/kernel/core_pattern and become
// root on its server. The Engine API can. `docker system dial-stdio` (docker CLI 18.09+) joins stdin and
// stdout to the server's own Docker socket, through sudo when the login is not root: one request is written,
// the answer is read, the connection closes. No extra program is needed on the server.
// Pure helpers (no SSH, no Electron) so the unit tests load them directly.

export interface DockerApiAnswer {
  status: number;
  body: string;
}

/** One HTTP/1.1 request for `docker system dial-stdio`. `Connection: close` ends the exchange after the answer. */
export function dockerApiRequest(method: 'POST' | 'DELETE', apiPath: string, body?: unknown): string {
  if (!/^\/[A-Za-z0-9/_.?=&%-]*$/.test(apiPath)) throw new Error(`unsafe Docker API path ${JSON.stringify(apiPath)}`);
  const json = body === undefined ? '' : JSON.stringify(body);
  const head = [
    `${method} ${apiPath} HTTP/1.1`,
    'Host: docker',
    ...(body === undefined ? [] : ['Content-Type: application/json']),
    `Content-Length: ${Buffer.byteLength(json, 'utf8')}`,
    'Connection: close',
  ];
  return `${head.join('\r\n')}\r\n\r\n${json}`;
}

function dechunk(raw: string): string {
  const bytes = Buffer.from(raw, 'utf8');
  const parts: Buffer[] = [];
  let at = 0;
  for (;;) {
    const lineEnd = bytes.indexOf('\r\n', at);
    if (lineEnd < 0) throw new Error('Docker answered with a broken chunked body');
    const size = parseInt(bytes.subarray(at, lineEnd).toString('ascii').split(';')[0].trim(), 16);
    if (!Number.isFinite(size) || size < 0) throw new Error('Docker answered with a broken chunked body');
    if (size === 0) break;
    parts.push(bytes.subarray(lineEnd + 2, lineEnd + 2 + size));
    at = lineEnd + 2 + size + 2;
  }
  return Buffer.concat(parts).toString('utf8');
}

/** Status and body of the one answer `dial-stdio` printed. Throws when there is no HTTP answer at all. */
export function parseDockerApiAnswer(raw: string): DockerApiAnswer {
  const m = /^HTTP\/1\.[01] (\d{3})[^\r\n]*\r\n/.exec(raw);
  if (!m) throw new Error(`Docker on the server gave no API answer: ${raw.trim().slice(0, 200) || '(nothing)'}`);
  const split = raw.indexOf('\r\n\r\n');
  if (split < 0) throw new Error('Docker on the server gave an incomplete API answer');
  const headers = raw.slice(0, split).toLowerCase();
  const rest = raw.slice(split + 4);
  const body = /\r\ntransfer-encoding:\s*chunked/.test(headers) ? dechunk(rest) : rest;
  return { status: Number(m[1]), body };
}

/** Docker's own error text from an answer body (`{"message": "..."}`), else the body itself. */
export function dockerApiError(answer: DockerApiAnswer): string {
  try {
    const parsed = JSON.parse(answer.body) as { message?: unknown };
    if (typeof parsed.message === 'string' && parsed.message) return parsed.message;
  } catch (err) {
    // Not JSON: the plain body is the best message there is.
    return `${answer.status} ${answer.body.trim().slice(0, 300) || (err as Error).message}`;
  }
  return `${answer.status} ${answer.body.trim().slice(0, 300)}`;
}

/** Container names this app makes (`sentinel-sol-…`, `snm-once-…`): safe in a URL without escaping. */
export function assertContainerName(name: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(name)) throw new Error(`unexpected container name ${JSON.stringify(name)}`);
  return name;
}
