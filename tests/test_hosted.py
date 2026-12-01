import json
import os
import threading
import unittest
from contextlib import contextmanager
from http.client import HTTPConnection
from http.server import ThreadingHTTPServer
from unittest.mock import patch

from api.index import handler
from blob_sessions import BlobSessionError


class MemoryBlobs:
    def __init__(self):
        self.snapshots = {}
        self.conflict = False

    def load(self, sid, directory):
        if sid not in self.snapshots:
            return None
        etag, files = self.snapshots[sid]
        for name, data in files.items():
            (directory / name).write_bytes(data)
        return etag

    def save(self, sid, directory, etag):
        previous, _ = self.snapshots.get(sid, (None, {}))
        if self.conflict or etag != previous:
            raise BlobSessionError("Сессия изменилась. Обновите состояние.", 409)
        files = {path.name: path.read_bytes() for path in directory.glob("*.sqlite3")}
        assert len(files) == 3 and not list(directory.glob("*-wal"))
        self.snapshots[sid] = str(int(previous or 0) + 1), files


@contextmanager
def worker():
    with ThreadingHTTPServer(("127.0.0.1", 0), handler) as server:
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": .01})
        thread.start()
        try:
            yield server.server_address
        finally:
            server.shutdown()
            thread.join()


def request(address, route, payload=None, cookie=None):
    headers = {"Content-Type": "application/json"}
    if cookie:
        headers["Cookie"] = cookie
    with_connection = HTTPConnection(*address, timeout=5)
    try:
        with_connection.request(
            "GET" if payload is None else "POST", route,
            body=json.dumps(payload).encode() if payload is not None else None, headers=headers,
        )
        response = with_connection.getresponse()
        data = response.read()
        media = response.headers.get_content_type()
        return response.status, response.headers, json.loads(data) if media == "application/json" else data
    finally:
        with_connection.close()


class TestHosted(unittest.TestCase):
    def setUp(self):
        env = patch.dict(os.environ, {"OPENROUTER_API_KEY": "", "EMBED_PARENT_ORIGINS": "https://bank.example"})
        env.start()
        self.addCleanup(env.stop)
        self.blobs = MemoryBlobs()
        factory = patch("api.index.BlobSessions", return_value=self.blobs)
        factory.start()
        self.addCleanup(factory.stop)

    @patch.dict(os.environ, {"OPENROUTER_API_KEY": "test-key"})
    @patch("dialogue.run_turn", side_effect=[
        {"role": "assistant", "content": None, "tool_calls": [{
            "id": "balance", "type": "function", "function": {"name": "get_account", "arguments": "{}"},
        }]},
        {"role": "assistant", "content": "На счёте 3 000 BYN."},
        {"role": "assistant", "content": "Чем помочь?"},
    ])
    def test_signed_document_and_conversation_survive_cold_start(self, model):
        with worker() as initial:
            status, headers, state = request(initial, "/api/index?route=/api/state")
            self.assertEqual(status, 200)
            session = headers["Set-Cookie"].split(";", 1)[0]
            self.assertIn("HttpOnly", headers["Set-Cookie"])
            doc = state["documents"][0]
            status, _, state = request(initial, "/api/index?route=/api/sign", {
                "id": doc["id"], "revision": doc["revision"], "confirm": True,
            }, session)
            self.assertEqual(status, 200)
            self.assertEqual(state["documents"][0]["status"], "signed")
            status, _, chat = request(initial, "/api/chat", {"message": "Какой баланс?"}, session)
            self.assertEqual(status, 200)
            self.assertEqual(chat["messages"][-1]["text"], "На счёте 3 000 BYN.")
            self.assertEqual(chat["messages"][-1]["engine"], "openrouter")
            tool_result = model.call_args.args[0][-1]
            self.assertEqual(tool_result["tool_call_id"], "balance")
            self.assertEqual(chat["balance"], 300000)
            self.assertEqual(json.loads(tool_result["content"])["balance"], "3000.00 BYN")
            self.assertNotIn("300000", tool_result["content"])
        with worker() as restarted:
            status, headers, recovered = request(restarted, "/api/state", cookie=session)
            self.assertEqual(status, 200)
            self.assertIsNone(headers.get("Set-Cookie"))
            self.assertEqual(recovered, chat)
            self.blobs.conflict = True
            status, _, error = request(restarted, "/api/chat", {"message": "Привет"}, session)
            self.assertEqual(status, 409)
            self.assertIn("Обновите", error["error"])
            self.assertEqual(model.call_count, 3)
            self.assertEqual(request(restarted, "/api/state", cookie=session)[2], recovered)

    def test_html_embedding_policy_and_expired_cookie(self):
        expired = "saldo_session=" + "a" * 43
        with worker() as address:
            for path in ("/", "/embed", "/api/index?route=/embed"):
                status, headers, html = request(address, path)
                self.assertEqual(status, 200)
                self.assertIn("frame-ancestors 'self' https://bank.example", headers["Content-Security-Policy"])
                self.assertIn(b"<!doctype html>", html.lower())
            self.assertEqual(self.blobs.snapshots, {})
            self.assertEqual(request(address, "/api/chat", {"message": "Привет"}, expired)[0], 401)
            status, headers, _ = request(address, "/api/state", cookie=expired)
            self.assertEqual(status, 200)
            self.assertNotEqual(headers["Set-Cookie"].split(";", 1)[0], expired)
