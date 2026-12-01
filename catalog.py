"""Read the synthetic business catalog used to initialize a new demo session."""

import json
import os
import re
from datetime import date
from pathlib import Path
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError


DEFAULT_CATALOG = Path(__file__).resolve().parent / "demo" / "catalog.json"
MAX_AMOUNT = 999_999_999_999


class CatalogError(ValueError):
    """The configured catalog cannot be used to initialize a business."""


def _text(row, key, limit=500):
    value = row.get(key)
    if not isinstance(value, str) or not value.strip() or len(value) > limit:
        raise CatalogError(f"Проверьте текстовое поле каталога «{key}».")
    return value


def _integer(row, key, minimum, maximum):
    value = row.get(key)
    if type(value) is not int or not minimum <= value <= maximum:
        raise CatalogError(f"Поле каталога «{key}» должно быть целым числом от {minimum} до {maximum}.")


def _records(data, key):
    rows = data.get(key)
    if not isinstance(rows, list) or not all(isinstance(row, dict) for row in rows):
        raise CatalogError(f"Поле каталога «{key}» должно содержать список записей.")
    return rows


def _unique(rows, field):
    keys = [_text(row, field, 160).casefold() for row in rows]
    if len(set(keys)) != len(keys):
        raise CatalogError(f"В каталоге повторяются значения поля «{field}».")


def _date(row):
    raw = _text(row, "date", 10)
    try:
        if date.fromisoformat(raw).isoformat() == raw:
            return
    except ValueError:
        pass
    raise CatalogError("Даты в каталоге должны иметь формат ГГГГ-ММ-ДД.")


def read_catalog(path=None):
    """Use SALDO_CATALOG_PATH for new sessions; migration can request the shipped baseline."""
    path = Path(path or os.environ.get("SALDO_CATALOG_PATH") or DEFAULT_CATALOG)
    try:
        with path.open("rb") as stream:
            raw = stream.read(1024 * 1024 + 1)
        if len(raw) > 1024 * 1024:
            raise CatalogError("Размер демокаталога превышает 1 МиБ.")
        data = json.loads(raw)
    except (OSError, UnicodeError, json.JSONDecodeError) as err:
        raise CatalogError("Не удалось прочитать JSON демокаталога.") from err
    if not isinstance(data, dict):
        raise CatalogError("Каталог должен быть JSON-объектом.")
    _text(data, "business", 160)
    if not re.fullmatch(r"[A-Z]{3}", _text(data, "currency", 3)):
        raise CatalogError("Укажите трёхбуквенный валютный код.")
    timezone = _text(data, "timezone", 128)
    try:
        ZoneInfo(timezone)
    except (ValueError, ZoneInfoNotFoundError):
        raise CatalogError("Проверьте часовой пояс IANA в поле timezone.") from None
    _integer(data, "balance", 0, MAX_AMOUNT)
    partners = _records(data, "counterparties")
    _unique(partners, "name")
    for row in partners:
        _text(row, "account", 160)
    names = {row["name"] for row in partners}

    transactions = _records(data, "transactions")
    scheduled = _records(data, "scheduled")
    _unique(transactions, "id")
    for row in [*transactions, *scheduled]:
        if _text(row, "counterparty", 160) not in names:
            raise CatalogError("Указанный в операции контрагент отсутствует в справочнике.")
        _integer(row, "amount", 1, MAX_AMOUNT)
        _text(row, "purpose")
    for row in transactions:
        if row.get("direction") not in ("in", "out"):
            raise CatalogError("Направление операции должно быть in или out.")
        if ("date" in row) == ("days_ago" in row):
            raise CatalogError("Укажите ровно одно поле даты операции: date или days_ago.")
        if "date" in row:
            _date(row)
        else:
            _integer(row, "days_ago", 0, 36500)
    for row in scheduled:
        if ("date" in row) == ("day_of_month" in row):
            raise CatalogError("Укажите дату списания (date) или день месячного графика (day_of_month).")
        if "date" in row:
            _date(row)
        elif row["day_of_month"] != "last":
            _integer(row, "day_of_month", 1, 31)

    docs = _records(data, "documents")
    _unique(docs, "id")
    for row in docs:
        _text(row, "title", 500)
        _text(row, "number", 160)
        _text(row, "body", 32000)
        _date(row)
    return data
