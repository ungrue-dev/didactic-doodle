import io
import json
import unittest
from unittest.mock import patch
from urllib.error import HTTPError, URLError

from openrouter_client import OpenRouterError, complete


class OpenRouterTests(unittest.TestCase):
    def setUp(self):
        env = patch.dict("os.environ", {"OPENROUTER_API_KEY": "test-key"}, clear=True)
        env.start()
        self.addCleanup(env.stop)
        network = patch("openrouter_client._client.open")
        self.open = network.start()
        self.addCleanup(network.stop)
        self.messages = [{"role": "user", "content": "Проверка"}]

    def respond(self, obj):
        self.open.return_value = io.BytesIO(json.dumps(obj).encode())

    def test_sends_server_key_and_messages(self):
        self.respond({"choices": [{"message": {"content": " Ответ "}}]})
        self.assertEqual(complete(self.messages, model="test/model", timeout=5), "Ответ")
        request = self.open.call_args.args[0]
        self.assertEqual(request.full_url, "https://openrouter.ai/api/v1/chat/completions")
        self.assertEqual(request.get_method(), "POST")
        self.assertEqual(request.get_header("Authorization"), "Bearer test-key")
        self.assertEqual(json.loads(request.data), {
            "model": "test/model", "messages": self.messages, "stream": False
        })
        self.assertEqual(self.open.call_args.kwargs["timeout"], 5)

    def test_missing_key(self):
        with patch.dict("os.environ", {}, clear=True), self.assertRaises(OpenRouterError) as ctx:
            complete(self.messages)
        self.assertEqual(ctx.exception.status_code, 503)
        self.open.assert_not_called()

    def test_upstream_errors_hide_response_body(self):
        for status, expected in ((401, 503), (402, 503), (429, 429), (504, 504), (500, 502)):
            with self.subTest(status=status):
                self.open.side_effect = HTTPError("", status, "private", {}, io.BytesIO(b"private"))
                with self.assertRaises(OpenRouterError) as ctx:
                    complete(self.messages)
                self.assertEqual(ctx.exception.status_code, expected)
                self.assertNotIn("private", str(ctx.exception))

    def test_timeouts(self):
        for err in (TimeoutError(), URLError(TimeoutError())):
            self.open.side_effect = err
            with self.assertRaises(OpenRouterError) as ctx:
                complete(self.messages)
            self.assertEqual(ctx.exception.status_code, 504)

    def test_incomplete_or_invalid_content(self):
        for obj in ({}, {"choices": []}, {"choices": [{"message": {"content": None}}]},
                    {"choices": [{"finish_reason": "length", "message": {"content": "часть"}}]}):
            with self.subTest(obj=obj):
                self.respond(obj)
                with self.assertRaises(OpenRouterError):
                    complete(self.messages)

    def test_invalid_json(self):
        self.open.return_value = io.BytesIO(b"invalid")
        with self.assertRaises(OpenRouterError):
            complete(self.messages)


if __name__ == "__main__":
    unittest.main()
