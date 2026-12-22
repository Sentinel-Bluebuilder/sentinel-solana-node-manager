import type Database from 'better-sqlite3';

/** Remove only the derived rows and their writers before rebuilding a source table. */
export function discardTrafficRevenue(db: Database.Database): void {
  for (const table of ['earn_slots', 'use_slots']) {
    for (const operation of ['INSERT', 'UPDATE', 'DELETE']) {
      db.exec(`DROP TRIGGER IF EXISTS ${table}_traffic_revenue_${operation}`);
    }
  }
  db.exec('DROP TABLE IF EXISTS earn_traffic_slots; DROP TABLE IF EXISTS earn_traffic_days');
}

/** Derived index of earnings in slots with positive traffic. Both source ledgers
 * can arrive late, so either writer updates the same node/slot in its transaction. */
export function prepareTrafficRevenue(db: Database.Database): void {
  const has = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?");
  if (!has.get('earn_slots') || !has.get('use_slots')) return;
  // The usage ledger migrates older layouts before this index can be populated.
  if (!has.get('use_meta') || !db.prepare("SELECT 1 FROM use_meta WHERE key='layout' AND value='2'").get()) return;
  const indexed = has.get('earn_traffic_slots');
  const version = (db.prepare("SELECT value FROM use_meta WHERE key='traffic_revenue_version'").get() as { value: string } | undefined)?.value;
  if (indexed && version === '4') return;
  const traffic = (id: string, slot: string) =>
    `EXISTS (SELECT 1 FROM use_slots u WHERE u.node_id=${id} AND u.slot_ts=${slot} AND u.rx+u.tx+u.mixed>0)`;
  db.transaction(() => {
    if (!indexed || version !== '3' || !has.get('earn_traffic_days')) {
      if (indexed) discardTrafficRevenue(db);
      db.exec(`CREATE TABLE earn_traffic_slots (
      node_id TEXT NOT NULL, slot_ts INTEGER NOT NULL, earned INTEGER NOT NULL,
      PRIMARY KEY(node_id,slot_ts)) WITHOUT ROWID;
      CREATE INDEX idx_earn_traffic_ts ON earn_traffic_slots(slot_ts,node_id,earned);`);
      db.exec(`INSERT INTO earn_traffic_slots SELECT e.node_id,e.slot_ts,e.earned FROM earn_slots e
      WHERE e.earned>0 AND ${traffic('e.node_id','e.slot_ts')}`);
      // Fixed UTC days allow any exact range to use daily sums between its two partial days.
      db.exec(`CREATE TABLE earn_traffic_days (
        day_ts INTEGER NOT NULL, node_id TEXT NOT NULL, earned INTEGER NOT NULL,
        PRIMARY KEY(day_ts,node_id)) WITHOUT ROWID;
      INSERT INTO earn_traffic_days SELECT slot_ts-slot_ts%86400000,node_id,SUM(earned)
        FROM earn_traffic_slots GROUP BY 1,2;
      CREATE TRIGGER matched_traffic_add AFTER INSERT ON earn_traffic_slots BEGIN
        INSERT INTO earn_traffic_days VALUES(NEW.slot_ts-NEW.slot_ts%86400000,NEW.node_id,NEW.earned)
          ON CONFLICT(day_ts,node_id) DO UPDATE SET earned=earned+excluded.earned;
      END;
      CREATE TRIGGER matched_traffic_remove AFTER DELETE ON earn_traffic_slots BEGIN
        UPDATE earn_traffic_days SET earned=earned-OLD.earned
          WHERE day_ts=OLD.slot_ts-OLD.slot_ts%86400000 AND node_id=OLD.node_id;
        DELETE FROM earn_traffic_days WHERE day_ts=OLD.slot_ts-OLD.slot_ts%86400000 AND node_id=OLD.node_id AND earned=0;
      END;`);
    }
    for (const table of ['earn_slots','use_slots']) {
      for (const operation of ['INSERT','UPDATE','DELETE']) {
        const ref = operation === 'DELETE' ? 'OLD' : 'NEW';
        const key = `node_id=${ref}.node_id AND slot_ts=${ref}.slot_ts`;
        const moved = 'OLD.node_id<>NEW.node_id OR OLD.slot_ts<>NEW.slot_ts';
        const positive = (row: string) => `(${row}.rx+${row}.tx+${row}.mixed>0)`;
        const hasEarnings = (row: string) =>
          `EXISTS (SELECT 1 FROM earn_slots WHERE node_id=${row}.node_id AND slot_ts=${row}.slot_ts AND earned>0)`;
        // Traffic totals can change many times while a slot stays eligible.
        const when = table === 'use_slots'
          ? operation === 'UPDATE'
            ? `WHEN ((${moved}) OR ${positive('OLD')}<>${positive('NEW')})
                AND ((${positive('OLD')} AND ${hasEarnings('OLD')}) OR (${positive('NEW')} AND ${hasEarnings('NEW')}))`
            : `WHEN ${positive(ref)} AND ${hasEarnings(ref)}`
          : operation === 'UPDATE' ? `WHEN (${moved}) OR OLD.earned<>NEW.earned` : '';
        const refresh = (where: string) => `DELETE FROM earn_traffic_slots WHERE ${where};
          INSERT INTO earn_traffic_slots(node_id,slot_ts,earned)
            SELECT e.node_id,e.slot_ts,e.earned FROM earn_slots e WHERE ${where} AND e.earned>0
              AND ${traffic('e.node_id','e.slot_ts')};`;
        const oldKey = `node_id=OLD.node_id AND slot_ts=OLD.slot_ts AND (${moved})`;
        const updateColumns = table === 'use_slots' ? 'node_id,slot_ts,rx,tx,mixed' : 'node_id,slot_ts,earned';
        const event = operation === 'UPDATE' ? `UPDATE OF ${updateColumns}` : operation;
        const trigger = `${table}_traffic_revenue_${operation}`;
        db.exec(`DROP TRIGGER IF EXISTS ${trigger};
        CREATE TRIGGER ${trigger} AFTER ${event} ON ${table} ${when} BEGIN
          ${operation === 'UPDATE' ? refresh(oldKey) : ''}
          ${refresh(key)}
        END;`);
      }
    }
    db.exec("INSERT OR REPLACE INTO use_meta(key,value) VALUES('traffic_revenue_version','4')");
  })();
}
