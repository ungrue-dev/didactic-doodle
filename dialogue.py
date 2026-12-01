"""OpenRouter agent for a session-scoped bank simulator."""

import calendar
import json
import re
import sqlite3
import time
from datetime import date
from decimal import Decimal
from pathlib import Path

from bank import BankError
from catalog import MAX_AMOUNT
from openrouter_client import OpenRouterError, run_turn


_PROMPT_PATH = Path(__file__).resolve().parent / "config" / "assistant.md"


def _tool(name, description, properties=None, required=()):
    props = {key: {"type": kind, "description": help_text}
             for key, (kind, help_text) in (properties or {}).items()}
    return {"type": "function", "function": {
        "name": name, "description": description,
        "parameters": {"type": "object", "properties": props, "required": list(required),
                       "additionalProperties": False}}}


TOOLS = [
    _tool("get_account", "Текущий баланс, валюта и открытый черновик этой компании."),
    _tool("list_counterparties", "Справочник получателей текущей компании с их реквизитами."),
    _tool("search_payments", "Последняя исходящая операция выбранного контрагента по дате. Если пользователь указывает только «поставщику», уточни имя.",
          {"counterparty": ("string", "Имя поставщика"), "start": ("string", "Начало периода YYYY-MM-DD"),
           "end": ("string", "Конец периода YYYY-MM-DD")}, ("counterparty",)),
    _tool("get_statement", "Обороты и выписка по счёту, включая поступления. Суммы и количество рассчитаны по всем совпадениям; строки ограничены.",
          {"counterparty": ("string", "Поиск по части имени"), "direction": ("string", "in или out"),
           "start": ("string", "Первая дата YYYY-MM-DD"), "end": ("string", "Последняя дата YYYY-MM-DD"),
           "limit": ("integer", "Количество выводимых последних строк от 1 до 30")}),
    _tool("get_forecast", "Рассчитать остаток на конец текущего месяца и показать известные списания."),
    _tool("prepare_repeat", "Рассчитать черновик повтора по ID показанной или только что найденной операции.",
          {"source_id": ("string", "Идентификатор исходящего платежа")}, ("source_id",)),
    _tool("prepare_payment", "Рассчитать новый черновик по указанной пользователем сумме и конкретному получателю. Не исполняет платёж.",
          {"counterparty": ("string", "Точное имя из справочника"), "amount_major": ("string", "Положительная сумма в основных единицах, ровно два знака после точки, например 4.80"),
           "purpose": ("string", "Назначение платежа"), "currency": ("string", "Код валюты платежа")},
          ("counterparty", "amount_major", "purpose", "currency")),
    _tool("list_documents", "Просмотреть документы компании и фактический статус их подписания."),
]
_SCHEMAS = {spec["function"]["name"]: spec["function"]["parameters"] for spec in TOOLS}


def _json(obj):
    return json.dumps(obj, ensure_ascii=False, separators=(",", ":"))


def _display_money(minor, currency):
    major, fraction = divmod(abs(minor), 100)
    sign = "-" if minor < 0 else ""
    return f"{sign}{major}.{fraction:02d} {currency}"


def _model_data(value, currency, field=""):
    """Build a model-facing copy. UI, audit and SQLite retain integer minor units."""
    if isinstance(value, dict):
        currency = value.get("currency") or currency
        return {key: _model_data(item, currency, "amount" if field == "totals" else key)
                for key, item in value.items()}
    if isinstance(value, list):
        return [_model_data(item, currency) for item in value]
    if type(value) is int and field in {"amount", "balance", "scheduled", "remaining"}:
        return _display_money(value, currency)
    return value


def _reply(text, steps=(), source="", **fields):
    return {"text": text, "steps": list(steps), "source": source, **fields}


class AgentProtocolError(ValueError):
    """Malformed model output. End turn without committing any staged draft."""


def _arguments(call):
    name = call["function"]["name"]
    schema = _SCHEMAS.get(name)
    if schema is None:
        raise AgentProtocolError
    try:
        args = json.loads(call["function"]["arguments"])
    except (ValueError, TypeError) as err:
        raise AgentProtocolError from err
    if not isinstance(args, dict) or not set(schema["required"]) <= args.keys() <= schema["properties"].keys():
        raise AgentProtocolError
    for key, value in args.items():
        expected = schema["properties"][key]["type"]
        if expected == "string" and (not isinstance(value, str) or not value.strip() or len(value) > 500):
            raise AgentProtocolError
        if expected == "integer" and type(value) is not int:
            raise AgentProtocolError
    return name, args


