import hashlib
import sqlite3
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from documents import DocumentError, Documents


class DocumentsTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / "product.sqlite"
        self.store = Documents(self.path)
        self.doc = self.store.list("alice")[0]

    def sign(self, **overrides):
        args = {"sid": "alice", "doc_id": self.doc["id"],
                "revision": self.doc["revision"], "confirm": True}
        return self.store.sign(**(args | overrides))

    def test_receipt_digest_audit_and_restart(self):
        signed = self.sign()
        expected = hashlib.sha256(self.doc["body"].encode("utf-8")).hexdigest()
        self.assertEqual(signed["status"], "signed")
        self.assertEqual(signed["receipt"]["sha256"], expected)
        self.assertEqual(signed["receipt"]["revision"], self.doc["revision"])
        reopened = Documents(self.path)
        self.assertEqual(reopened.list("alice")[0], signed)
        event, = reopened.audit("alice")
        self.assertEqual(event["time"], signed["signed_at"])
        self.assertEqual(event["details"]["sha256"], expected)
        self.assertEqual(event["details"]["document_id"], signed["id"])
        self.assertEqual(reopened.audit("bob"), [])
        self.assertEqual(reopened.list("bob")[0]["status"], "pending")

    def test_requires_explicit_boolean(self):
        for value in (False, None, "true", 1):
            with self.subTest(value=value), self.assertRaises(DocumentError) as ctx:
                self.sign(confirm=value)
            self.assertEqual(ctx.exception.status_code, 400)
        self.assertEqual(self.store.audit("alice"), [])

    def test_unknown_session_and_wrong_revision(self):
        with self.assertRaises(DocumentError) as ctx:
            self.sign(sid="bob")
        self.assertEqual(ctx.exception.status_code, 404)
        other = self.store.list("bob")[0]
        second = self.store.list("alice")[1]
        for revision in (None, "устарело", other["revision"], second["revision"]):
            with self.subTest(revision=revision), self.assertRaises(DocumentError) as ctx:
                self.sign(revision=revision)
            self.assertEqual(ctx.exception.status_code, 409)
        self.assertEqual(self.store.audit("alice"), [])

    def test_content_change_rejects_stale_confirmation(self):
        with sqlite3.connect(self.path) as db:
            db.execute("UPDATE demo_documents SET body = ? WHERE sid = ? AND id = ?",
                       ("Исправленный акт", "alice", self.doc["id"]))
        with self.assertRaises(DocumentError) as ctx:
            self.sign()
        self.assertEqual(ctx.exception.status_code, 409)
        current = self.store.list("alice")[0]
        self.assertEqual(self.sign(revision=current["revision"])["body"], "Исправленный акт")

    def test_simultaneous_retries_record_one_event(self):
        with ThreadPoolExecutor(max_workers=4) as executor:
            receipts = list(executor.map(lambda _: self.sign()["receipt"], range(8)))
        self.assertTrue(all(receipt == receipts[0] for receipt in receipts))
        self.assertEqual(len(self.store.audit("alice")), 1)

    def test_rolls_back_signature_if_audit_fails(self):
        with sqlite3.connect(self.path) as db:
            db.execute("""CREATE TRIGGER stop_audit BEFORE INSERT ON demo_sign_events
                          BEGIN SELECT RAISE(ABORT, 'simulated failure'); END""")
        with self.assertRaises(sqlite3.IntegrityError):
            self.sign()
        self.assertEqual(self.store.list("alice")[0], self.doc)
        self.assertEqual(self.store.audit("alice"), [])


if __name__ == "__main__":
    unittest.main()
