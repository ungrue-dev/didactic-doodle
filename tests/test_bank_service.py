import json
import unittest
from http.client import HTTPConnection
from unittest.mock import patch

from bank import Bank, BankError
from bank_service import open_bank_service


class BankServiceTests(unittest.TestCase):
    def setUp(self):
        self.bank = Bank(":memory:")
        self.addCleanup(self.bank.close)
        self.service = open_bank_service(self.bank)
        self.addCleanup(self.service.close)
        self.client = self.service.client

    def test_account_payment_and_audit_over_http(self):
        balance = self.client.snapshot("s")["balance"]
        row = self.client.search("s", "Линия")[0]
        draft = self.client.create_draft("s", row["counterparty"], row["amount"], row["purpose"],
                                        source_id=row["id"], request_id="repeat-1")
        self.assertEqual(self.client.snapshot("s")["balance"], balance)
        self.assertEqual(self.client.decide("s", draft["id"], True)["status"], "confirmed")
        self.assertEqual(self.client.snapshot("s")["balance"], balance - row["amount"])
        self.assertIsNone(self.client.record("s", "checked", {"currency": "BYN"}))
        events = self.client.audit("s")
        self.assertEqual(events[0]["event"], "checked")
        self.assertTrue(any(event["event"] == "payment.executed" for event in events))
        self.assertEqual(self.client.audit("other"), [])

    def test_client_surfaces_bank_rejection(self):
        with self.assertRaisesRegex(BankError, "Черновик недоступен") as ctx:
            self.client.decide("s", "missing", False)
        self.assertEqual(ctx.exception.status_code, 422)

    def test_server_returns_generic_500_without_internal_error_message(self):
        with patch.object(self.bank, "snapshot", side_effect=RuntimeError("internal detail")):
            with self.assertRaisesRegex(BankError, "Повторите попытку позже") as ctx:
                self.client.snapshot("s")
        self.assertEqual(ctx.exception.status_code, 500)
        self.assertNotIn("internal detail", str(ctx.exception))

    def test_connection_failure_maps_to_retry_message(self):
        self.service.close()
        with self.assertRaisesRegex(BankError, "Повторите попытку позже") as ctx:
            self.client.snapshot("s")
        self.assertEqual(ctx.exception.status_code, 503)

    def test_authenticated_loopback_only(self):
        host, port = self.client._address
        self.assertEqual(host, "127.0.0.1")
        conn = HTTPConnection(host, port, timeout=2)
        self.addCleanup(conn.close)
        conn.request("POST", "/v1/accounts/snapshot", json.dumps({"sid": "s"}))
        self.assertEqual(conn.getresponse().status, 401)

    def test_bad_field_type_returns_400(self):
        with self.assertRaises(BankError) as ctx:
            self.client.search("s", ["Линия"])
        self.assertEqual(ctx.exception.status_code, 400)


if __name__ == "__main__":
    unittest.main()
