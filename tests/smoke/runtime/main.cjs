// ─── Electron runtime check ───
// Runs inside Electron with a throwaway profile: the database module loads, the system key store encrypts and decrypts.
const { app, safeStorage } = require('electron');
const { writeFileSync } = require('node:fs');
const path = require('node:path');

const dir = process.env.SMOKE_DIR;
app.setPath('userData', path.join(dir, 'runtime-profile'));
app.whenReady().then(() => {
  const out = { electron: process.versions.electron, system: `${process.platform}-${process.arch}` };
  try {
    const Database = require(require.resolve('better-sqlite3', { paths: [process.env.SMOKE_ROOT] }));
    const db = new Database(path.join(dir, 'smoke.db'));
    db.pragma('journal_mode = WAL');
    db.exec('DROP TABLE IF EXISTS t; CREATE TABLE t (a TEXT)');
    db.prepare('INSERT INTO t VALUES (?)').run('row');
    out.database = db.prepare('SELECT a FROM t').get().a === 'row';
    db.close();
    out.keyStore = safeStorage.isEncryptionAvailable() && safeStorage.decryptString(safeStorage.encryptString('secret é')) === 'secret é';
  } catch (err) {
    out.error = err.stack;
  }
  writeFileSync(path.join(dir, 'runtime.json'), JSON.stringify(out));
  app.exit(0);
});
