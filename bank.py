"""SQLite-backed simulator. Monetary values are integer kopecks in BYN."""

import calendar
import json
import sqlite3
import threading
from contextlib import contextmanager
from datetime import date, datetime, timedelta, timezone
from uuid import uuid4
from zoneinfo import ZoneInfo


class BankError(ValueError):
    """Bank rejection suitable for display in the demo."""


_PARTNERS = {
    "Линия": "DEMO-BY-LINE-01",
    "Маяк": "DEMO-BY-MAYAK-02",
    "Форма": "DEMO-BY-FORMA-03",
    "Клевер": "DEMO-BY-KLEVER-04",
}

_SCHEMA = """
CREATE TABLE IF NOT EXISTS businesses (
    session TEXT PRIMARY KEY,
    balance INTEGER NOT NULL CHECK (balance >= 0)
);
CREATE TABLE IF NOT EXISTS payments (
    seq INTEGER PRIMARY KEY,
    session TEXT NOT NULL REFERENCES businesses(session),
    id TEXT NOT NULL,
    date TEXT NOT NULL,
    counterparty TEXT NOT NULL,
    account TEXT NOT NULL,
    amount INTEGER NOT NULL CHECK (amount > 0),
    purpose TEXT NOT NULL,
    direction TEXT NOT NULL CHECK (direction IN ('in','out')),
    UNIQUE (session,id)
);
CREATE INDEX IF NOT EXISTS payments_by_session ON payments(session, date DESC, seq DESC);
CREATE TABLE IF NOT EXISTS drafts (
    id TEXT PRIMARY KEY,
    session TEXT NOT NULL REFERENCES businesses(session),
    counterparty TEXT NOT NULL,
    account TEXT NOT NULL,
    amount INTEGER NOT NULL CHECK (amount > 0),
    purpose TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending','cancelled','confirmed')),
    source_id TEXT,
    request_id TEXT,
    UNIQUE (session, request_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS pending_draft ON drafts(session) WHERE status = 'pending';
CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY,
    session TEXT NOT NULL REFERENCES businesses(session),
    time TEXT NOT NULL,
    event TEXT NOT NULL,
    details TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS session_events ON events(session, id DESC);
"""
_PAYMENT_FIELDS = "id,date,counterparty,account,amount,purpose,direction"
_DRAFT_FIELDS = "id,counterparty,account,amount,purpose,status,source_id"


def _today():
    return datetime.now(ZoneInfo("Europe/Minsk")).date()


def _timestamp():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds")


def _new_id(prefix):
    return prefix + "-" + uuid4().hex


def _record(db, sid, event, details):
    db.execute(
        "INSERT INTO events(session,time,event,details) VALUES(?,?,?,?)",
        (sid, _timestamp(), event, json.dumps(details, ensure_ascii=False)),
    )


def _seed(db, sid):
    db.execute("INSERT INTO businesses VALUES(?,300000)", (sid,))
    today = _today()
    rows = [
        # Days ago, partner, amount in kopecks, purpose, direction.
        (14, "Линия", 45000, "Оплата предыдущей поставки", "out"),
        (10, "Маяк", 92000, "Аренда мастерской", "out"),
        (7, "Клевер", 184000, "Оплата заказа", "in"),
        (4, "Форма", 16500, "Упаковка для заказов", "out"),
        (2, "Линия", 48000, "Оплата поставки", "out"),
        (1, "Клевер", 72000, "Оплата заказа", "in"),
    ]
    db.executemany(
        "INSERT INTO payments(session,id,date,counterparty,account,amount,purpose,direction)"
        " VALUES(?,?,?,?,?,?,?,?)",
        [(sid, f"DEMO-OP-{i:03d}", (today - timedelta(days=days)).isoformat(),
          name, _PARTNERS[name], amount, purpose, direction)
         for i, (days, name, amount, purpose, direction) in enumerate(rows, start=1)],
    )


def _scheduled(today):
    last_day = calendar.monthrange(today.year, today.month)[1]
    return [
        {"date": today.replace(day=last_day).isoformat(), "counterparty": name,
         "amount": amount, "purpose": purpose}
        for name, amount, purpose in (
            ("Маяк", 120000, "Аренда мастерской"), ("Линия", 100000, "Поставка материалов"),
        )
    ]


