import json
import os
from decimal import Decimal
import unittest
from unittest.mock import patch

from bank import Bank, BankError
from dialogue import respond
from openrouter_client import OpenRouterError


def display(amount, currency):
    return f"{Decimal(amount) / 100:.2f} {currency}"


def say(text):
    return {"role": "assistant", "content": text}


def invoke(name, **args):
    return {"role": "assistant", "content": None, "tool_calls": [
        {"id": "call-" + name, "type": "function",
         "function": {"name": name, "arguments": json.dumps(args)}}]}


class AgentTest(unittest.TestCase):
    def setUp(self):
        self.bank = Bank(":memory:")
        self.addCleanup(self.bank.close)
        self.state = {}
        self.sid = "demo"

    def turn(self, raw, *replies, **options):
        with patch("dialogue.run_turn", side_effect=replies) as llm:
            answer, self.state = respond(self.bank, self.sid, raw, self.state, **options)
        self.assertEqual(llm.call_count, len(replies))
        return answer, llm

    def test_freeform_search_and_repeat(self):
        snap = self.bank.snapshot(self.sid)
        tx = next(row for row in snap["transactions"] if row["direction"] == "out")
        self.turn("Сверим вчерашнюю отгрузку?", say("Как называется поставщик?"))
        answer, llm = self.turn(tx["counterparty"],
                                invoke("search_payments", counterparty=tx["counterparty"]), say("Вот найденная оплата."))
        self.assertIn("Как называется поставщик?", str(llm.call_args_list[0]))
        self.assertEqual(answer["transaction"]["id"], tx["id"])
        self.assertEqual(json.loads(llm.call_args.args[0][-1]["content"])["transaction"],
                         {**tx, "amount": display(tx["amount"], snap["currency"])})
        self.assertIn("API поиска операций", answer["source"])
        self.assertIn({"tool": "search_payments", "success": True},
                      [e["details"] for e in self.bank.audit(self.sid) if e["event"] == "assistant.tool"])
        _, model = self.turn("Ещё один такой же", invoke("prepare_repeat", source_id=tx["id"]), say("Проверьте повтор."))
        self.assertEqual(json.loads(model.call_args.args[0][-1]["content"])["amount"], display(tx["amount"], snap["currency"]))
        draft = self.state["last"]["draft"]
        self.assertEqual(draft["source_id"], tx["id"])
        for shown in [None, "stale"]:
            self.turn("Да", displayed_draft_id=shown)
            self.assertEqual(self.bank.snapshot(self.sid)["balance"], snap["balance"])
        done, _ = self.turn("Да", displayed_draft_id=draft["id"])
        self.assertEqual(done["draft"]["status"], "confirmed")
        self.assertEqual(self.bank.snapshot(self.sid)["balance"], snap["balance"] - draft["amount"])
        self.turn("Да", displayed_draft_id=draft["id"])
        self.assertEqual(self.bank.snapshot(self.sid)["balance"], snap["balance"] - draft["amount"])

    def test_clarification_yes_goes_to_model(self):
        answer, _ = self.turn("да", say("Проверю указанную дату."))
        self.assertEqual(answer["engine"], "openrouter")

    def test_forecast(self):
        answer, llm = self.turn("Тонкий лёд под ногами или дотянем?", invoke("get_forecast"), say("Хватит на плановые расходы."))
        result = json.loads(llm.call_args.args[0][-1]["content"])
        self.assertEqual((result["balance"], result["scheduled"], result["remaining"]),
                         ("3000.00 BYN", "2200.00 BYN", "800.00 BYN"))
        self.assertEqual([r["amount"] for r in result["items"]], ["1200.00 BYN", "1000.00 BYN"])
        self.assertEqual(answer["forecast"]["remaining"], 80000)
        self.assertEqual(answer["forecast"]["through"], result["through"])
        explanation, prompt = self.turn("Откуда такая уверенность?", say("В расчёте только известные списания."))
        self.assertIn("forecast", str(prompt.call_args))
        self.assertIn("известные", explanation["text"])

    def test_arbitrary_counterparty_currency_and_clarification(self):
        snapshot = self.bank.snapshot(self.sid)
        snapshot.update(currency="EUR", counterparties=[{"name":"Kite Studio","account":"SYN-77"}])
        args = dict(counterparty="Kite Studio", amount_major="67.00", currency="EUR", purpose="Бумага")
        with patch.object(self.bank, "snapshot", return_value=snapshot), patch.object(self.bank, "create_draft") as save:
            save.return_value = {"id":"d", **args, "account":"SYN-77", "status":"pending"}
            for raw in ("Подготовь 67", "Kite Studio — 67 или 68"):
                result, llm = self.turn(raw, invoke("prepare_payment", **args), say("Уточните реквизиты."))
                self.assertIn("error", json.loads(llm.call_args.args[0][-1]["content"]))
                save.assert_not_called()
            result, _ = self.turn("Именно 67", invoke("prepare_payment", **args), say("Проверьте черновик."))
            save.assert_called_once_with(self.sid, counterparty="Kite Studio", amount=6700, purpose="Бумага")
            self.assertEqual(result["draft"]["account"], "SYN-77")

    def test_missing_model_and_failure_after_preview_never_commit(self):
        with patch.dict(os.environ, {"OPENROUTER_API_KEY": "", "OPEN_ROUTER_API_KEY": ""}):
            reply, state = respond(self.bank, self.sid, "Что с отгрузкой?", self.state)
            self.assertEqual(reply["engine"], "unavailable")
            self.assertIn("OPENROUTER_API_KEY", reply["text"])
            self.assertEqual(state, {})
        partner = self.bank.snapshot(self.sid)["counterparties"][0]
        self.turn(f"Для {partner['name']} 27 за бумагу", invoke("prepare_payment", counterparty=partner["name"],
                  amount_major="27.00", currency=self.bank.snapshot(self.sid)["currency"], purpose="за бумагу"),
                  OpenRouterError("Сервис временно недоступен."))
        self.assertIsNone(self.bank.snapshot(self.sid)["draft"])

    def test_refusal_unknown_tool_and_invented_source(self):
        result, _ = self.turn("Подпиши за меня", invoke("sign_document", id="123"))
        self.assertIn("некорректный", result["text"])
        result, llm = self.turn("Повторить", invoke("prepare_repeat", source_id="made-up"), say("Нужен исходный платёж."))
        self.assertIn("error", json.loads(llm.call_args.args[0][-1]["content"]))
        self.assertIsNone(self.bank.snapshot(self.sid)["draft"])

    def test_documents_and_history(self):
        docs = lambda sid: [{"id":"x","title":"Договор","status":"pending","revision":"private-token"}]
        history = [{"role":"user","text":"Предыдущая реплика"}, {"role":"assistant","text":"Уточните документ."}]
        reply, llm = self.turn("Как поживает он?", invoke("list_documents"), say("Договор ожидает подписи."),
                               list_documents=docs, history=history)
        prompt = llm.call_args.args[0]
        self.assertIn("Предыдущая реплика", str(prompt))
        self.assertNotIn("private-token", str(prompt))
        self.assertEqual("pending", json.loads(prompt[-1]["content"])["documents"][0]["status"])
        self.assertEqual(reply["source"], "API документов")

    def test_statement_totals_cover_all_matching_rows(self):
        incoming = [t for t in self.bank.snapshot(self.sid)["transactions"] if t["direction"] == "in"]
        self.assertGreater(len(incoming), 1)
        reply, llm = self.turn("Откуда приходила выручка?", invoke("get_statement", direction="in", limit=1),
                               say("Рассчитал оборот."))
        result = json.loads(llm.call_args.args[0][-1]["content"])
        self.assertEqual(result["totals"]["in"], display(sum(t["amount"] for t in incoming), result["currency"]))
        self.assertEqual(result["totals"]["out"], display(0, result["currency"]))
        self.assertEqual(result["transactions"][0]["amount"], display(incoming[0]["amount"], result["currency"]))
        self.assertEqual(result["count"], len(incoming))
        self.assertEqual(len(result["transactions"]), 1)
        self.assertEqual(reply["source"], "API выписки")

    def test_banking_failure_via_agent(self):
        with patch.object(self.bank, "search", side_effect=BankError("Сервис поиска временно недоступен.")):
            reply, _ = self.turn("Поищи", invoke("search_payments", counterparty="Контрагент"))
        self.assertIn("временно недоступен", reply["text"])

    def test_partial_amount_and_open_draft_money(self):
        snap = self.bank.snapshot(self.sid)
        name = snap["counterparties"][0]["name"]
        args = dict(counterparty=name, amount_major="4.80", currency=snap["currency"], purpose="Товар")
        for value in ("0.00", "-4.80", "4.801", "4", "4.8", "4e2"):
            answer, model = self.turn(f"{name} {value}", invoke("prepare_payment", **{**args,"amount_major":value}), say("Уточните."))
            self.assertIn("error", json.loads(model.call_args.args[0][-1]["content"]))
            self.assertIsNone(self.bank.snapshot(self.sid)["draft"])
        reply, model = self.turn(f"{name} 4,80", invoke("prepare_payment", **args), say("Можно проверить."))
        self.assertEqual(json.loads(model.call_args.args[0][-1]["content"])["amount"], "4.80 BYN")
        self.assertEqual(reply["draft"]["amount"], 480)
        _, model = self.turn("Что готово?", invoke("get_account"), say("Есть черновик."))
        result = json.loads(model.call_args.args[0][-1]["content"])
        self.assertEqual((result["balance"], result["draft"]["amount"]), ("3000.00 BYN", "4.80 BYN"))
        _, model = self.turn("Еще один?", invoke("prepare_payment", **args), say("Уже есть черновик."))
        self.assertEqual(json.loads(model.call_args.args[0][-1]["content"])["active_draft"]["amount"], "4.80 BYN")

    def test_negative_forecast_and_legacy_context(self):
        bad_prose = "На известные списания хватит 80000 BYN из 300000 BYN."
        self.state = {"last": {"text":bad_prose,"forecast":{"balance":300000,"remaining":80000,"scheduled":220000}},
                      "pending":{"intent":"pay","amount":480}, "last_transaction":{"id":"a","amount":1}}
        history = [{"role":"assistant","text":bad_prose}, {"role":"assistant","text":bad_prose,
                   "forecast":{"balance":300000,"remaining":80000,"scheduled":220000}}]
        snap = self.bank.snapshot(self.sid)
        snap.update(balance=0, currency="EUR", scheduled=[{"date":snap["as_of"],"amount":45}])
        with patch.object(self.bank, "snapshot", return_value=snap):
            answer, model = self.turn("Что если?", invoke("get_forecast"), say("Дефицит."), history=history)
        messages = model.call_args.args[0]
        self.assertNotIn(bad_prose, str(messages))
        self.assertNotIn("300000", str(messages))
        self.assertNotIn("80000", str(messages))
        self.assertIn("0.01 EUR", str(messages))
        self.assertIn("4.80 EUR", str(messages))
        self.assertIn("800.00 EUR", str(messages))
        result = json.loads(messages[-1]["content"])
        self.assertEqual((result["balance"], result["remaining"]), ("0.00 EUR", "-0.45 EUR"))
        self.assertEqual(answer["forecast"]["remaining"], -45)
