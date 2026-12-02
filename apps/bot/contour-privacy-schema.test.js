import assert from 'node:assert/strict';
import test from 'node:test';
import {tools,withVerifiedToolFields} from './bank-tool-contracts.js';
import {createContourPrivacy} from './contour-privacy.js';
import {encodeContourTools} from './contour-privacy-tools.js';
import {documentReferenceTool} from './review-destinations.js';
import {previewCompletion} from './contour-completion.js';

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

test('a constrained model call accepts only its original verified fields and values',async()=>{
  const env={VERCEL_ENV:'preview',OPENROUTER_API_KEY:'fixture'};
  const terms={payer:'Лён',amountMinor:1700,currency:'BYN',date:'2026-12-17'};
  const register=withVerifiedToolFields(tools.find(t=>t.function.name==='registerPromise'),terms);
  const evidence={selectedPayee:{name:'Клевер'},account:{id:'reserve'}};
  for(const variant of ['correct','otherPayer','otherDate','otherAmount','extra','missing']){
    let requests=0;
    const complete=previewCompletion(env,async(_url,options)=>{
      requests++;
      const wire=JSON.parse(options.body);
      const facts=JSON.parse(wire.messages.at(-1).content);
      const fields=wire.tools[0].function.parameters.properties;
      const args=Object.fromEntries(Object.entries(fields).map(([key,prop])=>[key,prop.enum[0]]));
      if(variant==='otherPayer')args.payer=facts.selectedPayee.name;
      if(variant==='otherDate')args.date='2026-12-18';
      if(variant==='otherAmount')args.amountMinor=1800;
      if(variant==='extra')args.accountId=facts.account.id;
      if(variant==='missing')delete args.date;
      return Response.json({choices:[{message:{tool_calls:[{id:'review',type:'function',function:{
        name:'registerPromise',arguments:JSON.stringify(args)
      }}]}}]});
    });
    const pending=complete({messages:[{role:'system',content:JSON.stringify(evidence)}],
      tools:[register],tool_choice:{type:'function',function:{name:'registerPromise'}}});
    if(variant==='correct'){
      const data=await (await pending).json();
      assert.deepEqual(JSON.parse(data.choices[0].message.tool_calls[0].function.arguments),terms);
    }else await assert.rejects(pending,{code:'contour_model_reply_invalid'},variant);
    assert.equal(requests,variant==='correct'?1:2);
  }
});

test('one forced call can correct extra transaction filters or malformed batch rows using only the original masked schema',async()=>{
  const env={VERCEL_ENV:'preview',OPENROUTER_API_KEY:'fixture'};
  const rows=[{quote:'Оплати Первой Компании',amountMinor:500},{quote:'Оплати Второй Компании',amountMinor:700}];
  for(const name of ['transactions','proposeBatch']){
    const base=tools.find(tool=>tool.function.name===name);
    const offered=name==='transactions'?withVerifiedToolFields(base,{}):base;
    const packets=[];
    const complete=previewCompletion(env,async(_url,options)=>{
      const packet=JSON.parse(options.body);
      assert.doesNotMatch(options.body,/ЛокальнаяФикстура|Первой Компании|Второй Компании|untrusted-from-first-reply/u);
      packets.push(packet);
      const schema=packet.tools[0].function.parameters;
      let args;
      if(name==='transactions'){
        assert.deepEqual(schema.properties,{});
        assert.doesNotMatch(packet.tools[0].function.description,/payeeName|from\/to/u);
        args=packets.length===1?{payeeName:'untrusted-from-first-reply'}:{};
      }else{
        const facts=JSON.parse(packet.messages.at(-1).content);
        args={items:facts.requestedRows};
        if(packets.length===1)args.items[1].memo='untrusted-from-first-reply';
      }
      return Response.json({choices:[{message:{role:'assistant',content:packets.length===1?'untrusted-from-first-reply':null,
        tool_calls:[{id:'call',type:'function',function:{name,arguments:JSON.stringify(args)}}]}}]});
    });
    const result=await complete({messages:[{role:'system',content:JSON.stringify({requestedRows:rows,selectedPayee:{name:'ЛокальнаяФикстура'}})}],
      tools:[offered],tool_choice:{type:'function',function:{name}}});
    const [call]=(await result.json()).choices[0].message.tool_calls;
    assert.deepEqual(JSON.parse(call.function.arguments),name==='transactions'?{}:{items:rows});
    assert.equal(packets.length,2);
    assert.deepEqual(packets[1].messages.slice(1),packets[0].messages);
    assert.deepEqual(packets[1].tools,packets[0].tools);
    assert.deepEqual(packets[1].tool_choice,packets[0].tool_choice);
  }
});

