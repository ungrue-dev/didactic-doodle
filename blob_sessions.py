"""Private, conditional Vercel Blob snapshots for one hosted demo session."""

import hashlib
import io
import os
import re
import stat
import zipfile
import zlib
from http.client import HTTPException
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import HTTPRedirectHandler, Request, build_opener


_DATABASES = ("bank.sqlite3", "conversations.sqlite3", "documents.sqlite3")
_MAX_DATABASE = 8 * 1024 * 1024
_MAX_TOTAL = 16 * 1024 * 1024
_MAX_ARCHIVE = _MAX_TOTAL + 65536
_SQLITE_HEADER = b"SQLite format 3\x00"
_STORAGE_ERROR = "Хранилище сессии временно недоступно. Обновите страницу для проверки состояния."
_CONFLICT = "Сессия изменилась в другом запросе. Обновите страницу и проверьте результат."


class BlobSessionError(Exception):
    def __init__(self, message, status_code=503):
        super().__init__(message)
        self.status_code = status_code


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def valid_session_id(sid):
    return isinstance(sid, str) and re.fullmatch(r"[a-zA-Z0-9_-]{43}", sid) is not None


def _pathname(sid):
    if not valid_session_id(sid):
        raise BlobSessionError("Сессия недействительна. Обновите страницу.", 401)
    # Object names can appear in infrastructure logs. Keep the bearer cookie out of them.
    digest = hashlib.sha256(sid.encode("ascii")).hexdigest()
    return f"saldo/sessions/v1/{digest}.zip"


def _credentials():
    token = os.environ.get("BLOB_READ_WRITE_TOKEN", "").strip()
    if token:
        match = re.fullmatch(r"vercel_blob_rw_([A-Za-z0-9-]+)_([A-Za-z0-9_-]+)", token)
        if not match:
            raise BlobSessionError("Проверьте настройки доступа к приватному Vercel Blob.")
        store_id = match[1]
    else:
        store_id = os.environ.get("BLOB_STORE_ID", "").strip().removeprefix("store_")
        if not re.fullmatch(r"[A-Za-z0-9-]{1,63}", store_id):
            raise BlobSessionError("Подключите приватное хранилище Vercel Blob к проекту.")
        try:
            from vercel.oidc import VercelOidcTokenError, get_vercel_oidc_token_sync
        except ImportError:
            raise BlobSessionError("Проверьте установку пакета vercel-oidc.") from None
        try:
            token = get_vercel_oidc_token_sync()
        except (VercelOidcTokenError, RuntimeError, ValueError, OSError):
            raise BlobSessionError("Проверьте настройки OIDC для приватного Vercel Blob.") from None
        if not token:
            raise BlobSessionError("Проверьте настройки OIDC для приватного Vercel Blob.")
    return store_id, token


def _etag(value):
    if (not isinstance(value, str) or not re.fullmatch(r"[!-~]{1,256}", value)
            or value == "*" or "," in value):
        raise BlobSessionError("Хранилище вернуло некорректную версию сессии.")
    return value


