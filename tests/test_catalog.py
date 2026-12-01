import copy
import json
import os
import sqlite3
import tempfile
import unittest
from contextlib import closing
from datetime import date
from pathlib import Path
from unittest.mock import patch

from bank import Bank, BankError
from catalog import CatalogError, read_catalog
from documents import Documents


class CatalogTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.directory = Path(directory.name)
        self.path = self.directory / "custom.json"
        self.custom = {
            "business": "Архив", "currency": "EUR", "timezone": "Europe/Vienna", "balance": 82347,
            "counterparties": [{"name": "Парус", "account": "TEST/EU/SUPPLIER"}],
            "transactions": [{"id": "test-outgoing", "date": "2026-03-01", "counterparty": "Парус",
                              "amount": 72, "purpose": "Материалы", "direction": "out"}],
            "scheduled": [{"counterparty": "Парус", "day_of_month": 31, "amount": 550,
                           "purpose": "Услуги хранения"}],
            "documents": [{"id": "receipt-A", "title": "Акт", "number": "A", "date": "2026-03-02",
                           "body": "Электронный макет передан заказчику."}],
        }
        self.write(self.custom)
        self.bank = Bank(self.directory / "bank.sqlite3")
        self.addCleanup(self.bank.close)
        self.documents = Documents(self.directory / "documents.sqlite3", self.bank.document_seed)

    def write(self, data):
        self.path.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")

    def test_custom_values_cashflow_and_calendar_are_used(self):
        with patch.dict(os.environ, {"SALDO_CATALOG_PATH": str(self.path)}), \
                patch("bank._today", return_value=date(2028, 2, 1)) as today:
            result = self.bank.snapshot("one")
            today.assert_called_with("Europe/Vienna")
        self.assertEqual((result["business"], result["currency"], result["as_of"]), ("Архив", "EUR", "2028-02-01"))
        self.assertEqual(result["scheduled"][0]["date"], "2028-02-29")
        self.assertEqual(result["transactions"][0]["date"], "2026-03-01")
        tx, = self.bank.search("one", "парус")
        self.assertEqual((tx["id"], tx["amount"]), ("test-outgoing", 72))
        draft = self.bank.create_draft("one", "Парус", tx["amount"], tx["purpose"], tx["id"])
        self.assertEqual(draft["account"], "TEST/EU/SUPPLIER")
        self.bank.decide("one", draft["id"], True)
        self.assertEqual(self.bank.snapshot("one")["balance"], 82275)
        self.assertEqual(self.bank.audit("one")[0]["details"]["currency"], "EUR")
        with self.assertRaises(BankError):
            self.bank.create_draft("one", "Unknown", 100, "Услуга")

    def test_replacing_catalog_affects_only_new_sessions_including_empty_lists(self):
        with patch.dict(os.environ, {"SALDO_CATALOG_PATH": str(self.path)}):
            self.bank.snapshot("one")
            customer_two = {**self.custom, "business": "Вторая компания", "currency": "USD",
                            "balance": 0, "counterparties": [], "transactions": [], "scheduled": [], "documents": []}
            self.write(customer_two)
            # Even the first document open must see the catalog pinned by the bank.
            doc, = self.documents.list("one")
            signed = self.documents.sign("one", doc["id"], doc["revision"], True)
            self.assertEqual(self.bank.snapshot("one")["business"], "Архив")
            new = self.bank.snapshot("two")
            self.assertEqual((new["business"], new["currency"], new["balance"]), ("Вторая компания", "USD", 0))
            self.assertEqual((new["counterparties"], new["transactions"], new["scheduled"]), ([], [], []))
            self.assertEqual(self.documents.list("two"), [])
            self.write(self.custom)
            reopened = Documents(self.directory / "documents.sqlite3", self.bank.document_seed)
            self.assertEqual(reopened.list("two"), [])
            self.assertEqual(reopened.list("one"), [signed])

    def test_legacy_migration_preserves_balance_history_signed_content_and_receipts(self):
        before = self.bank.snapshot("legacy")
        draft = self.bank.create_draft("legacy", before["counterparties"][0]["name"], 197, "Ручной платёж")
        self.bank.decide("legacy", draft["id"], True)
        before = self.bank.snapshot("legacy")
        doc = self.documents.list("legacy")[0]
        self.documents.sign("legacy", doc["id"], doc["revision"], True)
        documents_before = self.documents.list("legacy")
        # Previous release had both ledgers and receipts, but no seed metadata or document-session marker.
        with closing(sqlite3.connect(self.directory / "bank.sqlite3")) as db, db:
            db.execute("DROP TABLE business_profiles")
        with closing(sqlite3.connect(self.directory / "documents.sqlite3")) as db, db:
            db.execute("DROP TABLE document_sessions")
        with patch.dict(os.environ, {"SALDO_CATALOG_PATH": str(self.path)}):
            migrated = Bank(self.directory / "bank.sqlite3")
            self.addCleanup(migrated.close)
            docs = Documents(self.directory / "documents.sqlite3", migrated.document_seed)
            self.assertEqual(migrated.snapshot("legacy"), before)
            self.assertEqual(docs.list("legacy"), documents_before)
            self.assertEqual(migrated.snapshot("fresh")["business"], "Архив")
            self.assertEqual(docs.list("fresh")[0]["id"], "receipt-A")

    def test_invalid_catalog_rejected_without_partially_creating_session(self):
        for field, invalid_value in (
            ("transactions", [{"id": "one"}]), ("balance", True), ("currency", "euro"),
            ("scheduled", [{"counterparty": "Парус", "amount": 50, "purpose": "Работа", "day_of_month": 0}]),
            ("timezone", "../system"), ("counterparties", [*self.custom["counterparties"], *self.custom["counterparties"]]),
        ):
            with self.subTest(field=field):
                bad = copy.deepcopy(self.custom)
                bad[field] = invalid_value
                self.write(bad)
                with patch.dict(os.environ, {"SALDO_CATALOG_PATH": str(self.path)}):
                    with self.assertRaises(CatalogError):
                        self.bank.snapshot("invalid")
        with closing(sqlite3.connect(self.directory / "bank.sqlite3")) as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM businesses").fetchone()[0], 0)
        self.path.write_text("{", encoding="utf-8")
        with self.assertRaises(CatalogError):
            read_catalog(self.path)