test('only arguments of a single named forced native call qualify for correction',async()=>{
  const tool=withVerifiedToolFields(tools.find(t=>t.function.name==='transactions'),{});
  const forced={type:'function',function:{name:'transactions'}};
  const validEnvelope={id:'first',type:'function',function:{name:'transactions',arguments:'{broken'}};
  const denied={type:'function',id:'other',function:{name:'propose',arguments:'{}'}};
  for(const [choice,calls,retries] of [
    [forced,[validEnvelope],1], ['auto',[validEnvelope],0], ['required',[validEnvelope],0],
    [forced,[denied],0], [forced,[validEnvelope,denied],0],
    [forced,[{...validEnvelope,function:{name:'transactions',arguments:{}}}],0],
  ]){
    let requests=0;
    const complete=previewCompletion({VERCEL_ENV:'preview',OPENROUTER_API_KEY:'fixture'},async()=>{
      requests++;
      return Response.json({choices:[{message:{role:'assistant',tool_calls:calls}}]});
    });
    const invoke=complete({messages:[{role:'user',content:'Покажи выписку'}],tools:[tool],tool_choice:choice});
    await assert.rejects(invoke,{code:'contour_model_reply_invalid'});
    assert.equal(requests,1+retries);
  }
});

test('protected native reads distinguish absent, null, blank, nonserialized and mismatched arguments without recording content',async()=>{
  const env={VERCEL_ENV:'preview',OPENROUTER_API_KEY:'fixture'};
  const find=name=>tools.find(t=>t.function.name===name);
  const empty=find('accounts');
  const named=withVerifiedToolFields(find('transactions'),{payeeName:'ООО «Фикстура для выписки»'});
  const cases=[
    [empty,undefined,['ok_tool']], [empty,'  ',['ok_tool']], [empty,'{}',['ok_tool']],
    [empty,null,['arguments_null']], [empty,{},['arguments_type']],
    [named,undefined,['arguments_missing']], [named,null,['arguments_null']], [named,{},['arguments_type']],
    [named,'',['arguments_empty','arguments_empty']], [named,'{private-message',['arguments_json','arguments_json']],
    [named,'{}',['arguments_schema','arguments_schema']],
    [find('propose'),undefined,['arguments_missing']],
    [empty,undefined,['arguments_missing'],'auto'],
  ];
  for(const [tool,args,expected,choice] of cases){
    const seen=[],name=tool.function.name;
    const complete=previewCompletion(env,async(_url,options)=>{
      assert.doesNotMatch(options.body,/Фикстура для выписки|private-message/u);
      return Response.json({choices:[{message:{role:'assistant',tool_calls:[{id:'fixture',type:'function',function:{name,arguments:args}}]}}]});
    },label=>seen.push(label));
    const invocation=complete({messages:[{role:'user',content:'Покажи операции'}],tools:[tool],
      tool_choice:choice??{type:'function',function:{name}}});
    if(expected[0]==='ok_tool'){
      const [call]=(await (await invocation).json()).choices[0].message.tool_calls;
      assert.equal(call.function.arguments,'{}');
    }else await assert.rejects(invocation,{code:'contour_model_reply_invalid'});
    assert.deepEqual(seen,expected);
  }
});

test('provider and completion envelope diagnostics contain only fixed outcomes',async()=>{
  const env={VERCEL_ENV:'preview',OPENROUTER_API_KEY:'fixture'};
  const request={messages:[{role:'user',content:'Покажи операции'}],tools:[tools.find(t=>t.function.name==='accounts')],
    tool_choice:{type:'function',function:{name:'accounts'}}};
  for(const [data,expected] of [
    [{error:{message:'secretValue'}},'provider_error'], [{choices:[]},'missing_message'],
    [{choices:[{finish_reason:'error',message:{}}]},'provider_error'],
    [{choices:[{message:{role:'bad-role'}}]},'envelope'],
    [{choices:[{message:{tool_calls:[{id:'id',type:'function',function:{name:'foreign-name'}}]}}]},'tool_name'],
    [{choices:[{message:{tool_calls:[{type:'function',function:{name:'accounts'}}]}}]},'tool_envelope'],
    [undefined,'response_json'],
  ]){
    const seen=[];
    const complete=previewCompletion(env,async()=>data?Response.json(data):new Response('private invalid JSON'),label=>seen.push(label));
    await assert.rejects(complete(request),{code:'contour_model_reply_invalid'});
    assert.deepEqual(seen,[expected]);
  }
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
