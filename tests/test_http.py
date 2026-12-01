import io
import json
import os
import tempfile
import threading
import unittest
from decimal import Decimal
from http.cookiejar import CookieJar
from pathlib import Path
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import HTTPCookieProcessor, Request, build_opener

from server import create_server


class Client:
    def __init__(self, base):
        self.base = base
        self.cookies = CookieJar()
        self.http = build_opener(HTTPCookieProcessor(self.cookies))

    def request(self, route, payload=None):
        data = None if payload is None else json.dumps(payload, ensure_ascii=False).encode("utf-8")
        request = Request(self.base + "/api/" + route, data=data,
                          headers={"Content-Type": "application/json"})
        try:
            response = self.http.open(request, timeout=5)
        except HTTPError as err:
            response = err
        with response:
            return response.status, json.load(response)


class TestDemoHTTP(unittest.TestCase):
    def setUp(self):
        env = patch.dict(os.environ, {"OPENROUTER_API_KEY": "", "OPEN_ROUTER_API_KEY": ""})
        env.start()
        self.addCleanup(env.stop)
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        server = create_server("127.0.0.1", 0, Path(directory.name))
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True)
        thread.start()
        self.addCleanup(thread.join, 2)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        self.base = "http://127.0.0.1:" + str(server.server_port)
        self.alice = Client(self.base)
        self.bob = Client(self.base)
        self.initial = self.state(self.alice)
        self.assertTrue(list(self.alice.cookies))
        self.state(self.bob)

    def state(self, client, route="state", payload=None):
        status, body = client.request(route, payload)
        self.assertEqual(status, 200, body)
        return body

    def rejected(self, client, route, payload):
        status, body = client.request(route, payload)
        self.assertTrue(400 <= status < 500, (status, body))
        self.assertIsInstance(body["error"], str)
        self.assertTrue(body["error"])

    def chat(self, text, **fields):
        return self.state(self.alice, "chat", {"message": text, **fields})

    def model_chat(self, text, tool_calls, final_text, *, previous_answer=None):
        """Script only OpenRouter's wire responses. Use the real HTTP app and bank."""
        responses = []
        for index, (name, arguments) in enumerate(tool_calls):
            responses.append({"role": "assistant", "content": None, "tool_calls": [{
                "id": f"call_{index}", "type": "function",
                "function": {"name": name, "arguments": json.dumps(arguments, ensure_ascii=False)},
            }]})
        responses.append({"role": "assistant", "content": final_text})
        wire = []
        for message in responses:
            reason = "tool_calls" if "tool_calls" in message else "stop"
            envelope = {"choices": [{"message": message, "finish_reason": reason}]}
            wire.append(io.BytesIO(json.dumps(envelope).encode()))
        with patch.dict(os.environ, {"OPENROUTER_API_KEY": "test-key"}), patch(
            "openrouter_client._client.open", side_effect=wire
        ) as transport:
            result = self.chat(text)
        self.assertEqual(transport.call_count, len(responses))
        requests = [json.loads(call.args[0].data) for call in transport.call_args_list]
        self.assertEqual(requests[0]["messages"][-1], {"role": "user", "content": text})
        if previous_answer:
            self.assertIn({"role": "assistant", "content": previous_answer}, requests[0]["messages"])
        available = {schema["function"]["name"] for schema in requests[0]["tools"]}
        tool_results = []
        for index, (name, _) in enumerate(tool_calls):
            self.assertIn(name, available)
            message = requests[index + 1]["messages"][-1]
            self.assertEqual((message["role"], message["tool_call_id"]), ("tool", f"call_{index}"))
            tool_results.append(json.loads(message["content"]))
        self.assertEqual(result["messages"][-1]["text"], final_text)
        self.assertEqual(result["messages"][-1]["engine"], "openrouter")
        return result, tool_results

    def assert_forecast_matches_bank(self, forecast, state):
        currency = state["currency"]
        scheduled = sum(item["amount"] for item in state["scheduled"])
        expected = {"balance": state["balance"], "scheduled": scheduled, "remaining": state["balance"] - scheduled}
        for field, minor in expected.items():
            self.assertEqual(forecast[field], f"{Decimal(minor) / 100:.2f} {currency}")
        self.assertEqual(
            forecast["items"],
            [{**item, "amount": f"{Decimal(item['amount']) / 100:.2f} {currency}"} for item in state["scheduled"]],
        )
        wire_text = json.dumps(forecast)
        for minor in {*expected.values(), *(item["amount"] for item in state["scheduled"])}:
            self.assertNotRegex(wire_text, rf"(?<![\w.]){minor}(?![\w.])")

    def test_forecast_find_repeat_then_confirm_displayed_draft(self):
        forecast, (before,) = self.model_chat(
            "Как выглядит перспектива ликвидности?", [("get_forecast", {})],
            "С учётом известных списаний останется 800 BYN.",
        )
        self.assert_forecast_matches_bank(before, self.initial)
        self.assertEqual(before["remaining"], "800.00 BYN")
        self.assertTrue(any(event["event"] == "forecast.calculated" and event["details"]["remaining"] == 80000
                            for event in forecast["audit"]))
        self.model_chat("Найди последний платёж поставщику", [], "Какому поставщику?")
        found, (search,) = self.model_chat(
            "Линия", [("search_payments", {"counterparty": "Линия"})],
            "Последний платёж поставщику Линия — 480 BYN.", previous_answer="Какому поставщику?",
        )
        tx = search["transaction"]
        bank_tx = next(row for row in self.initial["transactions"] if row["id"] == tx["id"])
        self.assertEqual((bank_tx["amount"], bank_tx["counterparty"]), (48000, "Линия"))
        self.assertEqual(tx, {**bank_tx, "amount": "480.00 BYN"})
        self.assertEqual(found["messages"][-1]["transaction"], bank_tx)
        self.assertIn("API поиска операций", found["messages"][-1]["source"])

        quoted, (repeat,) = self.model_chat(
            "Повтори его", [("prepare_repeat", {"source_id": tx["id"]})],
            "Проверьте реквизиты черновика для повторного платежа на 480 BYN.",
        )
        self.assertEqual((repeat["source_id"], repeat["amount"]), (tx["id"], "480.00 BYN"))
        draft = quoted["draft"]
        self.assertEqual((draft["amount"], draft["counterparty"], draft["status"]), (48000, "Линия", "pending"))
        self.assertIn(draft["source_id"], [tx["id"] for tx in self.initial["transactions"]])
        self.assertEqual(quoted["balance"], self.initial["balance"])
        _, (account,) = self.model_chat(
            "Какой черновик открыт?", [("get_account", {})], "Ожидает подтверждения платёж на 480 BYN.",
        )
        self.assertEqual(account["draft"], {**draft, "amount": "480.00 BYN"})
        self.assertEqual(account["balance"], "3000.00 BYN")
        self.assertEqual(self.chat("да")["balance"], 300000)
        self.assertEqual(self.chat("да", displayed_draft_id="stale")["balance"], 300000)
        self.rejected(self.bob, "decision", {"draft_id": draft["id"], "confirm": True})
        self.rejected(self.alice, "decision", {"draft_id": draft["id"], "confirm": "yes"})
        done = self.chat("да", displayed_draft_id=draft["id"])
        self.assertEqual(done["balance"], 252000)
        self.assertIsNone(done["draft"])
        self.assertEqual(len(done["transactions"]), len(self.initial["transactions"]) + 1)
        replay = self.state(self.alice, "decision", {"draft_id": draft["id"], "confirm": True})
        self.assertEqual(replay["balance"], 252000)
        self.assertEqual(sum(event["event"] == "payment.executed" for event in replay["audit"]), 1)
        self.assertEqual(self.state(self.bob)["balance"], 300000)
        self.assertNotEqual(self.state(self.bob)["messages"], replay["messages"])

        _, (after,) = self.model_chat(
            "А теперь сколько останется?", [("get_forecast", {})], "После известных списаний останется 320 BYN.",
        )
        self.assert_forecast_matches_bank(after, done)
        self.assertEqual(after["remaining"], "320.00 BYN")
        _, (statement,) = self.model_chat(
            "Покажи выписку", [("get_statement", {})], "Вот операции по счёту.",
        )
        expected_rows = [
            {**row, "amount": f"{Decimal(row['amount']) / 100:.2f} BYN"} for row in done["transactions"]
        ]
        self.assertEqual(statement["transactions"], expected_rows)
        for side in ("in", "out"):
            minor = sum(row["amount"] for row in done["transactions"] if row["direction"] == side)
            self.assertEqual(statement["totals"][side], f"{Decimal(minor) / 100:.2f} BYN")

    def test_cancellation_and_no_reply(self):
        tx = next(row for row in self.initial["transactions"] if row["counterparty"] == "Линия")
        quoted, (search, repeat) = self.model_chat(
            "Повтори последний платёж Линии",
            [("search_payments", {"counterparty": "Линия"}), ("prepare_repeat", {"source_id": tx["id"]})],
            "Проверьте черновик повторного платежа.",
        )
        self.assertEqual(search["transaction"]["id"], repeat["source_id"])
        draft = quoted["draft"]
        untouched = self.state(self.alice)
        self.assertEqual(untouched["balance"], 300000)
        self.assertEqual(untouched["draft"]["id"], draft["id"])
        cancelled = self.state(self.alice, "decision", {"draft_id": draft["id"], "confirm": False})
        self.assertEqual(cancelled["balance"], 300000)
        self.assertIsNone(cancelled["draft"])
        self.rejected(self.alice, "decision", {"draft_id": draft["id"], "confirm": True})
        state, (preview,) = self.model_chat(
            "Переведи 5,37 BYN Маяку",
            [("prepare_payment", {"counterparty": "Маяк", "amount_major": "5.37", "currency": "BYN",
                                   "purpose": "Перевод контрагенту"})],
            "Черновик готов. Проверьте сумму 5,37 BYN и получателя.",
        )
        self.assertEqual(preview["amount"], "5.37 BYN")
        new_draft = state["draft"]
        self.assertEqual(new_draft["amount"], 537)
        result = self.state(self.alice, "decision", {"draft_id": new_draft["id"], "confirm": True})
        self.assertEqual(result["balance"], 299463)
        self.assertEqual(result["transactions"][0]["amount"], 537)

    def test_only_confirmed_current_document_is_signed_in_its_session(self):
        doc = self.initial["documents"][0]
        request = {"id": doc["id"], "revision": doc["revision"]}
        self.rejected(self.alice, "sign", request)
        self.rejected(self.alice, "sign", {**request, "confirm": "true"})
        self.rejected(self.alice, "sign", {**request, "confirm": False})
        self.rejected(self.alice, "sign", {**request, "confirm": True, "revision": "stale"})
        self.rejected(self.bob, "sign", {**request, "confirm": True})
        self.assertEqual(self.state(self.alice)["documents"][0]["status"], "pending")
        result = self.state(self.alice, "sign", {**request, "confirm": True})
        signed = result["documents"][0]
        self.assertEqual(signed["status"], "signed")
        self.assertEqual(signed["receipt"]["revision"], request["revision"])
        replay = self.state(self.alice, "sign", {**request, "confirm": True})
        self.assertEqual(replay["documents"][0]["receipt"], signed["receipt"])
        self.assertEqual(self.state(self.bob)["documents"][0]["status"], "pending")
        _, (listed,) = self.model_chat(
            "Подписан ли акт?", [("list_documents", {})], "Акт уже подписан в учебной среде.",
        )
        record = next(row for row in listed["documents"] if row["id"] == doc["id"])
        self.assertEqual((record["status"], record["signed_at"]), (signed["status"], signed["signed_at"]))

    def test_chat_without_key_reports_unavailable_and_cannot_create_a_payment(self):
        self.assertFalse(self.initial["llm"])
        with patch("openrouter_client._client.open") as transport:
            for text in ("Найди последний платёж", "Переведи 5 BYN Маяку"):
                state = self.chat(text)
                reply = state["messages"][-1]
                self.assertEqual(reply["engine"], "unavailable")
                self.assertIn("OPENROUTER_API_KEY", reply["text"])
                self.assertIsNone(state["draft"])
                self.assertEqual(state["balance"], self.initial["balance"])
                self.assertEqual(state["transactions"], self.initial["transactions"])
        transport.assert_not_called()
