'use strict';

const $ = selector => document.querySelector(selector);
const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
const icons = {
  layers:'<path d="m3 9 9-5 9 5-9 5zM4 13l8 5 8-5M4 17l8 5 8-5"/>',
  store:'<path d="M4 10v10h16V10M3 9l2-5h14l2 5M3 9q2 5 6 0 3 5 6 0 4 5 6 0M9 20v-6h5v6"/>',
  overview:'<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
  operations:'<path d="M3 7h17m-4-4 4 4-4 4M21 17H4m4-4-4 4 4 4"/>',
  documents:'<path d="M6 3h8l5 5v13H6zM14 3v6h5M9 13h7M9 17h5"/>',
  journal:'<path d="M3 11a9 9 0 1 1 2.5 7M3 5v6h6M12 7v5l3 2"/>',
  calendar:'<rect x="3" y="5" width="18" height="16" rx="3"/><path d="M7 3v4m10-4v4M3 10h18"/>',
  spark:'<path d="m11 3 1.8 5.2L18 10l-5.2 1.8L11 17l-1.8-5.2L4 10l5.2-1.8zM19 14l.9 2.4L22 17l-2.1.8L19 20l-.8-2.2L16 17l2.2-.6z"/>',
  wave:'<path d="M3 17h5v-4h5V8h4V5h4"/>',
  check:'<path d="m5 12 4 4L19 6"/>',
  tick:'<circle cx="12" cy="12" r="9"/><path d="m8 12 3 3 5-6"/>',
  info:'<circle cx="12" cy="12" r="9"/><path d="M12 11v5m0-9v.5"/>',
  wallet:'<path d="M4 8V5l13-2v4M4 7h15a1 1 0 0 1 1 1v12H4a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2zM20 11h-5v5h5"/>',
  chev:'<path d="m9 6 6 6-6 6"/>', up:'<path d="M12 20V4m-6 6 6-6 6 6"/>',
  search:'<circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 5 5"/>',
  repeat:'<path d="M4 11V8a2 2 0 0 1 2-2h13m-4-4 4 4-4 4M20 13v3a2 2 0 0 1-2 2H5m4-4-4 4 4 4"/>',
  arrow:'<path d="M5 17 18 4m-9 0h9v9"/>', in:'<path d="M18 5 5 18m0-9v9h9"/>',
  box:'<path d="m3 7 9-4 9 4v10l-9 4-9-4zM3 7l9 5 9-5m-9 5v9M7 5l10 5"/>',
  close:'<path d="m6 6 12 12M18 6 6 18"/>', pen:'<path d="m4 20 1-5L16 4l4 4L9 19zM14 6l4 4"/>',
  clock:'<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>'
};
function icon(name) {
  return `<svg class="ico" viewBox="0 0 24 24" aria-hidden="true">${icons[name] || ''}</svg>`;
}
function hydrateIcons() {
  document.querySelectorAll('[data-icon]').forEach(node => { node.innerHTML = icon(node.dataset.icon); });
}
const pages = {
  overview:['Обзор','Обзор финансов','Деньги и обязательства вашего бизнеса'],
  operations:['Операции','Операции','Поступления и списания по счёту'],
  documents:['Документы','Документы','Проверьте документы и подпишите в демо-среде'],
  journal:['Журнал','Журнал действий','История обращений к сервисам и ваших подтверждений']
};
const quickActions = [
  ['search','Найти последний платёж','Найди мой последний платёж поставщику'],
  ['repeat','Повторить платёж','Повтори последний платёж поставщику'],
  ['wave','Посчитать остаток','Хватит ли денег до конца месяца?']
];
const formatter = new Intl.NumberFormat('ru-RU',{maximumFractionDigits:2});
const money = v => formatter.format(Number(v) / 100);
function dateText(value) {
  const calendarDate = /^\d{4}-\d{2}-\d{2}$/.test(value);
  const d = new Date(calendarDate ? value + 'T12:00:00' : value);
  return Number.isNaN(+d) ? String(value ?? '') : d.toLocaleDateString('ru-RU',{
    day:'numeric', month:'short', timeZone:calendarDate ? undefined : state.timezone
  });
}
function eventTime(value, compact = false) {
  const options = compact ? {day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'} : {};
  return new Date(value).toLocaleString('ru-RU',{...options,timeZone:state.timezone});
}
const dayISO = date => `${date.getFullYear()}-${String(date.getMonth()+1).padStart(2,'0')}-${String(date.getDate()).padStart(2,'0')}`;
let state = null, busy = false, pendingText = '', filterDirection = 'all', searchText = '', activeDialog = null;
function bankDate() {
  return new Date(state.as_of + 'T12:00:00');
}
if (/^\/embed\/?$/.test(location.pathname)) document.body.classList.add('embedded');
function route() {
  const key = location.hash.slice(1);
  return Object.hasOwn(pages,key) ? key : 'overview';
}
function renderNav() {
  const page = route();
  const waiting = state?.documents.filter(d => d.status === 'pending').length || 0;
  $('#nav').innerHTML = Object.entries(pages).map(([id,[label]]) => `<a class="navlink" href="#${id}" aria-label="${label}" ${id === page ? 'aria-current="page"' : ''}>${icon(id)}<span class="nav-label">${label}</span>${id === 'documents' && waiting ? `<span class="count">${waiting}</span>` : ''}</a>`).join('');
  $('#page-title').textContent = pages[page][1];
  $('#page-subtitle').textContent = pages[page][2];
  document.title = `${pages[page][1]} · Сальдо`;
}
function chart(rows) {
  const date = bankDate();
  const today = dayISO(date), end = dayISO(new Date(date.getFullYear(),date.getMonth()+1,0));
  const grid = [10,38,66].map(y => `<path d="M2 ${y}H298"/>`).join('');
  const totals = new Map();
  rows.forEach(row => totals.set(row.date,(totals.get(row.date) || 0)+row.amount));
  const x = day => Math.min(290,Math.max(10,10 + 280*(Date.parse(day)-Date.parse(today))/Math.max(86400000,Date.parse(end)-Date.parse(today))));
  const max = Math.max(1,state.balance), min = Math.min(0,state.balance-rows.reduce((n,r)=>n+r.amount,0));
  const y = n => 7 + 62 * (max-n)/(max-min);
  let balance = state.balance;
  let path = `M8 ${y(balance)}`;
  const dots = [];
  for (const [day,sum] of [...totals].sort(([a],[b])=>a.localeCompare(b))) {
    balance -= sum;
    path += ` H${x(day)} V${y(balance)}`;
    dots.push(`<circle cx="${x(day)}" cy="${y(balance)}" r="2.3" fill="#d3fa87"/>`);
  }
  path += ' H293';
  return `<div class="chart-wrap"><svg viewBox="0 0 300 78" preserveAspectRatio="none" role="img" aria-label="Прогноз изменения остатка от ${money(state.balance)} до ${money(balance)} ${escapeHtml(state.currency)}"><g stroke="#4d6e5e" stroke-width=".7" stroke-dasharray="2 4">${grid}</g><path d="${path} V76 H8 Z" fill="#d3fa87" opacity=".07"/><path d="${path}" class="chart-line" pathLength="1" fill="none" stroke="#d3fa87" stroke-width="2.6" stroke-linejoin="round"/>${dots.join('')}<circle cx="293" cy="${y(balance)}" r="4" stroke="#123a36" stroke-width="2" fill="#d3fa87"/></svg><div class="chart-axis"><span>${escapeHtml(dateText(today))}</span><span>${escapeHtml(dateText(end))}</span></div></div>`;
}
function scheduledThroughMonth() {
  const date = bankDate(), start = dayISO(date);
  const end = dayISO(new Date(date.getFullYear(),date.getMonth()+1,0));
  return {end,planned:state.scheduled.filter(r => r.date>=start && r.date<=end)};
}
function hero() {
  const {end,planned} = scheduledThroughMonth();
  const expense = planned.reduce((n,r)=>n+r.amount,0);
  const remaining = state.balance-expense;
  return `<article class="hero"><div class="card-head"><h2>${icon('wave')}Прогноз остатка</h2><span class="period">До ${dateText(end)}</span></div><div class="hero-middle"><div><div class="hero-amount">${money(remaining)} <small>${escapeHtml(state.currency)}</small></div><p class="hero-note">После запланированных списаний</p></div>${chart(planned)}</div><div class="hero-footer">${icon(remaining>=0?'tick':'info')}<span>${remaining>=0?'Средств на известные списания хватит':'На известные списания средств не хватит'}</span></div></article><div class="metrics">${metric('wallet','Баланс счёта',state.balance,'')}${metric('calendar','К списанию',expense,'blue')}</div>`;
}
function metric(i,label,val,color) {
  const start = i==='calendar' ? '<button class="metric metric-button" data-action="scheduled" aria-label="Посмотреть запланированные списания">' : '<div class="metric">';
  const end = i==='calendar' ? '</button>' : '</div>';
  return `${start}<div class="metric-top"><span class="tile-icon ${color}">${icon(i)}</span>${label}${i==='calendar'?icon('chev'):''}</div><div class="metric-value">${money(val)} <small>${escapeHtml(state.currency)}</small></div>${end}`;
}
function rows(transactions, filtered = false) {
  return transactions.map(t => {
    const incoming = t.direction==='in';
    const color = [...String(t.counterparty)].reduce((a,c)=>a+c.charCodeAt(0),0)%4;
    return `<button type="button" class="operation" data-operation="${escapeHtml(t.id)}"><span class="avatar ${incoming?'in':'c'+color}">${icon(incoming?'in':'box')}</span><span class="row-body"><span class="row-title">${escapeHtml(t.counterparty)}</span><span class="row-meta">${escapeHtml(t.purpose)}</span></span><span class="row-end"><span class="row-amount ${incoming?'in':''}">${incoming?'+':'−'}${money(t.amount)} ${escapeHtml(state.currency)}</span><span class="row-meta">${escapeHtml(dateText(t.date))}</span></span></button>`;
  }).join('') || `<p class="empty">${filtered ? 'По таким условиям операций нет. Попробуйте другой запрос.' : 'На счёте пока нет операций.'}</p>`;
}
function link(label,action) {
  return `<button class="section-link" data-action="${action}">${label}${icon('chev')}</button>`;
}
function listTransactions() {
  return state.transactions.filter(t => (filterDirection==='all' || t.direction===filterDirection) && `${t.counterparty} ${t.purpose} ${t.date}`.toLowerCase().includes(searchText.trim().toLowerCase()));
}
function documentRows(documents) {
  return documents.map(d => `<button class="document-row" data-document="${escapeHtml(d.id)}"><span class="avatar c2">${icon('documents')}</span><span class="row-body"><span class="row-title">${escapeHtml(d.title)}</span><span class="row-meta">${escapeHtml(d.number)} · ${escapeHtml(dateText(d.date))}</span></span><span class="pill ${d.status==='signed'?'signed':''}">${d.status==='signed'?'Подписан':'На подпись'}</span></button>`).join('') || '<p class="empty">Документов пока нет.</p>';
}
function auditName(event) {
  const labels = {
    'transactions.search':'Поиск операций', 'intent':'Определён запрос', 'assistant.tool':'Вызван инструмент помощника', 'payment.executed':'Платёж исполнен в симуляторе',
    'forecast.calculated':'Рассчитан прогноз', 'draft.superseded':'Заменён черновик',
    'draft.created':'Подготовлен черновик','draft.confirmed':'Подтверждён платёж','draft.cancelled':'Отменён платёж',
    'document_signed':'Подписан документ'
  };
  return labels[event] || event;
}
function renderView() {
  if (!state) return;
  const page = route();
  let html = '';
  if (page==='overview') {
    html = `${hero()}<article class="panel"><div class="section-head"><h2>Последние операции</h2>${link('Все операции','operations')}</div><div class="operation-list">${rows(state.transactions.slice(0,4))}</div></article>`;
    const documents = state.documents.filter(d=>d.status==='pending');
    if (documents.length) html += `<article class="panel"><div class="section-head"><h2>Ожидают подписи</h2>${link('Документы','documents')}</div><div class="doc-list">${documentRows(documents.slice(0,2))}</div></article>`;
  } else if (page==='operations') {
    html = `<article class="panel"><div class="section-head"><h2>История по счёту</h2></div><div class="list-tools"><label class="filter">${icon('search')}<input id="op-search" value="${escapeHtml(searchText)}" placeholder="Контрагент или назначение" aria-label="Найти операции"></label></div><div class="list-tools">${[['all','Все'],['in','Поступления'],['out','Списания']].map(([value,label])=>`<button class="chip" data-filter="${value}" aria-pressed="${value===filterDirection}">${label}</button>`).join('')}</div><div class="operation-list" id="filtered-list">${rows(listTransactions(), Boolean(searchText.trim()) || filterDirection!=='all')}</div></article>`;
  } else if (page==='documents') {
    html = `<article class="panel"><div class="section-head"><h2>Документы компании</h2></div><div class="doc-list">${documentRows(state.documents)}</div></article>`;
  } else {
    html = `<article class="panel"><div class="section-head"><h2>События сессии</h2></div><div class="audit-list">${state.audit.map(a=>`<details class="audit-entry"><summary>${icon('journal')}<span>${escapeHtml(auditName(a.event))}</span><time>${escapeHtml(eventTime(a.time,true))}</time></summary><pre>${escapeHtml(JSON.stringify(a.details,null,2))}</pre></details>`).join('') || '<p class="empty">Здесь появятся обращения помощника, подтверждения платежей и подписи документов.</p>'}</div></article>`;
  }
  $('#workspace-view').innerHTML = html;
  $('#workspace-view').setAttribute('aria-busy','false');
}
function assistantGraphic() {
  // A folded ribbon. Each offset curve is one strand of the assistant's mark.
  const strokes = Array.from({length:18},(_,i) => {
    const x = i * 1.35;
    return `<path d="M${15+x},48 C${2+x},33 ${29+x},7 ${44+x},16 S${45+x},64 ${60+x},60 S${82+x},39 ${73+x},32" stroke="hsl(${145+i*1.1} ${39-i*.5}% ${34+i*1.3}%)"/>`;
  });
  return `<svg class="welcome-graphic" viewBox="0 0 115 77" aria-hidden="true"><g fill="none" stroke-width="1.65" stroke-linecap="round">${strokes.join('')}</g></svg>`;
}
function detailRows(pairs) {
  return `<dl class="detail-data">${pairs.map(([label,value]) => `<div><dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}</dd></div>`).join('')}</dl>`;
}
function evidenceCard(title, pairs, source) {
  const values = pairs.filter(([, value]) => value !== undefined && value !== null && value !== '');
  if (!values.length) return '';
  if (source) values.push(['Источник',source]);
  return `<details class="evidence-card"><summary>${escapeHtml(title)}</summary>${detailRows(values)}</details>`;
}
function replyEvidence(message) {
  const cards = [];
  const amount = (value,currency) => Number.isSafeInteger(value) ? `${money(value)} ${currency || state.currency}` : null;
  const tx = message.transaction;
  if (tx) {
    cards.push(evidenceCard('Данные операции', [
      ['Контрагент',tx.counterparty], ['Дата',tx.date && dateText(tx.date)],
      ['Сумма',amount(tx.amount,tx.currency)], ['Назначение',tx.purpose], ['Номер операции',tx.id]
    ],tx.source || message.source));
  }
  const f = message.forecast;
  if (f) {
    cards.push(evidenceCard('Расчёт прогноза', [
      ['По дату',f.through && dateText(f.through)], ['Баланс',amount(f.balance,f.currency)],
      ['Обязательства',amount(f.scheduled,f.currency)], ['Остаток',amount(f.remaining,f.currency)],
      ['Допущение',f.assumption], ['Пробелы в данных',f.missing]
    ],f.source || message.source));
  }
  return cards.join('');
}
function draftView(d) {
  const pending = state.draft?.id===d.id && state.draft?.status==='pending';
  return `<div class="draft"><strong>${pending?'Черновик платежа':'Реквизиты черновика'}</strong><div class="money">${money(d.amount)} ${escapeHtml(state.currency)}</div>${detailRows([['Получатель',d.counterparty],['Счёт',d.account],['Назначение',d.purpose]])}${pending ? `<div class="actions"><button class="primary" data-decision="yes" data-id="${escapeHtml(d.id)}">Подтвердить</button><button class="plain" data-decision="no" data-id="${escapeHtml(d.id)}">Отменить</button></div>` : ''}</div>`;
}
function renderChat(scroll = false) {
  if (!state) return;
  $('#model-status').innerHTML = `<span class="state-dot ${state.llm ? '' : 'offline'}"></span>${state.llm ? 'OpenRouter' : 'Чат недоступен'}`;
  $('#chat-unavailable').hidden = state.llm;
  $('#keyboard-hint').hidden = !state.llm;
  const convo = $('#conversation');
  const previous = convo.scrollTop;
  const draft = state.draft;
  const messages = state.messages || [];
  const lastDraftIndex = messages.reduce((last,m,i) => m.draft?.id === draft?.id && m.draft ? i : last,-1);
  let contents = messages.map((m,i)=>{
    const hasExplanation = m.steps?.length || m.source;
    return `<div class="message ${m.role==='user'?'user':'agent'}">${m.role==='assistant' && m.draft?.status==='confirmed'?`<span class="payment-result">${icon('check')}</span>`:''}<p>${escapeHtml(m.text)}</p>${m.role==='assistant' ? replyEvidence(m) : ''}${m.draft && (m.draft.id!==draft?.id || i===lastDraftIndex) ? draftView(m.draft.id===draft?.id ? draft : m.draft):''}${hasExplanation?`<details><summary>Источники и шаги</summary>${m.steps?.length?`<ol>${m.steps.map(s=>`<li>${escapeHtml(s)}</li>`).join('')}</ol>`:''}${m.source?`<p>${escapeHtml(m.source)}</p>`:''}</details>`:''}</div>`;
  }).join('');
  if (draft?.status==='pending' && lastDraftIndex<0) contents += draftView(draft);
  if (!contents) contents = `<div class="welcome">${assistantGraphic()}<h3>${state.llm ? 'Чем помочь?' : 'Чат с помощником'}</h3><p>${state.llm ? 'Задайте вопрос о счёте или выберите действие.' : 'Операции, документы и прогноз доступны в рабочем пространстве.'}</p></div><div class="quick">${quickActions.map(([i,label,prompt])=>`<button data-prompt="${escapeHtml(prompt)}">${icon(i)}<span>${label}</span><span class="trailing">${icon('chev')}</span></button>`).join('')}</div>`;
  if (pendingText) contents += `<div class="message user"><p>${escapeHtml(pendingText)}</p></div><p class="typing">Помощник обрабатывает запрос…</p>`;
  convo.innerHTML = contents;
  convo.scrollTop = scroll ? convo.scrollHeight : previous;
  setDisabled();
}
function render(scroll = false) {
  renderNav();
  if (!state) return;
  const dateNow = bankDate().toLocaleDateString('ru-RU',{day:'numeric',month:'long',year:'numeric'});
  $('#today').innerHTML = `${icon('calendar')}<span>${escapeHtml(dateNow)}</span>`;
  $('#business').textContent = state.business;
  $('#account-caption').textContent = `Счёт в ${state.currency}`;
  renderView();
  renderChat(scroll);
}
function setDisabled() {
  const chatEnabled = state?.llm === true;
  $('#chat-input').disabled = !chatEnabled;
  $('#chat-input').placeholder = chatEnabled ? 'Напишите сообщение…' : 'Ввод недоступен';
  $('#send').disabled = !chatEnabled || busy;
  document.querySelectorAll('[data-prompt]').forEach(button => button.disabled = !chatEnabled || busy);
  document.querySelectorAll('[data-decision],[data-sign]').forEach(button => button.disabled = busy);
}
function notice(message,retry = false) {
  const n = $('#notice');
  n.hidden = !message;
  n.innerHTML = message ? `<span>${escapeHtml(message)}</span>${retry?'<button class="plain" data-action="load">Повторить</button>':''}` : '';
}
async function request(path,payload) {
  let response;
  try {
    response = await fetch(path,payload ? {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)} : {cache:'no-store'});
  } catch {
    throw new Error('Связь с сервером прервалась. Проверьте соединение и повторите запрос.');
  }
  let result;
  try { result = await response.json(); } catch { throw new Error('Сервис вернул неполный ответ. Повторите запрос.'); }
  if (!response.ok) throw new Error(result.error || 'Сервис временно недоступен. Повторите запрос.');
  return result;
}
async function load() {
  try {
    state = await request('/api/state');
    notice('');
    render(true);
  } catch (e) {
    notice(e.message,true);
    $('#workspace-view').innerHTML = '<p class="empty">Не удалось загрузить данные счёта.</p>';
  }
}
async function mutate(path,payload,{display='',done} = {}) {
  if (busy) return;
  busy = true;
  pendingText = display;
  renderChat(true);
  notice('');
  try {
    state = await request(path,payload);
    pendingText = '';
    if (display && $('#chat-input').value.trim()===display) $('#chat-input').value='';
    render(true);
    if (done) done();
  } catch (e) {
    pendingText = '';
    renderChat(true);
    if ($('#detail').open) {
      const area = $('#dialog-error');
      if (area) { area.textContent = e.message; area.hidden = false; }
    } else notice(e.message);
  } finally { busy = false; setDisabled(); }
}
function send(text) {
  const message = text.trim();
  if (!message || !state?.llm || busy) return;
  return mutate('/api/chat',{message,displayed_draft_id:state.draft?.status==='pending' ? state.draft.id : null},{display:message});
}
function focusAssistant() {
  $('#assistant').scrollIntoView({block:'nearest'});
  $(state?.llm ? '#chat-input' : '#assistant').focus({preventScroll:true});
}
function showDialog(html) {
  const dialog = $('#detail');
  $('#detail-content').innerHTML = html;
  if (!dialog.open) dialog.showModal();
  setDisabled();
}
function modalHead(title) {
  return `<div class="modal-top"><h2 id="modal-title">${escapeHtml(title)}</h2><button class="close" data-action="close" aria-label="Закрыть">${icon('close')}</button></div>`;
}
function openDocument(id,stage='review') {
  const doc = state.documents.find(d=>d.id===id);
  if (!doc) return;
  activeDialog = {id,revision:doc.revision};
  const signed = doc.status==='signed';
  const review = stage==='review';
  const title = signed ? 'Подписанный документ' : review ? 'Просмотр документа' : 'Подтверждение подписи';
  const actions = signed ? '<button class="plain" data-action="close">Закрыть</button>' : review ? '<button class="primary" data-action="review-sign">Перейти к подписи</button><button class="plain" data-action="close">Закрыть</button>' : '<button class="primary" data-sign="confirm">Подписать в демо-среде</button><button class="plain" data-action="close">Отмена</button>';
  const receipt = doc.receipt ? `<details class="receipt"><summary>Квитанция о подписи</summary>${detailRows([['Время (' + (state.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone) + ')',eventTime(doc.receipt.signed_at)],['Документ',doc.number],['SHA-256',doc.receipt.sha256]])}</details>` : '';
  showDialog(`${modalHead(title)}<h3>${escapeHtml(doc.title)}</h3><p class="row-meta">${escapeHtml(doc.number)} · ${escapeHtml(dateText(doc.date))}</p><div class="paper-body">${escapeHtml(doc.body)}</div>${signed ? `<span class="stamp">${icon('tick')}Подписан</span><p class="row-meta">${escapeHtml(dateText(doc.signed_at))} · Демо-подпись</p>${receipt}` : !review ? '<p class="sign-note">Подтвердите подпись этой версии документа. Сервис запишет ваше решение в журнал. Это учебная подпись без юридической силы.</p>' : ''}<p class="inline-error" id="dialog-error" role="alert" hidden></p><div class="actions">${actions}</div>`);
}
function openOperation(id) {
  const t = state.transactions.find(t=>t.id===id);
  if (!t) return;
  activeDialog = null;
  showDialog(`${modalHead('Детали операции')}<div class="money metric-value">${t.direction==='in'?'+':'−'}${money(t.amount)} <small>${escapeHtml(state.currency)}</small></div>${detailRows([['Контрагент',t.counterparty],['Дата',dateText(t.date)],['Направление',t.direction==='in'?'Поступление':'Списание'],['Назначение',t.purpose],['Счёт',t.account],['Номер операции',t.id]])}<button class="plain" data-action="close">Закрыть</button>`);
}
$('#detail').setAttribute('aria-labelledby','modal-title');
$('#detail').addEventListener('close',()=>{activeDialog=null;});
$('#detail').addEventListener('click',e=>{if(e.target===$('#detail')) $('#detail').close();});
$('#chat-form').addEventListener('submit',e=>{e.preventDefault();send($('#chat-input').value);});
$('#chat-input').addEventListener('keydown',e=>{if (e.key==='Enter' && !e.shiftKey && !e.isComposing) {e.preventDefault();send(e.currentTarget.value);} });
document.addEventListener('input',e=>{
  if (e.target.id==='op-search') {
    searchText = e.target.value;
    $('#filtered-list').innerHTML = rows(listTransactions(), Boolean(searchText.trim()) || filterDirection!=='all');
  }
});
document.addEventListener('click',e=>{
  const button = e.target.closest('button');
  if (!button) return;
  const d = button.dataset;
  if (d.filter) {filterDirection = d.filter; renderView(); return;}
  if (d.operation) {openOperation(d.operation); return;}
  if (d.document) {openDocument(d.document); return;}
  if (d.prompt) {send(d.prompt); return;}
  if (d.decision) {mutate('/api/decision',{draft_id:d.id,confirm:d.decision==='yes'});return;}
  if (d.sign && activeDialog) {
    const {id,revision} = activeDialog;
    mutate('/api/sign',{id,revision,confirm:true},{done:()=>{if ($('#detail').open) openDocument(id);}});
    return;
  }
  switch(d.action) {
    case 'scheduled': {
      const {end,planned} = scheduledThroughMonth();
      const items = planned.map(item => `<div class="scheduled-item"><strong>${escapeHtml(item.counterparty)}</strong><span>${money(item.amount)} ${escapeHtml(state.currency)}</span><small>${escapeHtml(dateText(item.date))} · ${escapeHtml(item.purpose)}</small></div>`).join('');
      showDialog(`${modalHead('Запланированные списания')}${items || '<p class="empty">В этом месяце списаний не запланировано.</p>'}<p class="sign-note">Прогноз до ${escapeHtml(dateText(end))} учитывает только известные обязательства. Другие поступления и расходы могут изменить остаток.</p><div class="actions"><button class="plain" data-action="close">Закрыть</button></div>`);
      break;
    }
    case 'load': load(); break;
    case 'documents': case 'operations': location.hash=d.action; break;
    case 'focus-chat': focusAssistant(); break;
    case 'close': $('#detail').close(); break;
    case 'review-sign': if (activeDialog) openDocument(activeDialog.id,'confirm'); break;
  }
});
window.addEventListener('hashchange',()=>{renderNav();renderView();});
hydrateIcons();
renderNav();
setDisabled();
load();
