import json
import os
import tempfile
import threading
import unittest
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
        env = patch.dict(os.environ, {"OPENROUTER_API_KEY": ""})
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

    def test_forecast_find_repeat_then_confirm_displayed_draft(self):
        forecast = self.chat("Хватит ли денег до конца месяца?")
        self.assertTrue(any(event["event"] == "forecast.calculated" and event["details"]["remaining"] == 80000
                            for event in forecast["audit"]))
        self.chat("Найди последний платёж поставщику")
        found = self.chat("Линия")
        self.assertIn("480 BYN", json.dumps(found["messages"][-1], ensure_ascii=False))
        self.assertIn("API поиска операций", json.dumps(found["messages"][-1], ensure_ascii=False))

        quoted = self.chat("Повтори его")
        draft = quoted["draft"]
        self.assertEqual((draft["amount"], draft["counterparty"], draft["status"]), (48000, "Линия", "pending"))
        self.assertIn(draft["source_id"], [tx["id"] for tx in self.initial["transactions"]])
        self.assertEqual(quoted["balance"], self.initial["balance"])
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

    def test_cancellation_and_no_reply(self):
        draft = self.chat("Повтори последний платёж Линии")["draft"]
        untouched = self.state(self.alice)
        self.assertEqual(untouched["balance"], 300000)
        self.assertEqual(untouched["draft"]["id"], draft["id"])
        cancelled = self.state(self.alice, "decision", {"draft_id": draft["id"], "confirm": False})
        self.assertEqual(cancelled["balance"], 300000)
        self.assertIsNone(cancelled["draft"])
        self.rejected(self.alice, "decision", {"draft_id": draft["id"], "confirm": True})
        new_draft = self.chat("Переведи 5 BYN Маяку")["draft"]
        result = self.state(self.alice, "decision", {"draft_id": new_draft["id"], "confirm": True})
        self.assertEqual(result["balance"], 299500)
        self.assertEqual(result["transactions"][0]["amount"], 500)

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

    def test_openrouter_classifies_an_unfamiliar_phrase_via_http(self):
        response = json.dumps({"intent": "forecast", "counterparty": None, "start": None, "end": None})
        with patch.dict(os.environ, {"OPENROUTER_API_KEY": "test-key"}), patch("dialogue.complete", return_value=response) as llm:
            state = self.chat("Как выглядит перспектива ликвидности?")
        llm.assert_called_once()
        intent = next(event for event in state["audit"] if event["event"] == "intent")
        self.assertEqual(intent["details"]["engine"], "openrouter")
        self.assertIn("800 BYN", json.dumps(state["messages"][-1], ensure_ascii=False))
        self.assertEqual(state["balance"], 300000)
