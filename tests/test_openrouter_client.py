import io
import json
import unittest
from pathlib import Path
from unittest.mock import patch
from urllib.error import HTTPError, URLError

from openrouter_client import OpenRouterError, complete, run_turn


class OpenRouterTests(unittest.TestCase):
    def setUp(self):
        env = patch.dict("os.environ", {"OPENROUTER_API_KEY": "test-key"}, clear=True)
        env.start()
        self.addCleanup(env.stop)
        network = patch("openrouter_client._client.open")
        self.open = network.start()
        self.addCleanup(network.stop)
        self.messages = [{"role": "user", "content": "Проверка"}]
        self.tools = [{"type": "function", "function": {"name": "lookup", "parameters": {
            "type": "object", "properties": {"query": {"type": "string"}}
        }}}]

    def respond(self, obj):
        self.open.return_value = io.BytesIO(json.dumps(obj).encode())

    def test_sends_server_key_and_messages(self):
        self.respond({"choices": [{"message": {"role": "assistant", "content": " Ответ "}}]})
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

    def test_vercel_key_alias_is_used_for_requests_and_readiness(self):
        from openrouter_client import is_configured
        with patch.dict("os.environ", {"OPEN_ROUTER_API_KEY": "alias-test-key"}, clear=True):
            self.assertTrue(is_configured())
            self.respond({"choices": [{"message": {"role": "assistant", "content": "OK"}}]})
            complete(self.messages)
            self.assertEqual(self.open.call_args.args[0].get_header("Authorization"), "Bearer alias-test-key")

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

    def test_selects_configured_model_and_accepts_env_override(self):
        config = Path(__file__).resolve().parents[1] / "config/openrouter.json"
        default = json.loads(config.read_text())["model"]
        for value, expected in (("", default), ("test/model", "test/model")):
            with self.subTest(value=value), patch.dict("os.environ", {"OPENROUTER_MODEL": value}):
                self.respond({"choices": [{"message": {"role": "assistant", "content": "ОК"}}]})
                complete(self.messages)
                self.assertEqual(json.loads(self.open.call_args.args[0].data)["model"], expected)

    def test_tool_request_then_final_text(self):
        call = {"id": "test-call", "type": "function",
                "function": {"name": "lookup", "arguments": '{"query":"платёж"}'}}
        assistant = {"role": "assistant", "content": None, "tool_calls": [call]}
        self.respond({"choices": [{"message": assistant, "finish_reason": "tool_calls"}]})
        answer = run_turn(self.messages, self.tools)
        self.assertEqual(answer, assistant)
        body = json.loads(self.open.call_args.args[0].data)
        self.assertEqual(body["tools"], self.tools)
        self.assertEqual(body["tool_choice"], "auto")
        self.assertTrue(body["provider"]["require_parameters"])
        messages = [*self.messages, answer, {"role": "tool", "tool_call_id": "test-call", "content": "5"}]
        self.respond({"choices": [{"message": {"role": "assistant", "content": "Найдено 5"}}]})
        self.assertEqual(run_turn(messages, self.tools)["content"], "Найдено 5")
        self.assertEqual(json.loads(self.open.call_args.args[0].data)["messages"], messages)

    def test_rejects_malformed_and_ambiguous_tool_calls(self):
        valid = {"id": "c", "type": "function", "function": {"name": "lookup", "arguments": "{}"}}
        for calls in (None, {}, [valid, valid], [dict(valid, id="")], [dict(valid, type="plugin")],
                      [dict(valid, function={"name": "lookup", "arguments": "[1]"})]):
            with self.subTest(calls=calls):
                self.respond({"choices": [{"message": {"role": "assistant", "content": None,
                                                       "tool_calls": calls}}]})
                with self.assertRaises(OpenRouterError):
                    run_turn(self.messages, self.tools)

    def test_errors_in_successful_http_response(self):
        for response, code in (
            ({"error": {"code": 429, "message": "provider details"}}, 429),
            ({"choices": [{"message": {"role": "user", "content": "ignored"}}]}, 502),
            ({"choices": [{"message": {"role": "assistant", "content": "partial"}, "finish_reason": "error"}]}, 502),
        ):
            with self.subTest(response=response):
                self.respond(response)
                with self.assertRaises(OpenRouterError) as ctx:
                    run_turn(self.messages, self.tools)
                self.assertEqual(ctx.exception.status_code, code)
                self.assertNotIn("provider details", str(ctx.exception))


if __name__ == "__main__":
    unittest.main()