# Payment validation is separate from intent handling. When the evidence is ambiguous,
# the model gets a tool error and can ask the user to enter an exact name or amount.
_NUMBER = re.compile(r"(?<![\w.,])([−-]?(?:\d{1,3}(?:[ \u00a0\u202f]\d{3})+|\d+)(?:[.,]\d+)?)(?![\d.,])"
                     r"\s*(тыс(?:яч[а-я]*)?|млн|миллион[а-я]*|млрд|миллиард[а-я]*)?", re.I)


def _payment_evidence(texts, partners, selected, minor):
    seen_amounts = []
    seen_partners = set()
    for text in texts:
        amounts = []
        for match in _NUMBER.finditer(text):
            value, scale = match.groups()
            value = Decimal("".join(value.split()).replace("−", "-").replace(",", "."))
            if scale:
                power = 3 if scale.lower().startswith("тыс") else 9 if scale.lower().startswith(("млрд", "миллиард")) else 6
                value *= 10 ** power
            amounts.append(value * 100)
        if amounts:
            seen_amounts = amounts
        words = re.findall(r"[^\W_]+", text.casefold())
        matches = set()
        for partner in partners:
            tokens = re.findall(r"[^\W_]+", partner["name"].casefold())
            # Also recognize a declined final word in a Russian business name.
            for i in range(len(words) - len(tokens) + 1):
                fragment = words[i:i + len(tokens)]
                if not tokens or fragment[:-1] != tokens[:-1]:
                    continue
                actual, canonical = fragment[-1], tokens[-1]
                width = len(canonical) - int(canonical.endswith(("а", "я")))
                if (actual == canonical or (width >= 3 and re.fullmatch(r"[а-яё]+", canonical)
                        and actual.startswith(canonical[:width]) and len(actual) <= len(canonical) + 2)):
                    matches.add(partner["name"])
                    break
        if matches:
            seen_partners = matches
    if seen_partners != {selected}:
        return "Попросите пользователя указать одно точное имя получателя из справочника."
    if seen_amounts != [minor]:
        return "Попросите пользователя указать одну точную сумму цифрами."
    return None


