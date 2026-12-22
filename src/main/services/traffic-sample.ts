export interface TrafficReading {
  ts: number;
  startedAt?: string;
  sessions: Map<string, { received: number; sent: number; createdMs: number }>;
}

/** Measure only comparable counters. A session that disappears cannot subtract traffic. */
export function observedTransfer(previous: TrafficReading | undefined, current: TrafficReading, maxGap: number) {
  if (!previous || current.startedAt !== previous.startedAt ||
      current.ts <= previous.ts || current.ts - previous.ts > maxGap) return undefined;
  let received = 0;
  let sent = 0;
  for (const [id, row] of current.sessions) {
    const before = previous.sessions.get(id);
    if (before && before.createdMs === row.createdMs) {
      received += Math.max(0, row.received - before.received);
      sent += Math.max(0, row.sent - before.sent);
    } else if (row.createdMs >= previous.ts && row.createdMs <= current.ts) {
      received += row.received;
      sent += row.sent;
    }
  }
  return { received, sent };
}
