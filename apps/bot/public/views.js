import {installTransactionFilters} from './transaction-search.js';
import {newDocumentForm,renderDocuments} from './documents.js';
import {renderPromises} from './promises.js';
function element(parent,tag,text){
  const node=document.createElement(tag);
  if(text!==undefined) node.textContent=text;
  parent.append(node);
  return node;
}
export {markdown} from './markdown.js';
function emphasizeText(button){
  if (matchMedia('(prefers-reduced-motion: reduce)').matches)return;
  for(const animation of button.getAnimations())if(animation.id==='text-activation')animation.cancel();
  button.animate([{color:'#187653',offset:0},{color:'#187653',offset:.35},{color:getComputedStyle(button).color}],{id:'text-activation',duration:260,easing:'ease-out'});
}
export function installViews(openReceipt,historyUI,refreshDashboard,reviewDraft,currentSection){
  const panel=document.querySelector('#activity'),intro=document.querySelector('#intro'),log=document.querySelector('#log');
  const tabs=[...document.querySelectorAll('[data-view]')];
  let version=0,entrance,expiryTimer,activeView=null;
  const pendingChannel=typeof BroadcastChannel==='function'?new BroadcastChannel('vadarod.pending'):null;
  function refreshPending(){
    if(document.querySelector('[data-view=pending][aria-current]'))select('pending',false);
  }
  if(pendingChannel)pendingChannel.onmessage=refreshPending;
  document.addEventListener('visibilitychange',()=>{if(!document.hidden)refreshPending()});
  window.addEventListener('pageshow',event=>{if(event.persisted)refreshPending()});
  async function select(view,focus=true,review){
    clearTimeout(expiryTimer);
    const changed = view !== activeView;
    const newVisit = view === 'overview' && changed;
    activeView = view;
    document.body.dataset.page = view;
    document.body.classList.toggle('viewing-forecast',view==='overview' && review?.kind==='cashflow');
    currentSection(view);
    historyUI.showHistory(view==='chat',review?.kind==='chatHistory');
    if(changed)document.querySelector('main').scrollTop=0;
    const creatingDocument=view==='documents' && review?.kind==='newDocument';
    const archiveRoute=view==='chat' && review?.kind==='chatHistory';
    const hash=creatingDocument?'#documents/new':archiveRoute?'#chat/history':'#'+view;
    if (location.hash !== hash && (view !== 'overview' || location.hash)) {
      history.pushState(archiveRoute?{fromChat:location.hash==='#chat'}:null,'',location.pathname+location.search+hash);
    }
    const current=++version,chat=view==='chat'||view==='overview';
    for(const button of tabs){
      if(button.dataset.view===view)button.setAttribute('aria-current','page');
      else button.removeAttribute('aria-current');
    }
    panel.hidden=chat;log.hidden=!chat;intro.hidden=!chat||Boolean(log.children.length);
    document.querySelector('footer').hidden=!chat;document.querySelector('#incoming').hidden=!chat;
    entrance?.cancel();
    const surface=chat?(intro.hidden?log:intro):panel;
    if(!matchMedia('(prefers-reduced-motion: reduce)').matches)entrance=surface.animate([{opacity:.65},{opacity:1}],{duration:180,easing:'ease-out'});
    panel.replaceChildren();
    if(chat){
      if(newVisit){refreshDashboard(review);await historyUI.newDashboard();}
      else if(view==='overview' && review?.kind==='cashflow')refreshDashboard(review);
      else if(view==='chat')await historyUI.restoreChat();
      if(focus && current===version && review?.kind!=='cashflow'){
        if(matchMedia('(max-width:800px)').matches){
          const title=document.querySelector(view==='overview'?'#overview-title':'.assistant-title');
          title.tabIndex=-1;title.focus({preventScroll:true});
        }else document.querySelector('#msg').focus();
      }
      return;
    }
    if(view==='documents'){
      if(creatingDocument){
        newDocumentForm(panel,id=>{
          history.replaceState(null,'',location.pathname+location.search+'#documents');
          select('documents',true,{createdId:id});
        });
      }else await renderDocuments(panel,()=>select('documents',true,{kind:'newDocument'}),review?.createdId);
      return;
    }
    if(view==='promises'){
      if(focus){panel.tabIndex=-1;panel.focus({preventScroll:true})}
      await renderPromises(panel,review);return;
    }
    const title=element(panel,'h1',tabs.find(b=>b.dataset.view===view).textContent);
    title.tabIndex=-1;if(focus)title.focus();
    const status=element(panel,'p','Загружаю…');status.setAttribute('role','status');
    try{
      async function read(kind){
        const response=await fetch('/api/activity?view='+kind,{cache:'no-store'});
        const data=await response.json();
        if(!response.ok)throw Error(data.error);
        return data;
      }
      let rows;
      if(view==='pending'){
        const started=performance.now();
        const data=await read(view);
        if(current!==version)return;
        if(!data.pending.length){status.textContent='Нет переводов на подтверждении.';return}
        if(!Number.isSafeInteger(data.refreshAfterMs) || data.refreshAfterMs<=0)throw Error();
        const remaining=data.refreshAfterMs-(performance.now()-started);
        expiryTimer=setTimeout(refreshPending,Math.max(0,remaining));
        if(remaining<=0)return;
        const list=element(panel,'ul');
        for(const row of data.pending){
          const item=element(list,'li');
          const amount=new Intl.NumberFormat('ru-RU',{style:'currency',currency:row.currency}).format(row.amountMinor/100);
          const label=row.payeeName+' · '+amount;
          const review=element(item,'button',label);
          review.className='activity-text';review.dataset.reviewDraft=row.id;
          review.setAttribute('aria-label','Проверить перевод: '+label);
          review.onclick=()=>reviewDraft(row.id,review);
          const live=document.getElementById('draft-'+row.id);
          if(live || row.chatId){
            const link=element(item,'button','Исходный чат');link.className='pending-source';
            link.setAttribute('aria-label',label+' — открыть исходный чат');
            link.onclick=async()=>{
              if(live?.isConnected){await select('chat',false);if(live.isConnected)live.focus();return}
              if(!await historyUI.openChat(row.chatId) && current===version){
                status.textContent='Не удалось открыть исходный чат.';status.hidden=false;
              }
            };
          }
          element(item,'small','Счёт · '+row.accountName+' · '+new Date(row.at).toLocaleString('ru-RU'));
        }
        status.hidden=true;
        return;
      }
      const {transactions}=await read('transactions');
      rows=transactions.toSorted((a,b)=>b.at.localeCompare(a.at));
      let receiptIndex;
      async function recordFor(tx){
        if(tx.direction!=='outgoing')return tx;
        receiptIndex??=read('receipts').then(({receipts})=>new Map(receipts.map(r=>[r.transaction.id,r])))
          .catch(error=>{receiptIndex=undefined;throw error});
        return (await receiptIndex).get(tx.id) || tx;
      }
      if(current!==version)return;
      installTransactionFilters(panel,status,rows,(list,row)=>{
        const tx=row.transaction||row;
        const item=element(list,'li');
        const money=new Intl.NumberFormat('ru-RU',{style:'currency',currency:tx.currency}).format(tx.amountMinor/100);
        const label=(tx.direction==='incoming'?'Поступление':'Списание')+' · '+money;
        const link=element(item,'button',label);
        link.className='activity-text';link.dataset.transactionId=tx.id;
        link.onclick=async()=>{
          if(link.getAttribute('aria-busy')==='true')return;
          emphasizeText(link);link.setAttribute('aria-busy','true');
          try{
            const receipt=await recordFor(tx);
            if(current===version && link.isConnected)openReceipt(receipt,{id:receipt.draftId,payeeId:tx.payeeId,payeeName:tx.payeeName},link);
          }catch{
            if(current===version){
              status.textContent='Не удалось загрузить чек. Нажмите на операцию ещё раз.';
              status.hidden=false;
            }
          }finally{link.removeAttribute('aria-busy')}
        };
        element(item,'small',[row.payeeName||tx.payeeId,tx.accountName||tx.accountId,new Date(tx.at).toLocaleString('ru-RU')].join(' · '));
      });
    }catch(error){
      if(current!==version)return;
      status.textContent='Банк временно недоступен. Повторите загрузку или откройте «Обзор», чтобы проверить последние операции.';
      element(panel,'button','Повторить').onclick=()=>select(view);
      element(panel,'button','Открыть обзор').onclick=()=>select('overview');
    }
  }
  for(const button of tabs)button.onclick=()=>{select(button.dataset.view);if(button.dataset.view!=='chat')emphasizeText(button)};
  const route=()=>{
    if(location.hash==='#chats'){
      history.replaceState(null,'',location.pathname+location.search+'#chat/history');
    }
    if(location.hash==='#chat/history')return select('chat',false,{kind:'chatHistory'});
    if(location.hash==='#receipts')history.replaceState(null,'',location.pathname+location.search+'#transactions');
    return location.hash==='#documents/new'?select('documents',false,{kind:'newDocument'}):
    select(tabs.find(tab=>tab.dataset.view===location.hash.slice(1))?.dataset.view || 'overview',false);
  };
  document.querySelector('#history-toggle').onclick=()=>{
    if(location.hash!=='#chat/history')return select('chat',false,{kind:'chatHistory'});
    if(history.state?.fromChat)return history.back();
    history.replaceState(null,'',location.pathname+location.search+'#chat');
    select('chat',false);
  };
  window.addEventListener('hashchange',route);
  route();
  return {openSection:(view,review)=>select(view,true,review),pendingChanged(){refreshPending();pendingChannel?.postMessage('refresh')}};
}

