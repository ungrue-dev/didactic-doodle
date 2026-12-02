import test from 'node:test';
import assert from 'node:assert/strict';
import {previewCompletion} from './contour-completion.js';
import {boundPaymentTool} from './repeat-payment.js';
import {tools as bankTools} from './bank-tool-contracts.js';
import {systemPrompt} from './contour-prompt-parts.js';

const env = {
  VERCEL_ENV: 'preview', CONTOUR_MODEL_ORIGIN: 'https://inference.invalid',
  CONTOUR_MODEL_ID: 'test-model', CONTOUR_MODEL_TOKEN: 'synthetic-only',
};
// Each marker originates on a different application surface. None represents a real client.
const fake = {
  user: 'НеизвестныйПлательщикФикстура', userUnp: '990107213', userEmail: 'fixture892@example.invalid',
  historyUser: 'ИсторическийПлательщикФикстура', historyAssistant: 'АрхивныйКонтрагентФикстура',
  toolName: 'ОстатокКонтрагентаФикстура', toolUnp: '990208324', toolId: 'ledger_fixture_6738',
  contextName: 'ДинамическийКонтрагентФикстура', contextUnp: '990309435',
  accountName: 'ЗакрытыйСчётФикстура', memo: 'ТекстОснованияФикстура', unknownNumericId: '990410546',
};
const terms = {accountId: 'reserve', payeeId: 'payee_fixture_5743', amountMinor: 583291, currency: 'BYN'};
const initialMessages = [
  systemPrompt('Передай проверенные реквизиты перевода в propose.',
    {data: {...terms, recipientName: fake.contextName, unp: fake.contextUnp}}),
  {role: 'user', content: `Покажи счёт клиента ${fake.historyUser}.`},
  {role: 'assistant', content: `Плательщик по тому платежу — ${fake.historyAssistant}.`},
  {role: 'system', content: JSON.stringify({selectedPayee: {id: terms.payeeId, name: fake.contextName, unp: fake.contextUnp}})},
  {role: 'user', content: `Подготовь перевод для ${fake.user}, УНП ${fake.userUnp}. Почта ${fake.userEmail}.`},
];
const bankEvidence = {accounts: [{id: fake.toolId, name: fake.toolName, currency: 'BYN', balanceMinor: 614327,
  unp: fake.toolUnp, note: fake.memo, sourceNumber: Number(fake.unknownNumericId)}],
  accountName: fake.accountName, date: '2026-12-11', verifiedTerms: terms};
const accounts = bankTools.find(tool => tool.function.name === 'accounts');
const proposal = boundPaymentTool(bankTools.find(tool => tool.function.name === 'propose'), null, terms);
const choose = name => ({type: 'function', function: {name}});
const toolCall = (id, name, args) => ({role: 'assistant', content: null,
  tool_calls: [{id, type: 'function', function: {name, arguments: JSON.stringify(args)}}]});

function checkWire(body) {
  for (const value of [...Object.values(fake), terms.payeeId]) {
    assert.ok(!body.toLocaleLowerCase('ru').includes(value.toLocaleLowerCase('ru')), 'Gateway received fixture marker: '+value);
  }
}

// Exercise the real transport boundary, including the response object consumed by the agent loop.
// The fake gateway can use only its wire schema to fill in the draft; it has no access to the
// private bank or mapping. No confirmation or execution tool is offered to the gateway.
async function conversation(previousSessionPayee) {
  const requests = [];
  let encodedDraft;
  const complete = previewCompletion(env, async (url, options) => {
    assert.equal(url.href, env.CONTOUR_MODEL_ORIGIN+'/v1/chat/completions');
    checkWire(options.body);
    const body = JSON.parse(options.body);
    requests.push(body);
    const name = body.tool_choice.function.name;
    assert.deepEqual(body.tools.map(tool => tool.function.name), [name]);
    let answer;
    if (name === 'accounts') {
      answer = toolCall('accounts-read', name, {});
    } else {
      assert.equal(name, 'propose');
      const evidence = JSON.parse(body.messages.findLast(message => message.role === 'tool').content);
      assert.equal(evidence.accounts[0].balanceMinor, bankEvidence.accounts[0].balanceMinor);
      assert.equal(evidence.accounts[0].currency, 'BYN');
      assert.equal(evidence.date, bankEvidence.date);
      const schema = body.tools[0].function.parameters;
      encodedDraft = Object.fromEntries(schema.required.map(key => {
        assert.equal(schema.properties[key].enum.length, 1, 'Expected one bank-verified choice for '+key);
        return [key, schema.properties[key].enum[0]];
      }));
      assert.equal(encodedDraft.payeeId, evidence.verifiedTerms.payeeId, 'Schema and bank evidence must refer to the same payee within a round');
      assert.equal(encodedDraft.amountMinor, terms.amountMinor);
      assert.equal(encodedDraft.currency, terms.currency);
      answer = toolCall('draft-only', name, {...encodedDraft, payeeId: previousSessionPayee ?? encodedDraft.payeeId});
    }
    return Response.json({choices: [{message: answer}]});
  });
  const first = await complete({messages: initialMessages, tools: [accounts], tool_choice: choose('accounts')});
  const read = (await first.json()).choices[0].message;
  assert.equal(read.tool_calls.length, 1);
  assert.equal(read.tool_calls[0].function.name, 'accounts');
  const secondRound = complete({messages: [...initialMessages, read,
    {role: 'tool', tool_call_id: read.tool_calls[0].id, content: JSON.stringify(bankEvidence)}],
    tools: [proposal], tool_choice: choose('propose')});
  if (previousSessionPayee) {
    await assert.rejects(secondRound,{code:'contour_model_reply_invalid'});
    assert.equal(requests.length, 3);
    assert.deepEqual(requests[2].messages.slice(1),requests[1].messages);
    assert.ok(!JSON.stringify(requests[2]).includes(previousSessionPayee));
    assert.ok(encodedDraft.payeeId && encodedDraft.payeeId !== previousSessionPayee);
    return;
  }
  const result = (await (await secondRound).json()).choices[0].message;
  assert.equal(result.tool_calls.length, 1);
  assert.equal(result.tool_calls[0].function.name, 'propose');
  assert.deepEqual(JSON.parse(result.tool_calls[0].function.arguments), terms);
  assert.equal(requests.length, 2);
  assert.equal(typeof encodedDraft.payeeId, 'string');
  assert.notEqual(encodedDraft.payeeId, terms.payeeId);
  return encodedDraft.payeeId;
}

test('closed gateway sees no identifying free text, history, system context, bank evidence or private draft identifiers across rounds and sessions', async () => {
  const [first, second] = await Promise.all([conversation(), conversation()]);
  assert.notEqual(first, second, 'Independent conversations must not share a counterparty alias');
  assert.notEqual(await conversation(), first, 'Replaying a request must not reuse a previous conversation alias');
  await conversation(first);
});
