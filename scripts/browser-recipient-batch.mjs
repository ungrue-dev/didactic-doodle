import assert from 'node:assert/strict';

// Replay the provider behaviour seen in the report: either transfer may be
// quoted just by recipient even though its separate amount is explicit.
export function recipientBatchScenario(){
  const examples=new Map();
  function model(url,messages){
    if(!new URL(url).pathname.endsWith('/chat/completions') || !messages)return;
    const prompt=messages.findLast(row=>row.role==='user')?.content;
    const items=examples.get(prompt);
    if(!items)return;
    const last=messages.at(-1);
    let response;
    if(last.role==='user'){
      response={tool_calls:[{id:'recipient-batch',type:'function',function:{
        name:'proposeBatch',arguments:JSON.stringify({items})
      }}]};
    }else{
      const result=messages.filter(row=>row.role==='tool').map(row=>JSON.parse(row.content)).at(-1);
      response={content:result?.validation
        ? 'quote_not_unique. Не хочу создавать дубликат.'
        : 'Проверьте два отдельных черновика.'};
    }
    return Response.json({choices:[{message:response}]});
  }

  async function check({evaluate,waitFor,view,press,api}){
    const read=view=>evaluate('fetch("/api/activity?view='+view+'").then(r=>r.json()).then(data=>data.'+view+')');
    const before=await read('transactions'),receipts=await read('receipts');
    const balances=async()=>(await api({action:'getOverview'})).accounts.map(({id,balanceMinor})=>({id,balanceMinor}));
    const originalBalances=await balances();
    async function fresh(){
      await view('chats');await press('document.querySelector(".archive-new")');
      await waitFor('document.body.dataset.page==="chat" && !document.querySelector("footer form button").disabled');
    }
    await fresh();
    const {chat:{id:chatId}}=await api({action:'newChat'});
    const {payeeDirectory}=await api({action:'chat',chatId,message:'Оплати',requestId:crypto.randomUUID()});
    const payee=payeeDirectory.payees.find(person=>person.name==='Бумага «Крапинка»') || payeeDirectory.payees[0];
    assert.ok(payee);
    const promptStart='Подготовь два платежа с основного счёта получателю '+payee.name+': ';
    const rows=[20000,40000].map(amountMinor=>({amountMinor,quote:payee.name,payeeId:payee.id,accountId:'main',currency:'BYN'}));
    const repeated='Подготовь перевод 200 BYN с основного счёта получателю '+payee.name+'; подготовь перевод 400 BYN с основного счёта получателю '+payee.name;
    const missingAccount='Подготовь два платежа получателю '+payee.name+': 200 и 400 BYN';
    for(const text of [repeated,promptStart+'200 BYN и 400 BYN',promptStart+'200 и 400 BYN',missingAccount])examples.set(text,rows);

    for(const text of examples.keys()){
      await fresh();
      const previous=new Set((await read('pending')).map(d=>d.id));
      await evaluate('document.querySelector("#msg").value='+JSON.stringify(text)+';document.querySelector("footer form").requestSubmit()');
      await waitFor('document.querySelector("#log article:not(.mine):not(.waiting)") && !document.querySelector("footer form button").disabled');
      const answer=await evaluate('document.querySelector("#log article:last-child").innerText');
      assert.doesNotMatch(answer,/quote_not_unique|[a-z]+_[a-z]+|дубликат|предполагаю|догадк/iu,text+' → '+answer);
      const cards=await evaluate(`[...document.querySelectorAll('#log .batch-drafts aside')].map(card=>({
        id:card.id.slice('draft-'.length),text:card.innerText,
        controls:[...card.querySelectorAll('[data-action]')].map(b=>b.dataset.action)
      }))`);
      const additions=(await read('pending')).filter(row=>!previous.has(row.id));
      if(text===missingAccount){
        assert.match(answer,/сч[её]т/iu,'An ambiguous BYN source needs a concrete question. '+answer);
        assert.equal(cards.length,0);assert.equal(additions.length,0);
      }else{
        assert.equal(cards.length,2,text+' → '+answer);
        assert.equal(new Set(cards.map(row=>row.id)).size,2);
        for(const [index,card] of cards.entries()){
          const bank=additions.find(row=>row.id===card.id);
          assert.ok(bank);assert.equal(bank.payeeName,payee.name);
          const {draft}=await evaluate('fetch('+JSON.stringify('/api/activity?view=draft&id='+card.id)+').then(r=>r.json())');
          assert.equal(draft.payeeId,payee.id);assert.equal(draft.accountId,'main');
          assert.equal(bank.currency,'BYN');assert.equal(bank.amountMinor,rows[index].amountMinor);
          assert(card.text.includes(payee.name));assert.deepEqual(card.controls,['confirm','cancel']);
        }
        assert.equal(additions.length,2);
        await view('pending');
        for(const {id} of cards)await waitFor('document.querySelector('+JSON.stringify('#activity [data-review-draft="'+id+'"]')+')');
      }
      assert.equal(await evaluate('document.documentElement.scrollWidth<=innerWidth'),true);
      assert.deepEqual(await read('transactions'),before);assert.deepEqual(await read('receipts'),receipts);
      assert.deepEqual(await balances(),originalBalances);
    }
  }
  return {model,check};
}
