"""Loopback HTTP boundary between the assistant and the simulated bank."""

import hmac
import json
import secrets
from http.client import HTTPConnection, HTTPException
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread

from bank import BankError


_RETRY = "Банковский сервис временно недоступен. Повторите попытку позже."
_ROUTES = {
    "/v1/accounts/snapshot": ("snapshot", (), ()),
    "/v1/transactions/search": ("search", (), ("counterparty", "start", "end")),
    "/v1/payment-drafts/create": ("create_draft", ("counterparty", "amount", "purpose"),
                                  ("source_id", "request_id")),
    "/v1/payment-drafts/decide": ("decide", ("draft_id", "confirm"), ()),
    "/v1/audit/record": ("record", ("event", "details"), ()),
    "/v1/audit/list": ("audit", (), ()),
}


class BankAPIError(BankError):
    def __init__(self, message, status_code):
        super().__init__(message)
        self.status_code = status_code


class _Handler(BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        pass

    def do_POST(self):
        token = self.headers.get("Authorization", "").encode("latin-1")
        if not hmac.compare_digest(token, self.server.authorization):
            return self._reply(401, {"error": "Ошибка авторизации банковского сервиса."})
        route = _ROUTES.get(self.path)
        if route is None:
            return self._reply(404, {"error": "Метод банковского API не найден."})
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if not 0 < size <= 1024 * 1024:
                raise ValueError
            payload = json.loads(self.rfile.read(size))
            if not isinstance(payload, dict):
                raise ValueError
            sid = payload.pop("sid", None)
            method, required, optional = route
            if not isinstance(sid, str) or not sid.strip():
                raise ValueError
            if not set(required) <= payload.keys() <= set(required + optional):
                raise ValueError
            for key, value in payload.items():
                if key in optional and value is None:
                    continue
                expected = {"amount": int, "confirm": bool, "details": dict}.get(key, str)
                if type(value) is not expected:
                    raise ValueError
        except (ValueError, RecursionError):
            return self._reply(400, {"error": "Проверьте параметры запроса к банковскому API."})
        try:
            value = getattr(self.server.bank, method)(sid, **payload)
        except BankError as exc:
            return self._reply(422, {"error": str(exc)})
        except Exception:
            return self._reply(500, {"error": _RETRY})
        return self._reply(200, value)

    def _reply(self, status, value):
        body = json.dumps(value, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)


class BankClient:
    def __init__(self, address, token):
        self._address = address
        self._token = token

    def _request(self, path, sid, **fields):
        body = json.dumps({"sid": sid, **fields}, ensure_ascii=False).encode("utf-8")
        conn = HTTPConnection(*self._address, timeout=10)
        try:
            conn.request("POST", path, body=body, headers={
                "Authorization": "Bearer " + self._token,
                "Content-Type": "application/json",
            })
            response = conn.getresponse()
            if response.status >= 500:
                raise BankAPIError(_RETRY, response.status)
            value = json.load(response)
            if response.status != 200:
                message = value.get("error") if isinstance(value, dict) else None
                raise BankAPIError(message or "Банковский сервис отклонил запрос.", response.status)
            return value
        except BankAPIError:
            raise
        except (OSError, HTTPException, ValueError) as exc:
            raise BankAPIError(_RETRY, 503) from exc
        finally:
            conn.close()

    def snapshot(self, sid):
        return self._request("/v1/accounts/snapshot", sid)

    def search(self, sid, counterparty=None, start=None, end=None):
        return self._request("/v1/transactions/search", sid, counterparty=counterparty,
                             start=start, end=end)

    def create_draft(self, sid, counterparty, amount, purpose, source_id=None, request_id=None):
        return self._request("/v1/payment-drafts/create", sid, counterparty=counterparty,
                             amount=amount, purpose=purpose, source_id=source_id, request_id=request_id)

    def decide(self, sid, draft_id, confirm):
        return self._request("/v1/payment-drafts/decide", sid, draft_id=draft_id, confirm=confirm)

    def record(self, sid, event, details):
        return self._request("/v1/audit/record", sid, event=event, details=details)

    def audit(self, sid):
        return self._request("/v1/audit/list", sid)


class _BankService:
    def __init__(self, bank):
        token = secrets.token_urlsafe(32)
        self._server = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        self._server.bank = bank
        self._server.authorization = ("Bearer " + token).encode("ascii")
        self.client = BankClient(self._server.server_address, token)
        self._thread = Thread(target=self._server.serve_forever, kwargs={"poll_interval": 0.1},
                              name="demo-bank-api", daemon=True)
        self._thread.start()

    def close(self):
        self._server.shutdown()
        self._server.server_close()
        self._thread.join()


def open_bank_service(bank):
    """Start an authenticated ephemeral service. The caller owns the Bank's lifetime."""
    return _BankService(bank)
