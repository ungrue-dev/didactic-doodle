import os
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from datetime import date
from unittest.mock import patch

from bank import Bank, BankError


class BankTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = os.path.join(directory.name, "bank.sqlite3")
        self.bank = Bank(self.path)
        self.addCleanup(self.bank.close)
        self.sid = "customer-A"

    def repeat(self, **kwargs):
        payment = self.bank.search(self.sid, "линия")[0]
        return self.bank.create_draft(self.sid, payment["counterparty"], payment["amount"],
                                      payment["purpose"], source_id=payment["id"], **kwargs)

    def test_seed_and_forecast_at_month_end(self):
        with patch("bank._today", return_value=date(2028, 2, 29)):
            snapshot = self.bank.snapshot(self.sid)
            self.assertEqual(snapshot["balance"], 300000)
            self.assertEqual(sum(p["amount"] for p in snapshot["scheduled"]), 220000)
            self.assertTrue(all(p["date"] == "2028-02-29" for p in snapshot["scheduled"]))
            last = self.bank.search(self.sid, "ЛИНИЯ", start="2028-02-27", end="2028-02-27")
            self.assertEqual([p["amount"] for p in last], [48000])
            self.assertEqual(self.bank.search(self.sid, "unknown"), [])

    def test_confirmation_is_atomic_across_connections_and_persists(self):
        other = Bank(self.path)
        self.addCleanup(other.close)
        draft = self.repeat()
        self.assertEqual(self.bank.snapshot(self.sid)["balance"], 300000)
        with ThreadPoolExecutor() as pool:
            confirmed = list(pool.map(lambda bank: bank.decide(self.sid, draft["id"], True), [self.bank, other]))
        self.assertTrue(all(d["status"] == "confirmed" for d in confirmed))
        snapshot = other.snapshot(self.sid)
        self.assertEqual(snapshot["balance"], 252000)
        self.assertIsNone(snapshot["draft"])
        self.assertEqual(len(snapshot["transactions"]), 7)
        self.assertEqual(other.audit(self.sid)[1]["details"]["confirmed_by"], "user")
        self.assertEqual(sum(row["event"] == "payment.executed" for row in other.audit(self.sid)), 1)

    def test_cancellation_and_session_isolation(self):
        draft = self.repeat()
        for decision in (True, False):
            with self.assertRaises(BankError):
                self.bank.decide("customer-B", draft["id"], decision)
        for _ in range(2):
            self.assertEqual(self.bank.decide(self.sid, draft["id"], False)["status"], "cancelled")
        with self.assertRaises(BankError):
            self.bank.decide(self.sid, draft["id"], True)
        self.assertEqual(self.bank.snapshot(self.sid)["balance"], 300000)
        self.assertEqual(self.bank.audit("customer-B"), [])

    def test_replay_draft_request_after_confirmation(self):
        draft = self.repeat(request_id="first")
        self.bank.decide(self.sid, draft["id"], True)
        result = self.bank.create_draft(self.sid, draft["counterparty"], draft["amount"], draft["purpose"],
                                        source_id=draft["source_id"], request_id="first")
        self.assertEqual(result["id"], draft["id"])
        self.assertEqual(result["status"], "confirmed")
        with self.assertRaises(BankError):
            self.bank.create_draft(self.sid, "Форма", 200, "Иное", request_id="first")
        self.assertIsNone(self.bank.snapshot(self.sid)["draft"])

    def test_insufficient_funds_and_replaced_draft(self):
        draft = self.repeat()
        bigger = self.bank.create_draft(self.sid, "Форма", 300001, "Оплата")
        with self.assertRaises(BankError):
            self.bank.decide(self.sid, draft["id"], True)
        with self.assertRaisesRegex(BankError, "Недостаточно"):
            self.bank.decide(self.sid, bigger["id"], True)
        self.assertEqual(self.bank.snapshot(self.sid)["draft"]["status"], "pending")
        self.assertEqual(self.bank.snapshot(self.sid)["balance"], 300000)

    def test_rejects_bad_dates_amounts_and_nonboolean_decisions(self):
        for amount in (True, -100, 1.5, 0):
            with self.assertRaises(BankError):
                self.bank.create_draft(self.sid, "Маяк", amount, "Оплата")
        with self.assertRaises(BankError):
            self.bank.search(self.sid, start="ошибка")
        draft = self.repeat()
        for answer in (None, "да", 1):
            with self.assertRaises(BankError):
                self.bank.decide(self.sid, draft["id"], answer)
        self.assertEqual(self.bank.snapshot(self.sid)["balance"], 300000)
