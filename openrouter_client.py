"""Server-side client for OpenRouter's non-streaming Chat Completions API."""

import json
import math
import os
from http.client import HTTPException
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.request import HTTPRedirectHandler, Request, build_opener


class OpenRouterError(Exception):
    def __init__(self, message: str, status_code: int = 502):
        super().__init__(message)
        self.status_code = status_code


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        # A redirect must never forward the server's bearer token.
        return None


_client = build_opener(_NoRedirect())
_CONFIG = Path(__file__).parent / "config" / "openrouter.json"
_TIMEOUT_ERROR = "OpenRouter не ответил вовремя. Повторите запрос."


def _model(override):
    value = override or os.getenv("OPENROUTER_MODEL", "").strip()
    if not value:
        try:
            value = json.loads(_CONFIG.read_text(encoding="utf-8"))["model"]
        except (OSError, ValueError, KeyError, TypeError) as exc:
            raise OpenRouterError("Проверьте конфигурацию модели OpenRouter на сервере.", 503) from exc
    if not isinstance(value, str) or not value.strip() or any(char.isspace() for char in value.strip()):
        raise OpenRouterError("Проверьте название модели OpenRouter на сервере.", 503)
    return value.strip()


def _provider_error(code):
    if code in (401, 403):
        return OpenRouterError("Проверьте ключ OpenRouter и доступ к модели.", 503)
    if code == 402:
        return OpenRouterError("На счёте OpenRouter недостаточно средств.", 503)
    if code == 404:
        return OpenRouterError("Выбранная модель или нужные ей инструменты недоступны на OpenRouter.", 503)
    if code == 429:
        return OpenRouterError("Достигнут лимит OpenRouter. Попробуйте позже.", 429)
    if code in (408, 504):
        return OpenRouterError(_TIMEOUT_ERROR, 504)
    if code == 503:
        return OpenRouterError("Провайдер модели временно недоступен. Попробуйте позже.", 503)
    return OpenRouterError("OpenRouter не смог обработать запрос.")


def _api_key():
    return (os.getenv("OPENROUTER_API_KEY", "").strip()
            or os.getenv("OPEN_ROUTER_API_KEY", "").strip())


def is_configured():
    return bool(_api_key())


def _call(messages, tools, model, timeout):
    key = _api_key()
    if not key:
        raise OpenRouterError("Для AI-функций задайте OPENROUTER_API_KEY на сервере.", 503)
    if not key.isascii() or any(not 33 <= ord(char) <= 126 for char in key):
        raise OpenRouterError("Проверьте формат ключа OpenRouter на сервере.", 503)
    if type(timeout) not in (int, float) or not math.isfinite(timeout) or timeout <= 0:
        raise ValueError("Таймаут OpenRouter должен быть положительным числом.")
    payload = {"model": _model(model), "messages": messages, "stream": False}
    if tools:
        payload.update(tools=tools, tool_choice="auto", provider={"require_parameters": True})
    request = Request(
        "https://openrouter.ai/api/v1/chat/completions",
        data=json.dumps(payload, ensure_ascii=False, allow_nan=False).encode("utf-8"),
        headers={"Authorization": f"Bearer {key}", "Content-Type": "application/json"},
    )
    try:
        with _client.open(request, timeout=timeout) as response:
            result = json.load(response)
    except HTTPError as exc:
        exc.close()
        raise _provider_error(exc.code) from exc
    except TimeoutError as exc:
        raise OpenRouterError(_TIMEOUT_ERROR, 504) from exc
    except URLError as exc:
        if isinstance(exc.reason, TimeoutError):
            raise OpenRouterError(_TIMEOUT_ERROR, 504) from exc
        raise OpenRouterError("Не удалось соединиться с OpenRouter.") from exc
    except (OSError, HTTPException) as exc:
        raise OpenRouterError("Соединение с OpenRouter прервалось.") from exc
    except (ValueError, RecursionError) as exc:
        raise OpenRouterError("OpenRouter вернул ответ в неизвестном формате.") from exc

    if isinstance(result, dict) and isinstance(result.get("error"), dict):
        raise _provider_error(result["error"].get("code"))
    try:
        choice = result["choices"][0]
        message = choice["message"]
    except (TypeError, KeyError, IndexError) as exc:
        raise OpenRouterError("В ответе OpenRouter отсутствует сообщение модели.") from exc
    if choice.get("finish_reason") == "length":
        raise OpenRouterError("Ответ модели превысил лимит длины. Сократите запрос.")
    if choice.get("finish_reason") in ("error", "content_filter"):
        raise OpenRouterError("Провайдер модели прервал генерацию ответа.")
    if not isinstance(message, dict) or message.get("role") != "assistant":
        raise OpenRouterError("OpenRouter вернул неожиданный тип сообщения.")
    return message


def run_turn(messages: list[dict], tools: list[dict], *, model: str | None = None,
             timeout: float = 20.0) -> dict:
    """Return one normalized assistant message for the next tool loop iteration."""
    message = _call(messages, tools, model, timeout)
    content = message.get("content")
    raw_calls = message.get("tool_calls", [])
    if content is not None and not isinstance(content, str):
        raise OpenRouterError("OpenRouter вернул сообщение в неизвестном формате.")
    if not isinstance(raw_calls, list):
        raise OpenRouterError("OpenRouter вернул некорректный список инструментов.")
    reply = {"role": "assistant", "content": content.strip() if content else None}
    if not raw_calls:
        if not reply["content"]:
            raise OpenRouterError("OpenRouter вернул пустой ответ модели.")
        return reply
    if not tools:
        raise OpenRouterError("Модель запросила недоступные инструменты.")

    calls = []
    ids = set()
    for call in raw_calls:
        try:
            call_id = call["id"]
            function = call["function"]
            name, arguments = function["name"], function["arguments"]
            if (call["type"] != "function" or not isinstance(call_id, str) or not call_id.strip()
                    or call_id in ids or not isinstance(name, str) or not name.strip()
                    or not isinstance(arguments, str) or not isinstance(json.loads(arguments), dict)):
                raise ValueError
        except (KeyError, TypeError, ValueError, RecursionError) as exc:
            raise OpenRouterError("OpenRouter вернул некорректный вызов инструмента.") from exc
        ids.add(call_id)
        calls.append({"id": call_id, "type": "function", "function": {"name": name, "arguments": arguments}})
    reply["tool_calls"] = calls
    return reply


def complete(messages: list[dict], *, model: str | None = None, timeout: float = 60.0) -> str:
    """Return assistant text from a turn without tools."""
    return run_turn(messages, [], model=model, timeout=timeout)["content"]
