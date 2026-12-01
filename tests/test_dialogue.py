import os
import sqlite3
import unittest
from unittest.mock import patch

from bank import Bank
from dialogue import respond
from openrouter_client import OpenRouterError


class AgentTest(unittest.TestCase):
    def setUp(self):
        self.bank = Bank(":memory:")
        self.addCleanup(self.bank.close)
        env = patch.dict(os.environ, {"OPENROUTER_API_KEY": ""})
        env.start()
        self.addCleanup(env.stop)
        self.state = {}

    def send(self, message, draft=None):
        answer, self.state = respond(self.bank, "demo", message, self.state, displayed_draft_id=draft)
        return answer

    def test_find_repeat_confirm_once(self):
        self.assertIn("Уточните контрагента", self.send("Найди последний платёж поставщику")["text"])
        result = self.send("Линии")
        self.assertEqual(result["transaction"]["amount"], 48000)
        self.assertIn("API", result["source"])
        draft = self.send("Повтори его")["draft"]
        self.assertEqual(draft["source_id"], result["transaction"]["id"])
        self.assertTrue(all(str(draft[k]) in self.state["last"]["text"] for k in ("account", "purpose", "counterparty")))
        for text, displayed in [("", draft["id"]), ("конечно", draft["id"]), ("да", None), ("да", "other")]:
            self.send(text, displayed)
            self.assertEqual(self.bank.snapshot("demo")["balance"], 300000)
        self.assertEqual(self.send("Да",draft["id"])["draft"]["status"], "confirmed")
        self.send("Да", draft["id"])
        self.assertEqual(self.bank.snapshot("demo")["balance"], 252000)
        self.assertEqual(sum(log["event"] == "payment.executed" for log in self.bank.audit("demo")), 1)

    def test_decline_and_forecast_explain(self):
        draft = self.send("Повтори последний платёж Маяку")["draft"]
        self.assertEqual(self.send("нет", draft["id"])["draft"]["status"], "cancelled")
        answer = self.send("Хватит ли денег до конца месяца?")
        self.assertEqual(answer["forecast"]["remaining"], 80000)
        for word in ("800 BYN", "2 200 BYN", "3 000 BYN", "Предполагаю"):
            self.assertIn(word, answer["text"])
        self.assertIn("Вычел", self.send("Почему ты так решил?")["text"])

    def test_new_payment_validation(self):
        self.assertIn("контрагента", self.send("Переведи денег")["text"])
        self.assertIn("сумму", self.send("Клевер")["text"])
        self.assertIn("больше нуля", self.send("-8")["text"])
        draft = self.send("1 212,50 BYN")["draft"]
        self.assertEqual((draft["amount"], draft["counterparty"]), (121250, "Клевер"))

    def test_period_change_after_empty_search(self):
        first = self.send("Найди платёж Линии за 2001-01-01")
        self.assertIn("не найдены", first["text"])
        date = self.bank.search("demo", "Линия")[0]["date"]
        self.assertEqual(self.send(date)["transaction"]["amount"], 48000)

    def test_absent_partner(self):
        answer = self.send("Найди платеж «Океан»")
        self.assertIn("не найдены", answer["text"])
        self.assertEqual(self.send("Линия")["transaction"]["counterparty"], "Линия")

    @patch.dict(os.environ, {"OPENROUTER_API_KEY": "demo-test"})
    @patch("dialogue.complete")
    def test_model_roles(self, model):
        model.return_value = '{"intent":"forecast"}'
        self.assertEqual(self.send("какова ликвидность")["engine"], "openrouter")
        self.assertEqual(model.call_args.args[0][0]["role"], "system")
        model.return_value = '{"intent":"pay","counterparty":"Маяк"}'
        self.assertNotIn("draft", self.send("отправь 3"))
        model.side_effect = OpenRouterError("Проверьте ключ.")
        self.assertIn("локально", self.send("Прогноз")["notice"])
        model.reset_mock()
        self.send("Да", "wrong")
        model.assert_not_called()

    @patch.dict(os.environ, {"OPENROUTER_API_KEY": "demo-test"})
    @patch("dialogue.complete", return_value='{"intent":"confirm"}')
    def test_malformed_model_decision(self, model):
        draft = self.send("Повтори платеж Линии")["draft"]
        self.assertEqual(draft["status"], "pending")
        model.reset_mock()
        self.send("давайте", draft["id"])
        self.send("почему", draft["id"])
        model.assert_not_called()
        self.assertEqual(self.bank.snapshot("demo")["balance"], 300000)

    def test_bank_unavailable(self):
        with patch.object(self.bank, "search", side_effect=sqlite3.OperationalError("locked")):
            answer = self.send("Найди платёж Линии")
        self.assertIn("повторите запрос", answer["text"])

    def test_multiple_candidates_choose_before_drafting(self):
        reply = self.send("Переведи 5 BYN Линии или Маяку за бумагу")
        self.assertIn("Какого выбрать?", reply["text"])
        draft = self.send("Маяк")["draft"]
        self.assertEqual((draft["amount"], draft["purpose"], draft["counterparty"]), (500, "за бумагу", "Маяк"))

    def test_multiple_amounts_need_clarification(self):
        self.assertIn("несколько чисел", self.send("Оплати Линии 100 или 150")["text"])
        self.assertEqual(self.send("150")["draft"]["amount"], 15000)

    def test_exact_repeat_same_day(self):
        def pay(amount):
            draft = self.bank.create_draft("demo", "Линия", amount, "За бумагу")
            self.bank.decide("demo", draft["id"], True)
        pay(100)
        shown = self.send("Найди платёж Линии")["transaction"]
        pay(500)
        repeat = self.send("Повтори его")["draft"]
        self.assertEqual((repeat["source_id"], repeat["amount"]), (shown["id"], 100))

    def test_manual_payment_and_preserve_purpose(self):
        draft = self.send("Переведи 480 Линии за бумагу")["draft"]
        self.assertEqual((draft["amount"], draft["purpose"]), (48000, "за бумагу"))
        self.send("Нет", draft["id"])
        self.assertIn("сумму", self.send("Переведи Линии за бумагу")["text"])
        self.assertEqual(self.send("480")["draft"]["purpose"], "за бумагу")

    @patch.dict(os.environ, {"OPENROUTER_API_KEY": "demo-test"})
    @patch("dialogue.complete")
    def test_documents_are_reviewed_separately(self, model):
        for phrase in ("Подпиши документ", "Какие документы надо подписать?", "Открой документы"):
            self.assertIn("раздел «Документы»", self.send(phrase)["text"])
        model.assert_not_called()
        self.assertEqual(self.bank.snapshot("demo")["balance"], 300000)

    def test_scaled_amount_needs_full_number(self):
        for amount in ("5 тысяч", "5 тыс.", "5тыс", "1,5 млн"):
            with self.subTest(amount=amount):
                reply = self.send(f"Переведи {amount} Линии за бумагу")
                self.assertIn("полную сумму", reply["text"])
                self.assertIsNone(self.bank.snapshot("demo")["draft"])
        draft = self.send("5 000")["draft"]
        self.assertEqual((draft["amount"], draft["purpose"], draft["counterparty"]),
                         (500000, "за бумагу", "Линия"))