class BankTools:
    """Expose reads and reversible previews only; commit a single draft after a successful turn."""

    def __init__(self, bank, sid, state, list_documents, evidence_messages):
        self.bank = bank
        self.sid = sid
        self.list_documents = list_documents
        self.evidence_messages = evidence_messages
        self.steps = []
        self.sources = []
        self.fields = {}
        self.staged = None
        self.references = {}
        shown = state.get("last", {}).get("transaction") or state.get("last_transaction")
        if shown:
            self.references[shown["id"]] = shown
        self.snapshot = None

    def account(self):
        if self.snapshot is None:
            self.snapshot = self.bank.snapshot(self.sid)
        return self.snapshot

    def evidence(self, label, step, result):
        self.steps.append(step)
        if label not in self.sources:
            self.sources.append(label)
        return result

    def use(self, name, args):
        if name == "list_documents":
            if self.list_documents is None:
                return {"error": "Список документов доступен в разделе «Документы»."}
            keys = ("id", "title", "date", "number", "status", "body", "signed_at")
            docs = [{k: row[k] for k in keys if k in row} for row in self.list_documents(self.sid)]
            return self.evidence("API документов", "Проверил список документов и статусы подписания.",
                                 {"documents": docs, "signing": "Вручную в разделе «Документы»."})
        snap = self.account()
        if name == "get_account":
            return self.evidence("API счёта", "Получил состояние счёта.",
                                 {k: snap[k] for k in ("business", "currency", "balance", "draft")})
        if name == "list_counterparties":
            return self.evidence("API контрагентов", "Открыл справочник получателей.",
                                 {"currency": snap["currency"], "counterparties": snap["counterparties"]})
        if name == "get_statement":
            limit = args.get("limit", 10)
            start, end = args.get("start", ""), args.get("end", "")
            try:
                for boundary in (start, end):
                    if boundary and date.fromisoformat(boundary).isoformat() != boundary:
                        raise ValueError
            except ValueError:
                return {"error": "Укажите даты периода в формате YYYY-MM-DD."}
            if ((start and end and start > end) or not 1 <= limit <= 30
                    or args.get("direction") not in {None, "in", "out"}):
                return {"error": "Проверьте границы периода, направление операции и лимит строк."}
            needle = args.get("counterparty", "").casefold()
            rows = [row for row in snap["transactions"] if (not start or row["date"] >= start)
                    and (not end or row["date"] <= end) and (not args.get("direction") or row["direction"] == args["direction"])
                    and needle in row["counterparty"].casefold()]
            totals = {side: sum(r["amount"] for r in rows if r["direction"] == side) for side in ("in", "out")}
            result = {"transactions": rows[:limit], "count": len(rows), "totals": totals, "currency": snap["currency"]}
            self.references.update((r["id"], r) for r in rows[:limit] if r["direction"] == "out")
            return self.evidence("API выписки", f"Отобрал операции по фильтру и подсчитал обороты по {len(rows)} записям.", result)
        if name == "get_forecast":
            today = date.fromisoformat(snap["as_of"])
            through = today.replace(day=calendar.monthrange(today.year, today.month)[1]).isoformat()
            items = [item for item in snap["scheduled"] if today.isoformat() <= item["date"] <= through]
            total = sum(item["amount"] for item in items)
            forecast = {"balance": snap["balance"], "scheduled": total, "remaining": snap["balance"] - total,
                        "currency": snap["currency"], "through": through,
                        "assumption": "Учтены только известные плановые списания до конца месяца.",
                        "missing": "Данных о внеплановых расходах и будущих поступлениях нет."}
            self.fields["forecast"] = forecast
            return self.evidence("API счёта и графика списаний", "Вычел известные списания из текущего остатка.",
                                 {**forecast, "items": items})
        if name == "search_payments":
            values = self.bank.search(self.sid, **args)
            # A substring may match multiple names; do not silently select a recipient.
            names = sorted({row["counterparty"] for row in values})
            if len(names) > 1:
                result = {"ambiguous": names}
            elif values:
                tx = values[0]
                self.references[tx["id"]] = tx
                self.fields["transaction"] = tx
                result = {"transaction": tx, "currency": snap["currency"]}
            else:
                result = {"transaction": None}
            return self.evidence("API поиска операций", f"Проверил исходящие операции по запросу «{args['counterparty']}».", result)
        if snap["draft"]:
            return {"error": "Уже есть открытый черновик. Проверьте его и подтвердите или отмените вручную.",
                    "active_draft": snap["draft"]}
        if self.staged:
            raise AgentProtocolError
        if name == "prepare_repeat":
            tx = self.references.get(args["source_id"])
            if not tx:
                return {"error": "Сначала найдите или покажите пользователю исходный платёж."}
            candidate = {k: tx[k] for k in ("counterparty", "amount", "purpose", "account")}
            candidate["source_id"] = tx["id"]
        else:
            if args["currency"] != snap["currency"]:
                return {"error": "Валюта должна совпадать с валютой счёта.", "currency": snap["currency"]}
            value = args["amount_major"]
            if not re.fullmatch(r"(?:0|[1-9][0-9]{0,9})\.[0-9]{2}", value):
                return {"error": "Укажите положительную сумму в основных единицах с двумя знаками после точки."}
            minor = int(Decimal(value) * 100)
            if not 0 < minor <= MAX_AMOUNT:
                return {"error": "Укажите положительную сумму в пределах лимита банковского API."}
            partner = next((p for p in snap["counterparties"] if p["name"] == args["counterparty"]), None)
            if not partner:
                return {"error": "Получатель отсутствует в справочнике. Уточните имя."}
            error = _payment_evidence(self.evidence_messages, snap["counterparties"], partner["name"], minor)
            if error:
                return {"error": error}
            candidate = {"counterparty": partner["name"], "account": partner["account"],
                         "amount": minor, "purpose": args["purpose"]}
        self.staged = candidate
        return self.evidence("API черновиков", "Проверил реквизиты для черновика.",
                             {**candidate, "currency": snap["currency"], "execution": "awaits_user_confirmation"})

    def finish(self, text):
        if self.staged:
            args = {k: v for k, v in self.staged.items() if k != "account"}
            self.fields["draft"] = self.bank.create_draft(self.sid, **args)
            self.steps.append("Сохранил черновик для проверки пользователем.")
        elif "forecast" in self.fields:
            self.bank.record(self.sid, "forecast.calculated", self.fields["forecast"])
        return _reply(text, self.steps, " → ".join(self.sources), engine="openrouter", money_format="major", **self.fields)


def _facts(reply):
    return {key: reply[key] for key in ("draft", "transaction", "forecast", "steps", "source") if reply.get(key)}


def _context(state, currency):
    # Rebuild historic context from structured receipts. Old generated prose can
    # already contain the scaling mistake and must not be used as evidence.
    context = {key: state[key] for key in ("pending", "last_transaction") if state.get(key)}
    last = _facts(state.get("last", {}))
    if last:
        context["last"] = last
    return _model_data(context, currency)


