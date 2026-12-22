import { app } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import winston from 'winston';
import { redactPhrases, redactUrlKeys } from './redact-phrase';

/**
 * File-based logger.
 *
 * Rolling file transport, 10 MB × 5 files under userData/logs/app.log.
 * Every service writes here via `log.info / log.warn / log.error`. On
 * startup we also pipe uncaught exceptions + unhandled rejections in.
 */

let _logger: winston.Logger | null = null;

export function logDir(): string {
  return path.join(app.getPath('userData'), 'logs');
}

function ensureDir(): void {
  try {
    fs.mkdirSync(logDir(), { recursive: true });
  } catch (err) {
    process.stderr.write(`log dir unavailable: ${(err as Error).message}\n`);
  }
}

// Redactor format: scrubs any field whose key matches a secret-name
// regex, replaces value with '[redacted]'. Walks plain objects only —
// anything more exotic (Buffer, Map, Date) is left alone.
const SECRET_KEY_RE = /(mnemonic|password|privateKey|private[_\-]?key|passphrase|seed|secret|token|api[_\-]?key|authorization|credential)/i;
// RPC URLs carry provider API keys in the query string; log the host only.
const URL_QUERY_RE = /(https?:\/\/[^\s?'"]+)\?[^\s'"]*/gi;
function redactString(s: string): string {
  return redactPhrases(redactUrlKeys(s.replace(URL_QUERY_RE, '$1?<redacted>')));
}
/** The log's scrub for free text (RPC keys in URLs, recovery phrases, key numbers), for files that leave the computer. */
export const redactText = redactString;
function redactDeep(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return redactString(value);
  if (depth > 6 || !value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (SECRET_KEY_RE.test(k)) out[k] = '[redacted]';
    else out[k] = redactDeep(v, depth + 1);
  }
  return out;
}
const redactFormat = winston.format((info) => {
  for (const k of Object.keys(info)) {
    if (k === 'level' || k === 'timestamp' || k === 'stack') continue;
    (info as Record<string, unknown>)[k] = redactDeep((info as Record<string, unknown>)[k]);
  }
  if (typeof info.stack === 'string') info.stack = redactString(info.stack);
  return info;
});

/**
 * JSON for a log line that can never throw (NM032 rc5: app.log went silent mid-run). A throw inside
 * a winston format breaks the logger's stream for good, and every later line is lost without a
 * trace. BigInt (chain amounts) becomes a string, a repeated object '[circular]', and anything else
 * that still fails is reported in the line instead of thrown.
 */
export function safeJson(value: unknown): string {
  const seen = new WeakSet<object>();
  try {
    return JSON.stringify(value, (_k, v: unknown) => {
      if (typeof v === 'bigint') return v.toString();
      if (v && typeof v === 'object') {
        if (seen.has(v)) return '[circular]';
        seen.add(v);
      }
      return v;
    });
  } catch (err) {
    return JSON.stringify({ logMetaUnserializable: (err as Error).message });
  }
}

function build(): winston.Logger {
  ensureDir();
  const fmt = winston.format.combine(
    winston.format.timestamp({ format: 'YYYY-MM-DD HH:mm:ss.SSS' }),
    winston.format.errors({ stack: true }),
    winston.format.splat(),
    redactFormat(),
    winston.format.printf((info) => {
      const level = info.level.padEnd(5);
      const meta = Object.keys(info).filter((k) => !['level', 'message', 'timestamp', 'stack'].includes(k));
      const metaStr = meta.length ? ' ' + safeJson(Object.fromEntries(meta.map((k) => [k, (info as Record<string, unknown>)[k]]))) : '';
      const stack = info.stack ? '\n' + String(info.stack) : '';
      return `[${info.timestamp}] ${level} ${info.message}${metaStr}${stack}`;
    }),
  );
  const transports: winston.transport[] = [
    new winston.transports.File({
      filename: path.join(logDir(), 'app.log'),
      maxsize: 10 * 1024 * 1024,
      maxFiles: 5,
      tailable: true,
    }),
  ];
  // Console transport only in dev. In packaged Electron stdout is detached
  // on Windows, so writes EPIPE → winston emits 'error' → uncaughtException
  // handler re-enters log.error → infinite recursion → process crash.
  if (!app.isPackaged) {
    transports.push(
      new winston.transports.Console({
        format: winston.format.combine(winston.format.colorize(), fmt),
      }),
    );
  }
  const log = winston.createLogger({
    level: process.env['SENTINEL_LOG_LEVEL'] ?? 'info',
    format: fmt,
    transports,
  });
  // Swallow transport errors so a broken sink can never crash the app.
  log.on('error', () => {
    /* never throw from the logger */
  });
  return log;
}

export const log = new Proxy({} as winston.Logger, {
  get(_t, key: keyof winston.Logger) {
    if (!_logger) _logger = build();
    return _logger[key];
  },
});

export function attachGlobalHandlers(): void {
  process.on('uncaughtException', (err) => {
    try {
      log.error('uncaughtException', { message: err.message, stack: err.stack });
    } catch (logErr) {
      // The logger itself failed; stderr is the last resort. Never re-throw here.
      process.stderr.write(`uncaughtException (logger down: ${(logErr as Error).message}): ${err.message}\n`);
    }
  });
  process.on('unhandledRejection', (reason) => {
    try {
      log.error('unhandledRejection', { reason: String(reason) });
    } catch (logErr) {
      process.stderr.write(`unhandledRejection (logger down: ${(logErr as Error).message}): ${String(reason)}\n`);
    }
  });
}