def _pack(directory):
    data = io.BytesIO()
    directory = Path(directory)
    total = 0
    with zipfile.ZipFile(data, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        for name in _DATABASES:
            path = directory / name
            # The caller closes all connections first, checkpointing the bank WAL.
            for suffix in ("-wal", "-journal"):
                journal = directory / (name + suffix)
                if journal.exists() and journal.stat().st_size:
                    raise BlobSessionError("Не удалось завершить сохранение банковской сессии.")
            if not stat.S_ISREG(path.lstat().st_mode):
                raise BlobSessionError(_STORAGE_ERROR)
            size = path.stat().st_size
            total += size
            if size > _MAX_DATABASE or total > _MAX_TOTAL:
                raise BlobSessionError("Достигнут предел размера демосессии.")
            payload = path.read_bytes()
            if len(payload) != size or not payload.startswith(_SQLITE_HEADER):
                raise BlobSessionError("Нарушена целостность банковской сессии.")
            archive.writestr(name, payload)
    return data.getvalue()


def _unpack(data, directory):
    directory = Path(directory)
    if any(directory.iterdir()):
        raise BlobSessionError(_STORAGE_ERROR)
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        files = archive.infolist()
        if len(files) != len(_DATABASES) or {item.filename for item in files} != set(_DATABASES):
            raise BlobSessionError("В снимке сессии обнаружены неизвестные файлы.")
        if sum(item.file_size for item in files) > _MAX_TOTAL:
            raise BlobSessionError("Превышен размер банковской сессии.")
        databases = {}
        for item in files:
            mode = stat.S_IFMT(item.external_attr >> 16)
            if (item.file_size > _MAX_DATABASE or item.flag_bits & 1
                    or item.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED)
                    or mode not in (0, stat.S_IFREG)):
                raise BlobSessionError("Неподдерживаемый файл в снимке сессии.")
            with archive.open(item) as source:
                payload = bytearray()
                while chunk := source.read(64 * 1024):
                    payload.extend(chunk)
                    if len(payload) > item.file_size:
                        raise BlobSessionError("Превышен размер файла банковской сессии.")
            if len(payload) != item.file_size or not payload.startswith(_SQLITE_HEADER):
                raise BlobSessionError("Нарушена целостность банковской сессии.")
            databases[item.filename] = payload
    for name, payload in databases.items():
        with (directory / name).open("xb") as file:
            file.write(payload)


class BlobSessions:
    def __init__(self):
        self._http = build_opener(_NoRedirect())

    def load(self, sid, directory):
        """Restore into a private, empty directory. Return None only on object 404."""
        pathname = _pathname(sid)
        store_id, token = _credentials()
        request = Request(f"https://{store_id.lower()}.private.blob.vercel-storage.com/{pathname}?cache=0",
                          headers={"Authorization": f"Bearer {token}"})
        try:
            with self._http.open(request, timeout=15) as result:
                etag = _etag(result.headers.get("ETag"))
                body = result.read(_MAX_ARCHIVE + 1)
            if len(body) > _MAX_ARCHIVE:
                raise BlobSessionError("Превышен размер банковской сессии.")
            _unpack(body, directory)
            return etag
        except HTTPError as err:
            err.close()
            if err.code == 404:
                return None
            raise BlobSessionError(_STORAGE_ERROR) from None
        except (OSError, EOFError, HTTPException, zipfile.BadZipFile, zlib.error, ValueError, URLError):
            raise BlobSessionError(_STORAGE_ERROR) from None

    def save(self, sid, directory, etag):
        """Publish all databases together. A stale writer can never overwrite its successor."""
        pathname = _pathname(sid)
        store_id, token = _credentials()
        # @vercel/blob 2.9.0 API v13 supports ifMatch on PUT. Python SDK 0.6.2
        # only exposes it on copy/delete, so use the same Blob HTTP protocol.
        headers = {
            "Authorization": f"Bearer {token}",
            "X-Api-Version": "13",
            "X-Vercel-Blob-Store-Id": store_id,
            "X-Vercel-Blob-Access": "private",
            "X-Content-Type": "application/zip",
            "Content-Type": "application/zip",
            "X-Add-Random-Suffix": "0",
            "X-Allow-Overwrite": "0" if etag is None else "1",
        }
        if etag is not None:
            headers["X-If-Match"] = _etag(etag)
        try:
            body = _pack(directory)
            url = "https://vercel.com/api/blob/?" + urlencode({"pathname": pathname})
            with self._http.open(Request(url, data=body, method="PUT", headers=headers), timeout=20) as result:
                if not 200 <= result.status < 300:
                    raise BlobSessionError(_STORAGE_ERROR)
        except HTTPError as err:
            with err:
                description = err.read(4096).lower()
            if err.code in (409, 412) or (err.code == 400 and b"already exists" in description):
                raise BlobSessionError(_CONFLICT, 409) from None
            raise BlobSessionError(_STORAGE_ERROR) from None
        except (OSError, HTTPException, URLError):
            raise BlobSessionError(_STORAGE_ERROR) from None
