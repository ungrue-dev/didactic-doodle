"""Web entry point for the Saldo embedded banking simulator."""

import hashlib
import json
import mimetypes
import os
import re
import secrets
import sqlite3
import threading
from contextlib import closing
from http import HTTPStatus
from http.cookies import CookieError, SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

from bank import Bank, BankError
from bank_service import open_bank_service
from catalog import CatalogError
from dialogue import respond
from documents import DocumentError, Documents
from openrouter_client import is_configured

ROOT = Path(__file__).resolve().parent
STATIC = ROOT / "static"
COOKIE = "saldo_session"
MAX_BODY = 24 * 1024


class InputError(Exception):
    def __init__(self, message, status_code=400):
        super().__init__(message)
        self.status_code = status_code


class Conversations:
    def __init__(self, path):
        self.path = path
        with closing(sqlite3.connect(path)) as db:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS sessions (
                    id TEXT PRIMARY KEY, context TEXT NOT NULL DEFAULT '{}'
                );
                CREATE TABLE IF NOT EXISTS messages (
                    seq INTEGER PRIMARY KEY, sid TEXT NOT NULL REFERENCES sessions(id),
                    content TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS conversation_history ON messages(sid,seq);
            """)

    def session(self, candidate, allow_create):
        with closing(sqlite3.connect(self.path)) as db, db:
            if candidate and db.execute("SELECT 1 FROM sessions WHERE id=?", (candidate,)).fetchone():
                return candidate, False
            if not allow_create:
                raise InputError("Сессия истекла. Обновите страницу и проверьте данные.", 401)
            sid = secrets.token_urlsafe(32)
            db.execute("INSERT INTO sessions(id) VALUES (?)", (sid,))
            return sid, True

    def context(self, sid):
        with closing(sqlite3.connect(self.path)) as db:
            return json.loads(db.execute("SELECT context FROM sessions WHERE id=?", (sid,)).fetchone()[0])

    def history(self, sid):
        with closing(sqlite3.connect(self.path)) as db:
            rows = db.execute("SELECT content FROM messages WHERE sid=? ORDER BY seq DESC LIMIT 100", (sid,))
            return [json.loads(row[0]) for row in rows][::-1]

    def append(self, sid, user_text, reply, context):
        with closing(sqlite3.connect(self.path)) as db, db:
            messages = [{"role": "user", "text": user_text}, {**reply, "role": "assistant"}]
            db.executemany("INSERT INTO messages(sid,content) VALUES (?,?)",
                           [(sid, json.dumps(m, ensure_ascii=False)) for m in messages])
            db.execute("UPDATE sessions SET context=? WHERE id=?", (json.dumps(context), sid))


def frame_ancestors():
    parents = os.getenv("EMBED_PARENT_ORIGINS", "").split()
    for origin in parents:
        if not re.fullmatch(r"https://[A-Za-z0-9.-]+(:[0-9]{1,5})?", origin):
            raise ValueError("EMBED_PARENT_ORIGINS принимает HTTPS origin через пробел.")
    return " ".join(["'self'", *parents])


class SessionBackend:
    def __init__(self, data_dir):
        data_dir = Path(data_dir)
        data_dir.mkdir(parents=True, exist_ok=True)
        self.store = Conversations(data_dir / "conversations.sqlite3")
        self.bank = Bank(data_dir / "bank.sqlite3")
        self.documents = Documents(data_dir / "documents.sqlite3", self.bank.document_seed)
        self.service = open_bank_service(self.bank)
        self.turn_locks = [threading.RLock() for _ in range(128)]

    def close(self):
        self.service.close()
        self.bank.close()

    def execute(self, candidate, allow_create, path, body):
        sid, created = self.store.session(candidate, allow_create)
        lock_key = hashlib.sha256(sid.encode()).digest()[0] % len(self.turn_locks)
        with self.turn_locks[lock_key]:
            if body is not None:
                self.handle_action(sid, path, body)
            return self.state(sid), sid, created

    def state(self, sid):
        events = [*self.bank.audit(sid), *self.documents.audit(sid)]
        events.sort(key=lambda item: item["time"], reverse=True)
        return {**self.bank.snapshot(sid),
                "documents": self.documents.list(sid),
                "audit": events, "messages": self.store.history(sid),
                "llm": is_configured()}

    def handle_action(self, sid, path, body):
        if path == "/api/chat":
            message = required_string(body, "message", 2000)
            shown = body.get("displayed_draft_id")
            if shown is not None and (not isinstance(shown, str) or len(shown) > 160):
                raise InputError("Проверьте выбранный черновик.")
            reply, context = respond(self.service.client, sid, message, self.store.context(sid),
                                     displayed_draft_id=shown, list_documents=self.documents.list,
                                     history=self.store.history(sid))
            self.store.append(sid, message, reply, context)
        elif path == "/api/decision":
            draft_id = required_string(body, "draft_id", 160)
            confirm = body.get("confirm")
            if type(confirm) is not bool:
                raise InputError("Выберите, подтвердить платёж или отменить его.")
            active = self.bank.snapshot(sid)["draft"]
            draft = self.service.client.decide(sid, draft_id, confirm)
            if active and active["id"] == draft_id:
                reply = {"text": "Платёж отправлен в симуляторе." if confirm else "Черновик отменён.",
                         "steps": ["Сверил черновик и записал решение в журнал."],
                         "source": "API решений по черновикам", "draft": draft}
                self.store.append(sid, "Подтвердить платёж" if confirm else "Отменить платёж",
                                  reply, {"last": reply})
        elif path == "/api/sign":
            self.documents.sign(sid, required_string(body, "id", 160),
                                required_string(body, "revision", 160), body.get("confirm"))


def required_string(body, key, limit):
    value = body.get(key)
    if not isinstance(value, str) or not 1 <= len(value.strip()) <= limit:
        raise InputError(f"Проверьте поле «{key}».")
    return value.strip()


class Application(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, address, data_dir):
        frame_ancestors()
        super().__init__(address, Handler)
        self.backend = SessionBackend(data_dir)

    def server_close(self):
        super().server_close()
        if hasattr(self, "backend"):
            self.backend.close()


class Handler(BaseHTTPRequestHandler):
    server_version = "Saldo"
    sys_version = ""

    def log_message(self, fmt, *args):
        # Keep user messages, bank details and session credentials out of HTTP logs.
        pass

    def send_data(self, status, data, mime, *, cookie=None):
        self.send_response(status)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "same-origin")
        self.send_header("Content-Security-Policy",
                         "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; "
                         "object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors "
                         + frame_ancestors())
        if cookie:
            self.send_header("Set-Cookie", cookie)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(data)

    def send_json(self, status, obj, cookie=None):
        self.send_data(status, json.dumps(obj, ensure_ascii=False).encode(), "application/json; charset=utf-8",
                       cookie=cookie)

    def session_candidate(self):
        cookies = SimpleCookie()
        try:
            cookies.load(self.headers.get("Cookie", ""))
        except CookieError:
            pass
        morsel = cookies.get(COOKIE)
        return morsel.value if morsel else None

    def session_cookie(self, sid):
        secure = (os.getenv("COOKIE_SECURE") == "1" or os.getenv("VERCEL") == "1"
                  or self.headers.get("X-Forwarded-Proto", "").split(",")[0].strip() == "https")
        flags = "Secure; SameSite=None; Partitioned" if secure else "SameSite=Lax"
        return f"{COOKIE}={sid}; Path=/; HttpOnly; {flags}"

    def body(self):
        if self.headers.get_content_type() != "application/json":
            raise InputError("Требуется JSON.", 415)
        if self.headers.get("Sec-Fetch-Site") == "cross-site":
            raise InputError("Откройте действие внутри модуля.", 403)
        try:
            size = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            raise InputError("Некорректный размер запроса.") from None
        if not 0 < size <= MAX_BODY:
            raise InputError("Проверьте размер запроса.", 413)
        try:
            value = json.loads(self.rfile.read(size))
        except (ValueError, RecursionError):
            raise InputError("Не удалось прочитать JSON.") from None
        if not isinstance(value, dict):
            raise InputError("Ожидается объект JSON.")
        return value

    def route(self):
        return urlsplit(self.path).path

    def execute_api(self, candidate, read, path, body):
        return self.server.backend.execute(candidate, read, path, body)

    def serve(self):
        path = self.route()
        if self.command in ("HEAD", "GET") and not path.startswith("/api/"):
            if path in {"/", "/embed", "/embed/"}:
                target = STATIC / "index.html"
            elif path.startswith("/static/"):
                target = (STATIC / path.removeprefix("/static/")).resolve()
                if not target.is_relative_to(STATIC):
                    raise InputError("Файл не найден.", 404)
            else:
                raise InputError("Страница не найдена.", 404)
            if not target.is_file():
                raise InputError("Файл не найден.", 404)
            self.send_data(200, target.read_bytes(), mimetypes.guess_type(str(target))[0] or "application/octet-stream")
            return
        read = path == "/api/state" and self.command == "GET"
        write = self.command == "POST" and path in ("/api/chat", "/api/decision", "/api/sign")
        if not (read or write):
            raise InputError("Метод или адрес API не найден.", 404)
        body = self.body() if write else None
        result, sid, created = self.execute_api(self.session_candidate(), read, path, body)
        self.send_json(200, result, self.session_cookie(sid) if created else None)

    def dispatch(self):
        try:
            self.serve()
        except (InputError, DocumentError) as err:
            self.send_json(err.status_code, {"error": str(err)})
        except CatalogError as err:
            self.send_json(503, {"error": str(err)})
        except BankError as err:
            self.send_json(getattr(err, "status_code", HTTPStatus.CONFLICT), {"error": str(err)})
        except (ConnectionResetError, BrokenPipeError):
            pass
        except (sqlite3.Error, OSError):
            self.send_json(503, {"error": "Хранилище временно недоступно. Обновите состояние перед повтором."})

    do_HEAD = do_GET = do_POST = dispatch


def create_server(host, port, data_dir):
    return Application((host, port), data_dir)


if __name__ == "__main__":
    with create_server(os.getenv("HOST", "127.0.0.1"), int(os.getenv("PORT", "3000")),
                       os.getenv("SALDO_DATA_DIR", str(ROOT / ".data"))) as server:
        print(f"Сальдо запущено на порту {server.server_port}", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
