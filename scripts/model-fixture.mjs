export function fixtureModel(url, options) {
  const path = new URL(url).pathname
  if (path.endsWith('/key')) return Response.json({data:{limit:1,limit_remaining:1,limit_reset:null,include_byok_in_limit:true}})
  if (path.endsWith('/decisions')) return Response.json({answers:{intent:{type:'choice',choice:'other'}}})
  if (!path.endsWith('/chat/completions')) throw Error('Unexpected model request')
  const {messages}=JSON.parse(options.body);
  const last=messages.at(-1);
  const current=messages.findLast(m=>m.role==='user').content;
  if(current==='Оплати'){
    const message=last.role==='user'?{tool_calls:[{id:'catalog',type:'function',function:{name:'payees',arguments:'{"offerSelection":true}'}}]}:{content:'Кому подготовить платёж?'};
    return Response.json({choices:[{message}]});
  }
  if(current.startsWith('Выбираю получателя:')){
    const selected=JSON.parse(messages.findLast(m=>m.role==='system').content).selectedPayee;
    return Response.json({choices:[{message:{content:'Выбран '+selected.name+' ('+selected.id+'). Какую сумму указать?'}}]});
  }
  const say=content=>Response.json({choices:[{message:{content}}]});
  const call=(name,args={})=>Response.json({choices:[{message:{tool_calls:[{id:name,type:'function',function:{name,arguments:JSON.stringify(args)}}]}}]});
  const result=last.role==='tool'?JSON.parse(last.content):null;
  if(current==='37 BYN с основного'){
    if(!result)return call('collect',{mode:'update'});
    if(result.verifiedTerms)return call('propose',result.verifiedTerms);
    return say('Проверьте черновик.');
  }
  if(current==='Два перевода с основного: получателю p0 10 BYN и получателю p1 20 BYN'){
    if(last.role==='tool')return say('Проверьте оба черновика.');
    const plan=messages.find(m=>m.role==='system' && m.content.startsWith('{"requestedTool":"proposeBatch"'));
    return call('proposeBatch',{items:JSON.parse(plan.content).requestedRows});
  }
  if(current==='Клиент обещал оплатить')return say('Для план-поступления укажите плательщика, сумму и дату.');
  if(result?.status==='pending_human_review')return say('Черновик ожидает подтверждения.');
  if(messages.some(m=>m.role==='system' && m.content.startsWith('Пользователь повторяет проведённый'))){
    if(!result)return call('transactions');
    if(result.status==='selected')return call('transactionReference',{mode:'repeat',accountId:result.transaction.accountId,transactionId:result.transaction.id});
    if(result.sufficient)return call('propose',result.verifiedTerms);
    if(result.status==='clarify_once')return say('Какой платёж повторить? '+result.options.map(t=>t.id).join(', '));
    return say(result.status || result.validation || 'Недостаточно средств.');
  }
  if(result?.validation){
    const text={recipient_unverified:'Уточните получателя из списка.',payment_terms_unverified:'Уточните получателя и сумму.',
      amount_or_currency_unverified:'Какую сумму и в какой валюте перевести?',source_account_unverified:'Уточните счёт списания.',
      account_closed:'Указанный счёт закрыт.',currency_mismatch:'Конвертация валют недоступна.'};
    return say(text[result.validation]||'Уточните условия перевода.');
  }
  if(current==='кому ты можешь перевести деньги?')return result?say(result.payees.map((p,i)=>(i+1)+'. '+p.name).join('\n')):call('payees');
  if(current==='мастерской переведи 100 долларов' || /^мастерская \d{3}$/iu.test(current)){
    if(!result)return call('collect',{mode:current.includes('переведи')?'start':'update'});
    if(result.possibleRecipients?.length)return say(result.possibleRecipients.join(' или ')+' — '+result.verifiedTerms.amountMinor/100+' '+result.verifiedTerms.currency+'?');
    return call('propose',result.verifiedTerms);
  }
  const lookup=current.startsWith('Найди последнюю исходящую');
  const fundsCheck=current.startsWith('Хватит ли на основном');
  const repeatRequest=/^(?:Если хватает, подготовь|Подготовь) такой же перевод/iu.test(current) && !current.endsWith('на другую сумму.');
  if(lookup || fundsCheck || repeatRequest){
    const ref=JSON.parse(messages.findLast(m=>m.role==='system').content).transactionReference;
    if(!result){
      if(lookup)return call('transactions',{accountId:'main'});
      return ref?call('transactionReference',{mode:fundsCheck?'inspect':'repeat',accountId:ref.accountId,transactionId:ref.id}):say('Уточните операцию.');
    }
    if(result.transactions){
      const tx=result.transactions.filter(t=>t.direction==='outgoing').sort((a,b)=>b.at.localeCompare(a.at))[0];
      return call('transactionReference',{mode:'inspect',transactionId:tx.id,accountId:tx.accountId});
    }
    const terms=result.verifiedTerms, money=n=>(n/100).toFixed(2)+' '+terms.currency;
    if(lookup)return say(result.recipientName+' · '+money(terms.amountMinor));
    if(!result.sufficient)return say('Недостаточно средств.');
    if(fundsCheck)return say('Средств хватает. '+result.accountName+': '+money(result.balanceMinor)+'. Разница: '+money(result.balanceMinor-terms.amountMinor)+'.');
    return call('propose',terms);
  }
  const named=/^Найди самое раннее списание с основного счёта в пользу (.+)\.$/u;
  const chainPayee=messages.filter(m=>m.role==='user').map(m=>named.exec(m.content)?.[1]).filter(Boolean).at(-1);
  const funds='На основном счёте хватит средств на такую же сумму?';
  const changed='Подготовь такой же перевод, но на другую сумму.';
  if(chainPayee && (named.test(current)||current===funds||current===changed)){
    const say=content=>Response.json({choices:[{message:{content}}]});
    if(last.role==='user')return call('payees');
    const results=Object.assign({},...messages.filter(m=>m.role==='tool').map(m=>JSON.parse(m.content)));
    const payee=results.payees.find(p=>p.name===chainPayee);
    if(!payee)return say('Получатель не найден.');
    if(!results.transactions){
      const lookups=[['transactions',{accountId:'main',payeeId:payee.id,direction:'outgoing',order:'oldest'}]];
      if(current===funds)lookups.push(['accounts',{}]);
      return Response.json({choices:[{message:{tool_calls:lookups.map(([name,args])=>({
        id:'lookup-'+name,type:'function',function:{name,arguments:JSON.stringify(args)}
      }))}}]});
    }
    const tx=results.transactions.filter(t=>t.payeeId===payee?.id && t.direction==='outgoing' && t.accountId==='main').sort((a,b)=>a.at.localeCompare(b.at))[0];
    if(!tx)return say('Операция не найдена.');
    const money=(tx.amountMinor/100).toFixed(2)+' '+tx.currency;
    if(named.test(current))return say('Найдено списание: '+chainPayee+', '+money+'.');
    if(current===changed)return say('Какую новую сумму в '+tx.currency+' подготовить для '+chainPayee+'?');
    const source=results.accounts.find(a=>a.id===tx.accountId && a.currency===tx.currency && a.status==='open');
    if(!source)return say('Доступный счёт не найден.');
    return say(source.name+': '+(source.balanceMinor/100).toFixed(2)+' '+source.currency+'. На '+money+(source.balanceMinor>=tx.amountMinor?' хватает.':' не хватает.'));
  }
  const boxNotes=["В первой коробке 17 деталей.","Во второй коробке 26 деталей.","Начинай итог с префикса СВОДКА:"];
  if(last.content.startsWith('Новая запись: '))return Response.json({choices:[{message:{content:'Принято. '.repeat(125)+'Исправление внесено.'}}]});
  if(last.content==="Пересчитай итог после моего исправления."){
    const correction=messages.findLast(m=>m.role==='user' && m.content.startsWith('Новая запись: '));
    const ok=correction?.content.length>600 && correction.content.endsWith("Поправка к первой коробке: теперь 19 деталей. Формат СВОДКА: сохраняется.") && messages.some(m=>m.role==='assistant' && m.content.length>600 && m.content.endsWith('Исправление внесено.'));
    return Response.json({choices:[{message:{content:ok?'Обе длинные реплики доставлены.':'Реплики недоступны.'}}]});
  }
  if(boxNotes.includes(last.content))return Response.json({choices:[{message:{content:'Записано.'}}]});
  if(last.content==="Дай итог по двум коробкам: сколько деталей всего?"){
    const userTurns=messages.filter(m=>m.role==='user').map(m=>m.content);
    const expected=[...boxNotes,...Array(9).fill('баланс'),last.content];
    const correct=JSON.stringify(userTurns)===JSON.stringify(expected) && messages.filter(m=>m.role==='assistant' && m.content==='Записано.').length===3;
    return Response.json({choices:[{message:{content:correct?'Контекст проверен.':'Контекст отсутствует.'}}]});
  }
  if(/^мастерская \d{3}$/iu.test(last.content))return Response.json({choices:[{message:{tool_calls:[{id:'selected',type:'function',function:{name:'propose',arguments:JSON.stringify({accountId:'usd',payeeId:'p0',currency:'USD',amountMinor:10000})}}]}}]})
  if (result?.transactions) return say(JSON.stringify({transactions:result.transactions.slice(0,5),
    omitted:result.omitted+Math.max(0,result.transactions.length-5)}));
  if (last.role === 'tool') return Response.json({choices:[{message:{content:last.content}}]})
  if(last.content==='Перевод 10 USD получателю p0')return Response.json({choices:[{message:{tool_calls:[{id:'usd',type:'function',function:{name:'propose',arguments:JSON.stringify({accountId:'usd',payeeId:'p0',currency:'USD',amountMinor:1000})}}]}}]})
  if(last.content.includes('Проверка разметки')) return Response.json({choices:[{message:{content:'**Жирный** *курсив*\n- `код`\n1. [Ссылка](https://example.org) [опасная](javascript:void) <img src=x>'}}]})
  const name = /баланс/i.test(last.content) ? 'accounts' : /истори/i.test(last.content) ? 'transactions' : 'propose'
  const args = name === 'propose' ? {accountId:'main',payeeId:'p0',currency:'BYN',amountMinor:7500} : {}
  return Response.json({choices:[{message:{tool_calls:[{id:'fixture',type:'function',function:{name,arguments:JSON.stringify(args)}}]}}]})
}