export function installHistory({post,activate,blocked,showError}){
  let thread={id:null},generation=0;
  const inflight=new Map(),errors=new Map();
  const key='vadarod.activeChat';
  function saved(){try{return localStorage.getItem(key)}catch{return null}}
  function persist(id){try{if(id)localStorage.setItem(key,id);else localStorage.removeItem(key)}catch{}}
  const section=document.querySelector('#chat-archive');
  const toggle=document.querySelector('#history-toggle');
  const compact=matchMedia('(max-width:800px)');
  const rows=section.querySelector('ul'),status=section.querySelector('[role=status]'),more=section.querySelector('.archive-more');
  const entries=new Map();
  let cursor=0,version=0,recheck;
  function changed(){if(!section.hidden)section.dispatchEvent(new Event('archive-updated'))}
  function markActive(){
    for(const [id,item] of entries){
      if(id===thread.id)item.firstElementChild.setAttribute('aria-current','true');
      else item.firstElementChild.removeAttribute('aria-current');
    }
  }
  function showHistory(inAssistant,expanded=false){
    const visible=inAssistant && (!compact.matches || expanded);
    const opening=section.hidden && visible;
    section.hidden=!visible;
    toggle.setAttribute('aria-expanded',String(visible));
    toggle.textContent=visible?'К диалогу':'Чаты';
    if(opening)changed();
    if(!visible)clearTimeout(recheck);
  }
  compact.addEventListener('change',()=>showHistory(document.body.dataset.page==='chat',location.hash==='#chat/history'));
  async function select(id,background=false){
    const own=++generation,page=document.body.dataset.page;
    blocked(true);
    try{
      const pending=inflight.get(id);
      const result=pending?null:await post({action:'openArchive',chatId:id,includeIndex:false});
      if(own!==generation || document.body.dataset.page!==page)return;
      thread=pending?.thread || {id:result.chat.id};persist(thread.id);
      markActive();
      activate(result?.messages||[],errors.get(id),background,pending?.nodes);
      return thread.id;
    }catch(error){
      if(own===generation){
        if(error.status===404 && saved()===id)persist(null);
        showError(error.message);
      }
    }finally{if(own===generation)blocked(false)}
  }
  function fresh(background=false){
    generation++;thread={id:null};persist(null);markActive();
    blocked(false);activate([],null,background);
  }
  function restoreChat(){
    if(thread.id || thread.creating)return thread.id;
    const id=saved();return id?select(id,true):null;
  }
  document.querySelector('#assistant-new-chat').onclick=()=>fresh();
  function update(chat){
    let item=entries.get(chat.id);
    if(!item){
      item=document.createElement('li');
      const button=element(item,'button');button.className='archive-entry';
      element(button,'strong');element(button,'time');
      button.onclick=async()=>{
        button.disabled=true;
        if(!await select(chat.id))status.textContent='Не удалось открыть чат.';
        button.disabled=false;
      };
      entries.set(chat.id,item);
    }
    const button=item.firstElementChild,title=button.firstElementChild,time=button.lastElementChild;
    if(title.textContent!==chat.title){title.textContent=chat.title;button.title=chat.title}
    time.hidden=!chat.updatedAt;
    if(chat.updatedAt && time.dateTime!==chat.updatedAt){
      time.dateTime=chat.updatedAt;
      time.textContent=new Date(chat.updatedAt).toLocaleString('ru-RU',{dateStyle:'short',timeStyle:'short'});
    }
    if(chat.id===thread.id)button.setAttribute('aria-current','true');
    else button.removeAttribute('aria-current');
    return item;
  }
  async function page(refresh=false){
    const current=++version;
    clearTimeout(recheck);more.disabled=true;
    try{
      let offset=refresh?0:cursor;
      const batch=new Map(),visibleCount=entries.size;
      do{
        const data=await post({action:'listChats',cursor:offset});
        if(section.hidden || current!==version)return;
        for(const chat of data.chats)batch.set(chat.id,chat);
        offset=data.nextCursor;
      }while(refresh && offset!==undefined && batch.size<visibleCount);
      const focus=document.activeElement;
      let anchor=refresh?rows.firstElementChild:null;
      for(const chat of batch.values()){
        const item=update(chat);
        if(refresh || !item.parentNode){
          if(item!==anchor)rows.insertBefore(item,anchor);
          anchor=item.nextElementSibling;
        }
      }
      if(refresh)for(const [id,item] of entries){
        if(!batch.has(id)){item.remove();entries.delete(id)}
      }
      if(focus?.isConnected && rows.contains(focus) && document.activeElement===document.body)focus.focus({preventScroll:true});
      cursor=offset;more.hidden=cursor===undefined;more.textContent='Показать ещё';
      status.textContent=entries.size?'':'В этой сессии ещё нет сохранённых чатов.';
      // A first turn may reach the archive between this read and the long model reply.
      if([...inflight.keys()].some(id=>!entries.has(id))){
        recheck=setTimeout(changed,750);
      }
    }catch(error){
      if(section.hidden || current!==version)return;
      status.textContent=error.message;more.hidden=false;more.textContent='Повторить';
      more.onclick=()=>page(refresh);
      return;
    }finally{if(current===version)more.disabled=false}
    more.onclick=()=>page();
  }
  section.addEventListener('archive-updated',()=>page(true));
  return {
    get id(){return thread.id},get thread(){return thread},
    newDashboard(){fresh(true)},
    restoreChat,showHistory,
    openChat(id){return select(id)},
    ensure(target){
      if(target.id)return target.id;
      target.creating??=post({action:'newChat'}).then(({chat})=>{
        target.id=chat.id;
        if(target===thread)persist(chat.id);
        return chat.id;
      }).finally(()=>{delete target.creating});
      return target.creating;
    },
    track(thread,nodes){inflight.set(thread.id,{thread,nodes});changed()},
    finished(id){inflight.delete(id);changed()},
    failed(id,message){if(id)errors.set(id,message)},
    changed
  };
}
