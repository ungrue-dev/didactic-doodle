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
export function installViews(openReceipt,historyUI,refreshDashboard,reviewDraft){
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
  async function select(view,focus=true){
    clearTimeout(expiryTimer);
    const newVisit = view === 'overview' && view !== activeView;
    activeView = view;
    document.body.dataset.page = view;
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
    if(chat){
      if(newVisit){refreshDashboard();await historyUI.newDashboard();}
      if(focus && current===version)document.querySelector('#msg').focus();
      return;
    }
    panel.replaceChildren();
    if(view==='chats'){await historyUI.showArchive(panel);return}
    if(view==='documents'){await renderDocuments(panel);return}
    if(view==='promises'){await renderPromises(panel);return}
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
              if(live?.isConnected){select('chat');live.focus();return}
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
  return ()=>{refreshPending();pendingChannel?.postMessage('refresh')};
}

export function installHistory({post,activate,blocked,showError}){
  const nav=document.querySelector('#threads'),slot=document.querySelector('#rail-slot');
  const list=document.querySelector('#thread-list'),status=document.querySelector('#thread-status');
  const retry=document.querySelector('#thread-retry'),create=document.querySelector('#new-chat');
  const opener=document.querySelector('#drawer-open'),media=matchMedia('(max-width:800px)');
  let active=null,generation=0,listVersion=0,entries=[],drawer=null;
  const inflight=new Map(),errors=new Map();
  const key='vadarod.activeChat';
  function saved(){try{return localStorage.getItem(key)}catch{return null}}
  function persist(id){try{if(id)localStorage.setItem(key,id);else localStorage.removeItem(key)}catch{}}
  function closeDrawer(){if(drawer)drawer.close()}
  opener.onclick=()=>{
    if(drawer)return;
    drawer=document.createElement('dialog');drawer.className='thread-drawer';drawer.setAttribute('aria-label','История чатов');
    document.body.append(drawer);drawer.append(nav);drawer.showModal();
    opener.setAttribute('aria-expanded','true');document.querySelector('#drawer-close').focus();
    drawer.onclose=()=>{slot.append(nav);drawer.remove();drawer=null;opener.setAttribute('aria-expanded','false');if(media.matches)opener.focus()};
  };
  media.addEventListener('change',()=>{if(!media.matches)closeDrawer()});
  document.querySelector('#drawer-close').onclick=closeDrawer;
  function note(text,again){
    status.textContent=text;retry.hidden=!again;retry.onclick=again||null;
  }
  function render(){
    list.replaceChildren();
    for(const entry of entries){
      const button=element(list,'button',entry.title||'Новый чат');
      button.title=button.textContent;
      if(entry.id===active)button.setAttribute('aria-current','page');
      button.onclick=()=>{
        if(entry.id===active && !create.disabled){
          document.querySelector('[data-view=chat]').click();closeDrawer();return;
        }
        select(entry.id);
      };
    }
  }
  async function refresh(){
    const version=++listVersion;
    const page=await post({action:'openArchive'});
    if(version!==listVersion)return;
    entries=page.chats;render();note(entries.length?'':'Здесь появятся ваши чаты.');
  }
  async function select(id,createNew=false,preserveBlank=false,initial=false){
    const own=++generation;
    blocked(true);create.disabled=true;note(createNew?'Создаю чат…':'Открываю чат…');
    try{
      if(inflight.has(id))await inflight.get(id);
      const result=await post(createNew?{action:'newChat'}:{action:'openArchive',chatId:id});
      if(own!==generation)return;
      const messages=result.messages||[];
      if(result.chats)entries=result.chats;
      ++listVersion;active=result.chat.id;persist(active);
      if(createNew)entries=[result.chat,...entries.filter(item=>item.id!==active)];
      if(!preserveBlank)activate(messages,errors.get(active),initial);
      render();note('');closeDrawer();
      return active;
    }catch(error){
      if(own===generation){
        if(error.status===404 && saved()===id){persist(null);await refresh();if(own!==generation)return}
        note(error.message,()=>select(id,createNew,false,initial));showError(error.message);
      }
    }
    finally{if(own===generation){blocked(false);create.disabled=false}}
  }
  let creating=null;
  function fresh(background=false){
    const pending={};
    creating=pending;
    active=null;persist(null);
    activate([],null,background);
    closeDrawer();
    pending.ready=select(null,true,true,background).finally(()=>{
      if(creating===pending)creating=null;
    });
    return pending.ready;
  }
  create.onclick=()=>fresh();
  async function start(){
    blocked(true);create.disabled=true;note('Загружаю чаты…');
    try{
      const id=saved();
      const dashboard=!location.hash || location.hash==='#overview';
      if(id && !dashboard)await select(id,false,false,true);
      else{await refresh();blocked(false);create.disabled=false}
    }catch(error){note(error.message,start);showError(error.message);create.disabled=false;blocked(false)}
  }
  const ready=start();
  return {
    ready, get id(){return active}, get creating(){return Boolean(creating)},
    async newDashboard(){await ready;return fresh(true)},
    async showArchive(panel){
      const section=element(panel,'section');section.className='archive-panel';
      const head=element(section,'div');head.className='archive-head';
      const h=element(head,'h1','Все чаты');h.tabIndex=-1;h.focus();
      const add=element(head,'button','Новый чат');add.onclick=()=>{add.disabled=true;fresh().finally(()=>add.disabled=false)};
      const status=element(section,'p','Загружаю чаты…');status.setAttribute('role','status');
      const rows=element(section,'ul');
      const more=element(section,'button','Показать ещё');more.hidden=true;
      const seen=new Set();let cursor=0;
      async function page(){
        more.disabled=true;
        try{
          const data=await post({action:'listChats',cursor});
          if(!section.isConnected)return;
          for(const chat of data.chats){
            if(seen.has(chat.id))continue;
            seen.add(chat.id);
            const li=element(rows,'li'),button=element(li,'button');button.className='archive-entry';
            element(button,'strong',chat.title);
            if(chat.updatedAt){
              const time=element(button,'time',new Date(chat.updatedAt).toLocaleString('ru-RU',{dateStyle:'short',timeStyle:'short'}));
              time.dateTime=chat.updatedAt;
            }
            if(chat.id===active)button.setAttribute('aria-current','true');
            button.onclick=async()=>{button.disabled=true;if(!await select(chat.id))status.textContent='Не удалось открыть чат.';button.disabled=false};
          }
          cursor=data.nextCursor;
          more.hidden=cursor===undefined;
          more.textContent='Показать ещё';
          status.textContent=rows.children.length?'':'В этой сессии ещё нет сохранённых чатов.';
        }catch(error){status.textContent=error.message;more.hidden=false;more.textContent='Повторить'}
        finally{more.disabled=false}
      }
      more.onclick=page;await page();
    },
    openChat(id){return select(id)},
    async ensure(){await ready;return creating?.ready || active || select(null,true,true)},
    track(id,work){inflight.set(id,work);work.finally(()=>{if(inflight.get(id)===work)inflight.delete(id)})},
    failed(id,message){errors.set(id,message);if(id!==active)note((entries.find(e=>e.id===id)?.title||'Чат')+' — '+message)},
    async changed(){try{await refresh()}catch(error){note(error.message,()=>this.changed())}}
  };
}
