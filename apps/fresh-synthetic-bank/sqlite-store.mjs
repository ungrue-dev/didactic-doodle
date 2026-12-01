import {DatabaseSync} from 'node:sqlite'

/** One shared ledger implementation for local volumes and hosted session snapshots. */
export function sqliteStore(filename, {snapshot = false} = {}) {
  const db = new DatabaseSync(filename)
  db.exec(`PRAGMA busy_timeout=3000;
    PRAGMA foreign_keys=ON;
    PRAGMA journal_mode=${snapshot ? 'DELETE' : 'WAL'};
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY, token TEXT UNIQUE, proposal TEXT UNIQUE, expires INTEGER, state TEXT
    );
    CREATE TABLE IF NOT EXISTS document_files (
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      document_id TEXT NOT NULL,
      bytes BLOB NOT NULL,
      PRIMARY KEY (session_id, document_id)
    ) WITHOUT ROWID`)
  return {
    close() { db.close() },
    changes() { return db.prepare('SELECT total_changes() AS n').get().n },
    create(id, token, proposal, now, state) {
      db.prepare('DELETE FROM sessions WHERE expires<=?').run(now)
      db.prepare('INSERT INTO sessions VALUES (?,?,?,?,?)').run(id, token, proposal, now+86400000, JSON.stringify(state))
    },
    access(token, now, write, apply) {
      db.exec('BEGIN IMMEDIATE')
      try {
        const row = db.prepare('SELECT * FROM sessions WHERE (token=? OR proposal=?) AND expires>?').get(token, token, now)
        const original = row?.state
        if (row) {
          row.state = JSON.parse(original)
          row.getDocumentFile = id => db.prepare('SELECT bytes FROM document_files WHERE session_id=? AND document_id=?').get(row.id,id)?.bytes
          if(write)row.putDocumentFile = (id,bytes) => db.prepare('INSERT INTO document_files VALUES (?,?,?)').run(row.id,id,bytes)
        }
        const outcome = apply(row)
        if (write && row) {
          const updated = JSON.stringify(row.state)
          if (updated !== original) db.prepare('UPDATE sessions SET state=? WHERE id=?').run(updated, row.id)
        }
        db.exec('COMMIT')
        return outcome
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    },
  }
}
