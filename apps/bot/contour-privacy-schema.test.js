import assert from 'node:assert/strict';
import test from 'node:test';
import {tools,withVerifiedToolFields} from './bank-tool-contracts.js';
import {createContourPrivacy} from './contour-privacy.js';
import {encodeContourTools} from './contour-privacy-tools.js';
import {documentReferenceTool} from './review-destinations.js';

test('document reference is identical in the bound schema and the bank result, and restores for review', () => {
  const privacy = createContourPrivacy();
  const documentId = 'document-private-fixture';
  const tool = documentReferenceTool(documentId);
  const encoded = encodeContourTools([tool],{type:'function',function:{name:'reviewDestination'}},privacy);
  const schema = encoded.tools[0].function.parameters;
  const [reference] = schema.properties.id.enum;
  assert.notEqual(reference, documentId);
  const [context] = privacy.encodeMessages([{role:'system',content:JSON.stringify({document:{id:documentId}})}]);
  assert.equal(JSON.parse(context.content).document.id,reference);
  const args = {kind:'document',id:reference};
  const result = privacy.decodeCompletion({choices:[{message:{tool_calls:[{type:'function',id:'review',function:{
    name:'reviewDestination',arguments:JSON.stringify(args)
  }}]}}]},new Set(['reviewDestination']));
  assert.deepEqual(JSON.parse(result.choices[0].message.tool_calls[0].function.arguments), {...args,id:documentId});
});

test('only canonical schema metadata and supported property names reach the gateway', () => {
  const privacy = createContourPrivacy();
  const tool = structuredClone(tools.find(t => t.function.name === 'transactions'));
  const privateValue = 'fixture-document-detail';
  tool.function.description = privateValue;
  tool.function.parameters.properties.payeeName.description = privateValue;
  const wire = encodeContourTools([tool],'auto',privacy);
  assert.ok(!JSON.stringify(wire).includes(privateValue));
  tool.function.parameters.properties[privateValue] = {type:'string'};
  assert.throws(() => encodeContourTools([tool],'auto',privacy));
});

test('the promise tool offers only the collected payer, amount, currency and original calendar phrase', () => {
  const privacy = createContourPrivacy();
  const terms = {payer:'ООО „Лён“',date:'12 декабря',amountMinor:10000,currency:'BYN'};
  const tool = withVerifiedToolFields(tools.find(t=>t.function.name==='registerPromise'),terms);
  const {tools:[wire]} = encodeContourTools([tool],undefined,privacy);
  const schema = wire.function.parameters;
  assert.ok(!JSON.stringify(schema).includes('Лён'));
  const args = Object.fromEntries(schema.required.map(key=>[key,schema.properties[key].enum[0]]));
  assert.deepEqual(Object.keys(args).sort(),Object.keys(terms).sort());
  assert.equal(args.date,'12 декабря');
  const response = {choices:[{message:{tool_calls:[{id:'plan',type:'function',function:{
    name:'registerPromise',arguments:JSON.stringify(args)
  }}]}}]};
  const result = privacy.decodeCompletion(response,new Set(['registerPromise']));
  assert.deepEqual(JSON.parse(result.choices[0].message.tool_calls[0].function.arguments),terms);
});

test('account role hints let the model identify the reserve account without a raw identifier', () => {
  const privacy = createContourPrivacy();
  const tool = tools.find(t=>t.function.name==='prepareBalanceFloor');
  const {tools:[wire]} = encodeContourTools([tool],undefined,privacy);
  const account = wire.function.parameters.properties.accountId;
  const ref = privacy.encodeField('accountId','reserve');
  assert.ok(account.enum.includes(ref));
  assert.ok(account.description.includes('резервный — '+ref));
  assert.ok(!account.description.includes('reserve'));
});