def _parse_date(value):
    if value is None:
        return None
    try:
        return date.fromisoformat(value).isoformat()
    except (TypeError, ValueError):
        raise BankError("Укажите дату в формате ГГГГ-ММ-ДД.") from None


class Bank:
    def __init__(self, path):
        self._lock = threading.RLock()
        self._db = sqlite3.connect(path, timeout=15, check_same_thread=False, isolation_level=None)
        self._db.row_factory = sqlite3.Row
        self._db.execute("PRAGMA foreign_keys = ON")
        self._db.execute("PRAGMA journal_mode = WAL")
        self._db.executescript(_SCHEMA)

    def close(self):
        with self._lock:
            self._db.close()

    @contextmanager
    def _transaction(self, sid):
        if not isinstance(sid, str) or not sid.strip():
            raise BankError("Откройте демо в новой сессии.")
        with self._lock:
            db = self._db
            db.execute("BEGIN IMMEDIATE")
            try:
                if db.execute("SELECT 1 FROM businesses WHERE session=?", (sid,)).fetchone() is None:
                    _seed(db, sid)
                yield db
                db.commit()
            except BaseException:
                db.rollback()
                raise

    def snapshot(self, sid):
        with self._transaction(sid) as db:
            balance = db.execute("SELECT balance FROM businesses WHERE session=?", (sid,)).fetchone()[0]
            transactions = db.execute(
                f"SELECT {_PAYMENT_FIELDS} FROM payments WHERE session=? ORDER BY date DESC, seq DESC",
                (sid,),
            ).fetchall()
            pending = db.execute(
                f"SELECT {_DRAFT_FIELDS} FROM drafts WHERE session=? AND status='pending'", (sid,),
            ).fetchone()
            return {
                "business": "Бюро Север", "currency": "BYN", "balance": balance,
                "scheduled": _scheduled(_today()), "transactions": [dict(row) for row in transactions],
                "counterparties": [{"name": n, "account": a} for n, a in _PARTNERS.items()],
                "draft": dict(pending) if pending else None,
            }

    def search(self, sid, counterparty=None, start=None, end=None):
        start, end = _parse_date(start), _parse_date(end)
        if start and end and start > end:
            raise BankError("Дата начала периода должна быть раньше даты окончания или совпадать с ней.")
        criteria = ["session=?", "direction='out'"]
        params = [sid]
        if start:
            criteria.append("date>=?")
            params.append(start)
        if end:
            criteria.append("date<=?")
            params.append(end)
        with self._transaction(sid) as db:
            rows = db.execute(
                f"SELECT {_PAYMENT_FIELDS} FROM payments WHERE " + " AND ".join(criteria)
                + " ORDER BY date DESC, seq DESC", params,
            ).fetchall()
            needle = (counterparty or "").strip().casefold()
            results = [dict(row) for row in rows if needle in row["counterparty"].casefold()]
            _record(db, sid, "transactions.search", {
                "counterparty": counterparty, "start": start, "end": end, "count": len(results),
            })
            return results

    def create_draft(self, sid, counterparty, amount, purpose, source_id=None, request_id=None):
        needle = counterparty.strip().casefold() if isinstance(counterparty, str) else ""
        name = next((p for p in _PARTNERS if p.casefold() == needle), None)
        if not name:
            raise BankError("Выберите получателя из демо-справочника: " + ", ".join(_PARTNERS) + ".")
        if type(amount) is not int or not 0 < amount <= 999999999999:
            raise BankError("Введите положительную сумму в BYN с точностью до двух знаков после запятой.")
        if not isinstance(purpose, str) or not 1 <= len(purpose.strip()) <= 500:
            raise BankError("Укажите назначение платежа длиной до 500 символов.")
        purpose = purpose.strip()
        with self._transaction(sid) as db:
            if source_id is not None:
                source = db.execute(
                    "SELECT counterparty,amount,purpose FROM payments WHERE session=? AND id=? AND direction='out'",
                    (sid, source_id),
                ).fetchone()
                if not source or tuple(source) != (name, amount, purpose):
                    raise BankError("Исходный платёж изменился или недоступен. Найдите его заново.")
            if request_id is not None:
                existing = db.execute(
                    f"SELECT {_DRAFT_FIELDS} FROM drafts WHERE session=? AND request_id=?", (sid, request_id),
                ).fetchone()
                if existing:
                    if (existing["counterparty"], existing["amount"], existing["purpose"], existing["source_id"]) != (
                        name, amount, purpose, source_id
                    ):
                        raise BankError("Этот запрос уже использован для другого платежа.")
                    return dict(existing)
            pending = db.execute(
                f"SELECT {_DRAFT_FIELDS} FROM drafts WHERE session=? AND status='pending'", (sid,),
            ).fetchone()
            if pending:
                if request_id is None and (pending["counterparty"], pending["amount"], pending["purpose"], pending["source_id"]) == (
                    name, amount, purpose, source_id
                ):
                    return dict(pending)
                db.execute("UPDATE drafts SET status='cancelled' WHERE id=?", (pending["id"],))
                _record(db, sid, "draft.superseded", {"draft_id": pending["id"]})
            draft = {
                "id": _new_id("draft"), "counterparty": name, "account": _PARTNERS[name],
                "amount": amount, "purpose": purpose, "status": "pending", "source_id": source_id,
            }
            db.execute(
                "INSERT INTO drafts(id,session,counterparty,account,amount,purpose,status,source_id,request_id)"
                " VALUES(:id,:session,:counterparty,:account,:amount,:purpose,:status,:source_id,:request_id)",
                {**draft, "session": sid, "request_id": request_id},
            )
            _record(db, sid, "draft.created", draft)
            return draft

    def decide(self, sid, draft_id, confirm):
        if type(confirm) is not bool:
            raise BankError("Подтвердите или отмените конкретный черновик.")
        target = "confirmed" if confirm else "cancelled"
        with self._transaction(sid) as db:
            row = db.execute(
                f"SELECT {_DRAFT_FIELDS} FROM drafts WHERE session=? AND id=?", (sid, draft_id),
            ).fetchone()
            if not row:
                raise BankError("Черновик недоступен в этой сессии.")
            draft = dict(row)
            if draft["status"] == target:
                return draft
            if draft["status"] != "pending":
                raise BankError("Решение по этому черновику уже принято. Обновите список операций.")
            if confirm:
                debit = db.execute(
                    "UPDATE businesses SET balance=balance-? WHERE session=? AND balance>=?",
                    (draft["amount"], sid, draft["amount"]),
                )
                if debit.rowcount != 1:
                    raise BankError("Недостаточно средств. Проверьте сумму или отмените черновик.")
                payment_id = _new_id("DEMO-OP")
                _record(db, sid, "draft.confirmed", {"draft_id": draft_id, "confirmed_by": "user"})
                db.execute(
                    "INSERT INTO payments(session,id,date,counterparty,account,amount,purpose,direction)"
                    " VALUES(:sid,:payment_id,:date,:counterparty,:account,:amount,:purpose,'out')",
                    {**draft, "sid": sid, "payment_id": payment_id, "date": _today().isoformat()},
                )
                _record(db, sid, "payment.executed", {
                    "draft_id": draft_id, "payment_id": payment_id, "amount": draft["amount"],
                    "currency": "BYN", "counterparty": draft["counterparty"],
                })
            else:
                _record(db, sid, "draft.cancelled", {"draft_id": draft_id, "cancelled_by": "user"})
            db.execute("UPDATE drafts SET status=? WHERE id=?", (target, draft_id))
            draft["status"] = target
            return draft

    def record(self, sid, event, details):
        with self._transaction(sid) as db:
            _record(db, sid, event, details)

    def audit(self, sid):
        with self._transaction(sid) as db:
            rows = db.execute("SELECT id,time,event,details FROM events WHERE session=? ORDER BY id DESC", (sid,))
            return [{**dict(row), "details": json.loads(row["details"])} for row in rows]
