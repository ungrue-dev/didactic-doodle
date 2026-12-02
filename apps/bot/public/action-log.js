// Each wire value names one observed outcome. Free-form payloads never enter the log.
const labels = Object.freeze({
  workspace_review_ready:'Подготовил предложение для вашей проверки',
  workspace_review_unavailable:'Уточнил условия — предложение не подготовлено',
  workspace_review_unknown:'Подготовка предложения — результат не подтверждён',
  monthly_cashflow_read:'Проверил месячный прогноз остатка',
  monthly_cashflow_unknown:'Месячный прогноз — результат не получен',
  balance_floors_read:'Проверил настройки порогов остатка',
  balance_floors_unknown:'Пороги остатка — результат не получен',
  documents_read:'Проверил список документов',
  documents_unknown:'Список документов — результат не получен',
  document_read:'Прочитал документ в банке',
  document_missing:'Проверил документ — документ не найден',
  document_unknown:'Чтение документа — результат не получен',
  receipts_read:'Проверил список квитанций',
  receipts_unknown:'Список квитанций — результат не получен',
  receipt_read:'Проверил квитанцию',
  receipt_missing:'Проверил квитанцию — квитанция не найдена',
  receipt_unknown:'Проверка квитанции — результат не получен',
  pending_drafts_read:'Проверил список переводов на подтверждении',
  pending_drafts_unknown:'Переводы на подтверждении — результат не получен',
  promises_unknown: 'Запросил план-поступления — результат не получен',
  promise_unknown: 'Регистрация план-поступления — результат не подтверждён банком',
  promise_preview: 'Подготовил карточку план-поступления для решения пользователя',
  promise_saved: 'Зарегистрировал план-поступление',
  promises_read: 'Проверил список план-поступлений',
  forecast_read: 'Проверил прогноз поступлений за неделю и месяц',
  accounts_read: 'Проверил счета и остатки',
  accounts_empty: 'Проверил счета — счетов нет',
  accounts_unknown: 'Проверка счетов и остатков — результат не получен',
  payees_read: 'Проверил справочник — получатели найдены',
  payees_empty: 'Проверил справочник — получателей нет',
  payees_unknown: 'Поиск получателей — результат не получен',
  transactions_read: 'Проверил историю — операции найдены',
  transactions_empty: 'Проверил историю — операций нет',
  transactions_unknown: 'Поиск операций — результат не получен',
  reference_found: 'Нашёл указанную операцию и сверил условия',
  reference_unavailable: 'Проверил операцию — использовать её для перевода не удалось',
  reference_unknown: 'Проверка операции — результат не получен',
  status_read: 'Проверил статус черновика',
  status_unknown: 'Проверка статуса черновика — результат не получен',
  terms_collected: 'Собрал условия перевода',
  terms_ready: 'Проверил условия перевода',
  terms_incomplete: 'Проверил условия — нужно уточнение',
  terms_insufficient: 'Проверил остаток — недостаточно средств',
  terms_unknown: 'Проверка условий — результат не получен',
  terms_cleared: 'Сбросил условия текущего поручения',
  terms_clear_checked: 'Проверил команду остановки сбора реквизитов',
  draft_created: 'Создал черновик перевода',
  draft_rejected: 'Банк отклонил запрос на подготовку черновика',
  draft_unknown: 'Подготовка черновика — банк не подтвердил результат',
  awaiting_confirmation: 'Черновик ожидает вашего подтверждения'
});

/** @typedef {keyof typeof labels} ActionEvent */
export function actionLogFields(events) {
  if (!Array.isArray(events)) return {};
  const actionLog = events.filter(code => typeof code === 'string' && Object.hasOwn(labels, code));
  return actionLog.length ? {actionLog} : {};
}

export function renderActionLog(parent, events) {
  const {actionLog} = actionLogFields(events);
  if (!actionLog) return;
  const details = document.createElement('details');
  details.className = 'agent-actions';
  const summary = document.createElement('summary');
  summary.textContent = 'Действия агента';
  const list = document.createElement('ol');
  for (const event of actionLog) {
    const item = document.createElement('li');
    item.textContent = labels[event];
    list.append(item);
  }
  details.append(summary, list);
  parent.append(details);
}
