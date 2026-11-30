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
