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
export function installViews(openReceipt){
  const panel=document.querySelector('#activity'),intro=document.querySelector('#intro'),log=document.querySelector('#log');
  const tabs=[...document.querySelectorAll('[data-view]')];
  let version=0;
  async function select(view){
    const current=++version,chat=view==='chat';
    for(const button of tabs){
      if(button.dataset.view===view)button.setAttribute('aria-current','page');
      else button.removeAttribute('aria-current');
    }
    panel.hidden=chat;log.hidden=!chat;intro.hidden=!chat||Boolean(log.children.length);
    document.querySelector('footer').hidden=!chat;document.querySelector('#incoming').hidden=!chat;
    if(chat){document.querySelector('#msg').focus();return}
    panel.replaceChildren();
    const title=element(panel,'h1',tabs.find(b=>b.dataset.view===view).textContent);
    title.tabIndex=-1;title.focus();
    const status=element(panel,'p','Загружаю…');status.setAttribute('role','status');
    try{
      const response=await fetch('/api/activity?view='+view,{cache:'no-store'});
      const data=await response.json();
      if(current!==version)return;
      if(!response.ok)throw Error(data.error);
      const rows=data[view];
      if(!rows.length){status.textContent=view==='receipts'?'Квитанции появятся после подтверждения перевода.':'В этой сессии пока нет операций.';return}
      status.remove();
      const list=element(panel,'ul');
      for(const row of rows){
        const tx=row.transaction||row;
        const item=element(list,'li');
        const money=new Intl.NumberFormat('ru-RU',{style:'currency',currency:tx.currency}).format(tx.amountMinor/100);
        const label=(tx.direction==='incoming'?'Поступление':'Списание')+' · '+money;
        if(view==='receipts')element(item,'button',label).onclick=()=>openReceipt(row,{id:row.draftId,payeeId:tx.payeeId,payeeName:row.payeeName});
        else element(item,'strong',label);
        element(item,'small',[row.payeeName||tx.payeeId,tx.accountName||tx.accountId,new Date(tx.at).toLocaleString('ru-RU')].join(' · '));
      }
    }catch(error){
      if(current!==version)return;
      status.textContent='Не удалось загрузить раздел.';
      element(panel,'button','Повторить').onclick=()=>select(view);
    }
  }
  for(const button of tabs)button.onclick=()=>select(button.dataset.view);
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
    const rows=[];
    let cursor=0;
    do{
      const page=await post({action:'listChats',cursor});
      if(version!==listVersion)return;
      rows.push(...page.chats);
      cursor=page.nextCursor;
    }while(cursor!==undefined);
    entries=Array.from(new Map(rows.map(chat=>[chat.id,chat])).values());render();note(entries.length?'':'Здесь появятся ваши чаты.');
  }
  async function select(id,createNew=false,preserveBlank=false){
    const own=++generation;
    blocked(true);create.disabled=true;note(createNew?'Создаю чат…':'Открываю чат…');
    try{
      if(inflight.has(id))await inflight.get(id);
      const result=await post(createNew?{action:'newChat'}:{action:'getChat',chatId:id});
      if(own!==generation)return;
      let messages=result.messages||[];
      let cursor=result.nextCursor;
      while(cursor!==undefined){
        const page=await post({action:'getChat',chatId:id,cursor});
        if(own!==generation)return;
        messages=[...page.messages,...messages];
        cursor=page.nextCursor;
      }
      ++listVersion;active=result.chat.id;persist(active);
      entries=[result.chat,...entries.filter(item=>item.id!==active)];
      if(!preserveBlank)activate(messages,errors.get(active));
      render();note('');closeDrawer();
    }catch(error){
      if(own===generation){
        if(error.status===404 && saved()===id)persist(null);
        note(error.message,()=>select(id,createNew));showError(error.message);
      }
    }
    finally{if(own===generation){blocked(false);create.disabled=false}}
  }
  create.onclick=()=>select(null,true);
  async function start(){
    blocked(true);create.disabled=true;note('Загружаю чаты…');
    try{
      await refresh();
      const id=saved();
      if(id)await select(id);
      else{persist(null);blocked(false);create.disabled=false}
    }catch(error){note(error.message,start);showError(error.message);create.disabled=false;blocked(false)}
  }
  const ready=start();
  return {
    ready, get id(){return active},
    async ensure(){await ready;if(!active)await select(null,true,true);return active},
    track(id,work){inflight.set(id,work);work.finally(()=>{if(inflight.get(id)===work)inflight.delete(id)})},
    failed(id,message){errors.set(id,message);if(id!==active)note((entries.find(e=>e.id===id)?.title||'Чат')+' — '+message)},
    async changed(){try{await refresh()}catch(error){note(error.message,()=>this.changed())}}
  };
}
