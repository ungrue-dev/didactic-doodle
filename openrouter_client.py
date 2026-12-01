"""Server-side client for OpenRouter's non-streaming Chat Completions API."""

import json
import os
from http.client import HTTPException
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
_default_model = "openai/gpt-4o-mini"


def complete(
    messages: list[dict[str, str]], *, model: str | None = None, timeout: float = 60.0
) -> str:
    """Return assistant text or raise OpenRouterError with a user-facing message."""
    api_key = os.getenv("OPENROUTER_API_KEY", "").strip()
    if not api_key:
        raise OpenRouterError("Для AI-функций задайте OPENROUTER_API_KEY на сервере.", 503)
    chosen_model = model or os.getenv("OPENROUTER_MODEL", "").strip() or _default_model
    data = json.dumps(
        {"model": chosen_model, "messages": messages, "stream": False},
        ensure_ascii=False,
    ).encode("utf-8")
    request = Request(
        "https://openrouter.ai/api/v1/chat/completions",
        data=data,
        headers={"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"},
    )
    try:
        with _client.open(request, timeout=timeout) as response:
            result = json.load(response)
    except HTTPError as exc:
        exc.close()
        if exc.code in (401, 403):
            raise OpenRouterError("Проверьте ключ OpenRouter и доступ к модели.", 503) from exc
        if exc.code == 402:
            raise OpenRouterError("На счёте OpenRouter недостаточно средств.", 503) from exc
        if exc.code == 429:
            raise OpenRouterError("Достигнут лимит OpenRouter. Попробуйте позже.", 429) from exc
        if exc.code in (408, 504):
            raise OpenRouterError("OpenRouter не ответил вовремя. Повторите запрос.", 504) from exc
        raise OpenRouterError(f"OpenRouter вернул ошибку HTTP {exc.code}.") from exc
    except TimeoutError as exc:
        raise OpenRouterError("OpenRouter не ответил вовремя. Повторите запрос.", 504) from exc
    except URLError as exc:
        if isinstance(exc.reason, TimeoutError):
            raise OpenRouterError("OpenRouter не ответил вовремя. Повторите запрос.", 504) from exc
        raise OpenRouterError("Не удалось соединиться с OpenRouter.") from exc
    except (OSError, HTTPException) as exc:
        raise OpenRouterError("Соединение с OpenRouter прервалось.") from exc
    except (ValueError, UnicodeError) as exc:
        raise OpenRouterError("OpenRouter вернул ответ в неизвестном формате.") from exc

    try:
        choice = result["choices"][0]
        content = choice["message"]["content"]
    except (TypeError, KeyError, IndexError) as exc:
        raise OpenRouterError("В ответе OpenRouter отсутствует сообщение модели.") from exc
    if choice.get("finish_reason") == "length":
        raise OpenRouterError("Ответ модели превысил лимит длины. Сократите запрос.")
    if not isinstance(content, str) or not content.strip():
        raise OpenRouterError("OpenRouter вернул пустой ответ модели.")
    return content.strip()
