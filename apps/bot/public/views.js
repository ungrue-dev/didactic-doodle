import {renderDocuments} from './documents.js';
import {renderPromises} from './promises.js';
function element(parent,tag,text){
  const node=document.createElement(tag);
  if(text!==undefined) node.textContent=text;
  parent.append(node);
  return node;
}
function inline(parent,text){
  const markers=/(`[^`\n]+`|\*\*[^*\n]+\*\*|\*[^*\n]+\*|\[[^\]\n]+\]\(https?:\/\/[^\s()]+\))/gi;
  let pos=0;
  for(const match of text.matchAll(markers)){
    parent.append(text.slice(pos,match.index));
    const token=match[0];
    if(token[0]==='['){
      const end=token.indexOf('](');
      let url;
      try{url=new URL(token.slice(end+2,-1))}catch{}
      if(url && ['http:','https:'].includes(url.protocol) && !url.username && !url.password){
        const link=element(parent,'a',token.slice(1,end));link.href=url.href;link.rel='noreferrer noopener';
      }else parent.append(token);
    }else{
      const n=token.startsWith('**')?2:1;
      element(parent,token[0]==='`'?'code':n===2?'strong':'em',token.slice(n,-n));
    }
    pos=match.index+token.length;
  }
  parent.append(text.slice(pos));
}
export function markdown(parent,text){
  parent.replaceChildren();
  let block;
  for(const line of text.split(/\r?\n/)){
    if(!line.trim()){block=null;continue}
    const bullet=/^\s*([-*+]|\d+\.)\s+(.+)$/.exec(line);
    const tag=bullet?(/^\d/.test(bullet[1])?'ol':'ul'):'p';
    if(block?.localName!==tag) block=element(parent,tag);
    else if(!bullet) block.append(document.createElement('br'));
    inline(bullet?element(block,'li'):block,bullet?bullet[2]:line);
  }
}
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
    if(changed)document.querySelector('main').scrollTop=0;
    const hash = '#' + view;
    if (location.hash !== hash && (view !== 'overview' || location.hash)) {
      history.pushState(null,'',location.pathname+location.search+hash);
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
    if(view==='chats'){await historyUI.showArchive(panel);return}
    if(view==='documents'){await renderDocuments(panel);return}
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
      if(view==='receipts'){
        const [{receipts},{transactions}]=await Promise.all([read('receipts'),read('transactions')]);
        rows=[...receipts,...transactions.filter(tx=>tx.direction==='incoming' && tx.eventKey)]
          .sort((a,b)=>(b.transaction||b).at.localeCompare((a.transaction||a).at));
      }else rows=(await read(view))[view];
      if(current!==version)return;
      if(!rows.length){status.textContent=view==='receipts'?'Квитанции появятся после подтверждения перевода.':'В этой сессии пока нет операций.';return}
      status.remove();
      const list=element(panel,'ul');
      for(const row of rows){
        const tx=row.transaction||row;
        const item=element(list,'li');
        const money=new Intl.NumberFormat('ru-RU',{style:'currency',currency:tx.currency}).format(tx.amountMinor/100);
        const label=(tx.direction==='incoming'?'Поступление':'Списание')+' · '+money;
        const link=element(item,'button',label);
        link.className='activity-text';
        link.onclick=()=>{
          emphasizeText(link);
          openReceipt(row,{id:row.draftId,payeeId:tx.payeeId,payeeName:row.payeeName});
        };
        element(item,'small',[row.payeeName||tx.payeeId,tx.accountName||tx.accountId,new Date(tx.at).toLocaleString('ru-RU')].join(' · '));
      }
    }catch(error){
      if(current!==version)return;
      status.textContent='Не удалось загрузить раздел.';
      element(panel,'button','Повторить').onclick=()=>select(view);
    }
  }
  for(const button of tabs)button.onclick=()=>{select(button.dataset.view);if(button.dataset.view!=='chat')emphasizeText(button)};
  const route=()=>tabs.find(tab=>tab.dataset.view===location.hash.slice(1))?.dataset.view || 'overview';
  window.addEventListener('hashchange',()=>select(route(),false));
  select(route(),false);
  return {openSection:(view,review)=>select(view,true,review),pendingChanged(){refreshPending();pendingChannel?.postMessage('refresh')}};
}

export function installHistory({post,activate,blocked,showError}){
  let thread={id:null},generation=0;
  const inflight=new Map(),errors=new Map();
  const key='vadarod.activeChat';
  function saved(){try{return localStorage.getItem(key)}catch{return null}}
  function persist(id){try{if(id)localStorage.setItem(key,id);else localStorage.removeItem(key)}catch{}}
  function changed(){document.querySelector('#activity .archive-panel')?.dispatchEvent(new Event('archive-updated'))}
  async function select(id,background=false){
    const own=++generation,page=document.body.dataset.page;
    blocked(true);
    try{
      const pending=inflight.get(id);
      const result=pending?null:await post({action:'openArchive',chatId:id,includeIndex:false});
      if(own!==generation || document.body.dataset.page!==page)return;
      thread=pending?.thread || {id:result.chat.id};persist(thread.id);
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
    generation++;thread={id:null};persist(null);
    blocked(false);activate([],null,background);
  }
  function restoreChat(){
    if(thread.id || thread.creating)return thread.id;
    const id=saved();return id?select(id,true):null;
  }
  return {
    get id(){return thread.id},get thread(){return thread},
    newDashboard(){fresh(true)},
    restoreChat,
    async showArchive(panel){
      const section=element(panel,'section');section.className='archive-panel';
      const head=element(section,'div');head.className='archive-head';
      const h=element(head,'h1','Все чаты');h.tabIndex=-1;h.focus();
      const add=element(head,'button','Новый чат');add.className='archive-new';add.onclick=()=>fresh();
      const status=element(section,'p','Загружаю чаты…');status.setAttribute('role','status');
      const rows=element(section,'ul');
      const more=element(section,'button','Показать ещё');more.className='archive-more';more.hidden=true;
      const entries=new Map();let cursor=0,version=0,recheck;
      function update(chat){
        let item=entries.get(chat.id);
        if(!item){
          item=document.createElement('li');
          const button=element(item,'button');button.className='archive-entry';
          element(button,'strong');element(button,'time');
          button.onclick=async()=>{button.disabled=true;if(!await select(chat.id))status.textContent='Не удалось открыть чат.';button.disabled=false};
          entries.set(chat.id,item);
        }
        const button=item.firstElementChild,title=button.firstElementChild,time=button.lastElementChild;
        if(title.textContent!==chat.title)title.textContent=chat.title;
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
            if(!section.isConnected || current!==version)return;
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
            recheck=setTimeout(()=>{if(section.isConnected)changed()},750);
          }
        }catch(error){
          if(!section.isConnected || current!==version)return;
          status.textContent=error.message;more.hidden=false;more.textContent='Повторить';
          more.onclick=()=>page(refresh);
          return;
        }finally{if(current===version)more.disabled=false}
        more.onclick=()=>page();
      }
      section.addEventListener('archive-updated',()=>page(true));
      await page();
    },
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
