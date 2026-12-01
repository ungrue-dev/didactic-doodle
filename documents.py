"""Session-scoped sample documents and receipts for a demonstration of signing."""

import hashlib
import hmac
import json
import secrets
import sqlite3
from contextlib import closing
from datetime import datetime, timezone


from catalog import read_catalog


class DocumentError(Exception):
    def __init__(self, message, status_code):
        super().__init__(message)
        self.status_code = status_code


def _revision(row):
    fields = [row[key] for key in ("sid", "id", "title", "number", "date", "body")]
    content = json.dumps(fields, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    return hmac.digest(bytes.fromhex(row["nonce"]), content, "sha256").hex()


def _document(row):
    result = {key: row[key] for key in ("id", "title", "number", "date", "body", "signed_at")}
    result["revision"] = _revision(row)
    result["status"] = "signed" if row["signed_at"] else "pending"
    if row["signed_at"]:
        result["receipt"] = {
            "document_id": row["id"], "revision": row["signed_revision"],
            "signed_at": row["signed_at"], "sha256": row["signed_hash"],
        }
    return result


class Documents:
    def __init__(self, path, seed_documents=None):
        self.path = path
        self.seed_documents = seed_documents
        with closing(self._connect()) as db, db:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS demo_documents (
                    sid TEXT NOT NULL, id TEXT NOT NULL, title TEXT NOT NULL,
                    number TEXT NOT NULL, date TEXT NOT NULL, body TEXT NOT NULL,
                    nonce TEXT NOT NULL, signed_at TEXT, signed_hash TEXT, signed_revision TEXT,
                    PRIMARY KEY (sid, id)
                );
                CREATE TABLE IF NOT EXISTS document_sessions (
                    sid TEXT PRIMARY KEY
                );
                INSERT OR IGNORE INTO document_sessions(sid) SELECT DISTINCT sid FROM demo_documents;
                CREATE TABLE IF NOT EXISTS demo_sign_events (
                    sid TEXT NOT NULL, doc_id TEXT NOT NULL, time TEXT NOT NULL,
                    details TEXT NOT NULL, PRIMARY KEY (sid, doc_id),
                    FOREIGN KEY (sid, doc_id) REFERENCES demo_documents (sid, id)
                );
            """)

    def _connect(self):
        db = sqlite3.connect(self.path, timeout=10)
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA foreign_keys = ON")
        return db

    def list(self, sid):
        with closing(self._connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            if db.execute("INSERT OR IGNORE INTO document_sessions(sid) VALUES(?)", (sid,)).rowcount:
                samples = self.seed_documents(sid) if self.seed_documents else read_catalog()["documents"]
                db.executemany(
                    """INSERT INTO demo_documents (sid, id, title, number, date, body, nonce)
                       VALUES (:sid, :id, :title, :number, :date, :body, :nonce)""",
                    [{**doc, "sid": sid, "nonce": secrets.token_hex(32)} for doc in samples],
                )
            rows = db.execute("SELECT * FROM demo_documents WHERE sid = ? ORDER BY date, id", (sid,))
            return [_document(row) for row in rows]

    def sign(self, sid, doc_id, revision, confirm):
        if confirm is not True:
            raise DocumentError("Подтвердите подписание просмотренного документа.", 400)
        with closing(self._connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            lookup = "SELECT * FROM demo_documents WHERE sid = ? AND id = ?"
            row = db.execute(lookup, (sid, doc_id)).fetchone()
            if row is None:
                raise DocumentError("Документ не найден в этой сессии.", 404)
            if not isinstance(revision, str) or revision != _revision(row):
                raise DocumentError("Версия документа изменилась. Откройте его ещё раз.", 409)
            if row["signed_at"]:
                return _document(row)

            signed_at = datetime.now(timezone.utc).isoformat()
            digest = hashlib.sha256(row["body"].encode("utf-8")).hexdigest()
            db.execute(
                """UPDATE demo_documents SET signed_at = ?, signed_hash = ?, signed_revision = ?
                   WHERE sid = ? AND id = ?""", (signed_at, digest, revision, sid, doc_id),
            )
            details = {
                "document_id": doc_id, "number": row["number"], "title": row["title"],
                "revision": revision, "sha256": digest,
            }
            db.execute(
                "INSERT INTO demo_sign_events (sid, doc_id, time, details) VALUES (?, ?, ?, ?)",
                (sid, doc_id, signed_at, json.dumps(details, ensure_ascii=False)),
            )
            return _document(db.execute(lookup, (sid, doc_id)).fetchone())

    def audit(self, sid):
        with closing(self._connect()) as db:
            events = db.execute(
                "SELECT doc_id, time, details FROM demo_sign_events WHERE sid = ? ORDER BY time DESC",
                (sid,),
            )
            return [
                {"id": "sign-" + event["doc_id"], "time": event["time"],
                 "event": "document_signed", "details": json.loads(event["details"])}
                for event in events
            ]
