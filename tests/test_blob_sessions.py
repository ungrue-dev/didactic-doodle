import io
import os
import secrets
import sqlite3
import tempfile
import unittest
import zipfile
from contextlib import closing
from pathlib import Path
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlsplit

from blob_sessions import BlobSessionError, BlobSessions, valid_session_id


DATABASES = ("bank.sqlite3", "conversations.sqlite3", "documents.sqlite3")


class Response(io.BytesIO):
    def __init__(self, data, etag):
        super().__init__(data)
        self.headers = {"ETag": etag}
        self.status = 200


class BlobAPI:
    """Transport double for the relevant GET and conditional PUT wire protocol."""

    def __init__(self):
        self.objects = {}
        self.requests = []

    def open(self, request, timeout):
        self.requests.append(request)
        url = urlsplit(request.full_url)
        headers = dict((k.lower(), v) for k, v in request.header_items())
        if request.get_method() == "PUT":
            path = parse_qs(url.query)["pathname"][0]
            current = self.objects.get(path)
            if current and headers["x-allow-overwrite"] == "0":
                raise HTTPError(request.full_url, 400, "", {}, io.BytesIO(b"Blob already exists"))
            if current and headers.get("x-if-match") != current[1]:
                raise HTTPError(request.full_url, 412, "", {}, io.BytesIO(b"precondition_failed"))
            etag = '"' + secrets.token_hex(8) + '"'
            self.objects[path] = (request.data, etag)
            return Response(b"{}", etag)
        obj = self.objects.get(url.path.lstrip("/"))
        if obj is None:
            raise HTTPError(request.full_url, 404, "", {}, io.BytesIO())
        return Response(*obj)


class TestBlobSessions(unittest.TestCase):
    def setUp(self):
        env = patch.dict(os.environ, {"BLOB_READ_WRITE_TOKEN": "vercel_blob_rw_TESTSTORE_synthetic"})
        env.start()
        self.addCleanup(env.stop)
        self.sid = secrets.token_urlsafe(32)
        self.blobs = BlobSessions()
        self.api = BlobAPI()
        self.blobs._http = self.api
        self.original = self.directory()
        for filename in DATABASES:
            with closing(sqlite3.connect(self.original / filename)) as db, db:
                db.execute("CREATE TABLE example(value TEXT)")
                db.execute("INSERT INTO example VALUES(?)", (filename,))

    def directory(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        return Path(temp.name)

    def test_roundtrip_is_private_uncached_and_all_files_are_restored(self):
        self.assertIsNone(self.blobs.load(self.sid, self.directory()))
        self.blobs.save(self.sid, self.original, None)
        target = self.directory()
        self.assertIsInstance(self.blobs.load(self.sid, target), str)
        self.assertEqual(sorted(x.name for x in target.iterdir()), sorted(DATABASES))
        for filename in DATABASES:
            self.assertEqual((target / filename).read_bytes(), (self.original / filename).read_bytes())
        put, get = self.api.requests[-2:]
        self.assertEqual(get.host, "teststore.private.blob.vercel-storage.com")
        self.assertEqual(parse_qs(urlsplit(get.full_url).query), {"cache": ["0"]})
        self.assertNotIn(self.sid, get.full_url)
        self.assertTrue(put.full_url.startswith("https://vercel.com/api/blob/?"))
        self.assertEqual(put.get_header("X-vercel-blob-access"), "private")
        self.assertEqual(put.get_header("X-allow-overwrite"), "0")
        self.assertIsNone(self.blobs.load(secrets.token_urlsafe(32), self.directory()))

    def test_competing_writers_and_creators_cannot_overwrite(self):
        self.blobs.save(self.sid, self.original, None)
        first, stale = self.directory(), self.directory()
        v1 = self.blobs.load(self.sid, first)
        other_version = self.blobs.load(self.sid, stale)
        with closing(sqlite3.connect(first / DATABASES[0])) as db, db:
            db.execute("UPDATE example SET value='winner'")
        self.blobs.save(self.sid, first, v1)
        for directory, etag in ((stale, other_version), (stale, None)):
            with self.assertRaises(BlobSessionError) as problem:
                self.blobs.save(self.sid, directory, etag)
            self.assertEqual(problem.exception.status_code, 409)
        result = self.directory()
        self.assertNotEqual(self.blobs.load(self.sid, result), v1)
        with closing(sqlite3.connect(result / DATABASES[0])) as db:
            self.assertEqual(db.execute("SELECT value FROM example").fetchone()[0], "winner")

    def test_invalid_archive_is_rejected_before_it_writes_to_disk(self):
        self.blobs.save(self.sid, self.original, None)
        key = next(iter(self.api.objects))
        invalid_path = io.BytesIO()
        with zipfile.ZipFile(invalid_path, "w") as archive:
            for filename in DATABASES[:-1]:
                archive.writestr(filename, (self.original / filename).read_bytes())
            archive.writestr("../escaped", b"SQLite format 3\x00")
        too_big = io.BytesIO()
        with zipfile.ZipFile(too_big, "w", compression=zipfile.ZIP_DEFLATED) as archive:
            for filename in DATABASES:
                archive.writestr(filename, b"SQLite format 3\x00" + bytes(8 * 1024 * 1024))
        for data in (b"broken", invalid_path.getvalue(), too_big.getvalue()):
            self.api.objects[key] = (data, '"v"')
            target = self.directory()
            with self.assertRaises(BlobSessionError):
                self.blobs.load(self.sid, target)
            self.assertEqual(list(target.iterdir()), [])

    def test_never_trusts_arbitrary_session_paths_or_uncheckpointed_database(self):
        for sid in ("../abc", "", None, 123, "a" * 50):
            self.assertFalse(valid_session_id(sid))
            with self.assertRaises(BlobSessionError):
                self.blobs.load(sid, self.directory())
        self.assertTrue(valid_session_id(self.sid))
        (self.original / "bank.sqlite3-wal").write_bytes(b"pending transactions")
        with self.assertRaises(BlobSessionError):
            self.blobs.save(self.sid, self.original, None)
        self.assertEqual(self.api.requests, [])
