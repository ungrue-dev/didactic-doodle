"""Vercel Python entry point for the embedded app and its session-scoped API."""

from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.parse import parse_qs, urlsplit

from blob_sessions import BlobSessionError, BlobSessions, valid_session_id
from server import Handler, InputError, SessionBackend


class handler(Handler):
    def route(self):
        url = urlsplit(self.path)
        if url.path.rstrip("/") in ("/api/index", "/api/index.py"):
            return parse_qs(url.query).get("route", [url.path])[0]
        return url.path

    def execute_api(self, candidate, read, path, body):
        try:
            blobs = BlobSessions()
            with TemporaryDirectory(prefix="saldo-") as directory:
                workdir = Path(directory)
                etag = blobs.load(candidate, workdir) if valid_session_id(candidate) else None
                if etag is None and not read:
                    raise InputError("Сессия истекла. Обновите страницу и проверьте данные.", 401)
                with closing(SessionBackend(workdir)) as backend:
                    result, sid, created = backend.execute(
                        candidate if etag is not None else None, etag is None, path, body,
                    )
                # Close SQLite (including its WAL) before taking the atomic snapshot.
                if created or body is not None:
                    blobs.save(sid, workdir, etag)
                return result, sid, created
        except BlobSessionError as exc:
            raise InputError(str(exc), exc.status_code) from exc