def _history(rows, currency):
    for row in rows[-12:]:
        role = row.get("role")
        text = row.get("text", row.get("content"))
        if role not in {"user", "assistant"} or not isinstance(text, str):
            continue
        if role == "assistant":
            facts = _facts(row)
            if any(key in facts for key in ("draft", "transaction", "forecast")):
                text = _json(_model_data(facts, currency))
            elif "money_format" not in row and any(char.isdigit() for char in text):
                # Old prose with numbers has no reliable unit metadata.
                continue
        yield {"role": role, "content": text}


def _remember(state, message, reply, evidence=()):
    history = list(state.get("history", []))[-10:]
    history.extend([{"role": "user", "content": message},
                    {"role": "assistant", "content": reply["text"], "money_format": "major", **_facts(reply)}])
    result = {"last": reply, "history": history, "evidence": list(evidence)[-5:]}
    transaction = reply.get("transaction") or state.get("last_transaction") or state.get("last", {}).get("transaction")
    if transaction:
        result["last_transaction"] = transaction
    return result


def _decision(bank, sid, confirm, displayed, state, message):
    active = bank.snapshot(sid)["draft"]
    if not active:
        return _reply("Нет черновика для подтверждения."), state
    if displayed != active["id"]:
        return _reply("Проверьте актуальный черновик, затем подтвердите или отмените платёж.",
                      source="API черновиков", draft=active), state
    draft = bank.decide(sid, displayed, confirm)
    reply = _reply("Платёж отправлен в симуляторе." if confirm else "Черновик отменён.",
                   ["Сверил идентификатор показанного черновика и записал решение пользователя."],
                   "API решений по черновикам", draft=draft)
    return reply, _remember(state, message, reply)


def respond(bank, session_id, message, state, *, displayed_draft_id=None, list_documents=None, history=None):
    """Handle a turn. Native model tools cannot send money or sign documents."""
    state = state or {}
    if not isinstance(message, str) or not message.strip():
        return _reply("Введите запрос в чате."), state
    raw = message.strip()
    try:
        answer = raw.casefold().rstrip(".!")
        if answer in {"да", "нет"} and (displayed_draft_id or bank.snapshot(session_id)["draft"]):
            return _decision(bank, session_id, answer == "да", displayed_draft_id, state, raw)
        evidence = [*state.get("evidence", [])[-5:], raw]
        toolkit = BankTools(bank, session_id, state, list_documents, evidence)
        snap = toolkit.account()
        try:
            policy = _PROMPT_PATH.read_text(encoding="utf-8").strip()
        except (OSError, UnicodeError):
            policy = ""
        if not policy:
            return _reply("Инструкции помощника недоступны. Проверьте конфигурацию сервера."), state
        messages = [{"role": "system", "content": policy},
                    {"role": "system", "content": f"Дата счёта: {snap['as_of']}. Часовой пояс: {snap['timezone']}. Валюта: {snap['currency']}."}]
        messages.extend(_history(state.get("history", []) if history is None else history, snap["currency"]))
        context = _context(state, snap["currency"])
        if context:
            messages.append({"role": "user", "content": "Сохранённые данные предыдущего хода:\n" + _json(context)})
        messages.append({"role": "user", "content": raw})
        deadline = time.monotonic() + 38
        calls_seen = set()
        for _ in range(6):
            remaining = deadline - time.monotonic()
            if remaining < 1:
                break
            turn = run_turn(messages, TOOLS, timeout=min(remaining, 20))
            calls = turn.get("tool_calls") or []
            if not calls:
                result = turn.get("content")
                if not isinstance(result, str) or not result.strip():
                    raise AgentProtocolError
                reply = toolkit.finish(result.strip())
                return reply, _remember(state, raw, reply, [] if toolkit.fields else evidence)
            if len(calls_seen) + len(calls) > 10:
                raise AgentProtocolError
            messages.append(turn)
            for call in calls:
                if call["id"] in calls_seen:
                    raise AgentProtocolError
                calls_seen.add(call["id"])
                name, args = _arguments(call)
                result = toolkit.use(name, args)
                bank.record(session_id, "assistant.tool", {"tool": name, "success": "error" not in result})
                messages.append({"role": "tool", "tool_call_id": call["id"], "content": _json(_model_data(result, snap["currency"]))})
        return _reply("Помощник не завершил запрос вовремя. Уточните задачу и повторите запрос."), state
    except OpenRouterError as err:
        return _reply(str(err), source="OpenRouter", engine="unavailable"), state
    except AgentProtocolError:
        return _reply("Модель вернула некорректный вызов инструмента. Повторите запрос.", source="OpenRouter"), state
    except BankError as err:
        return _reply(f"{err} Проверьте реквизиты и повторите запрос.", source="Банковский симулятор"), state
    except sqlite3.Error:
        return _reply("Хранилище временно недоступно. Проверьте журнал и повторите запрос."), state
