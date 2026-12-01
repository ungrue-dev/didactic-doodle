const fold=value=>value.trim().toLocaleLowerCase('ru').replace(/ё/gu,'е');
function append(parent,tag,text){
  const node=document.createElement(tag);
  if(text!==undefined)node.textContent=text;
  parent.append(node);
  return node;
}

// A directory is an input aid for the current conversation. Picking a name
// sends the same user message as typing it into the composer.
export function payerPicker({currentChat,busy,send,writeName,post}){
  let active;
  const channel=typeof BroadcastChannel==='function'?new BroadcastChannel('vadarod.payer-directory'):null;
  function clear(){
    active?.section.remove();active=undefined;
  }
  function invalidate(chatId){
    if(active?.chatId===chatId)clear();
  }
  if(channel)channel.onmessage=event=>invalidate(event.data);
  function submitted(chatId){
    if(!chatId)return;
    invalidate(chatId);channel?.postMessage(chatId);
  }
  function show(row,directory,chatId){
    clear();
    const section=append(row,'section');
    section.className='payer-directory';section.setAttribute('aria-label','Выбор плательщика');
    active={chatId,section};
    const current=()=>active?.section===section && section.isConnected && currentChat()===chatId && !busy();
    function button(container,label,click){
      const control=append(container,'button',label);
      control.type='button';
      control.onclick=()=>{
        if(current())click();
      };
      return control;
    }
    // Archived questions have a fresh, session-checked availability flag. The
    // names themselves are fetched only if the user requests the list again.
    if(!directory){
      button(section,'Показать список плательщиков',()=>send('Покажи список',chatId));
      return;
    }
    const names=directory.source==='bank' && Array.isArray(directory.payers)
      ? directory.payers.map(payer=>payer?.name).filter(name=>typeof name==='string' && name.trim()):[];
    if(names.length){
      const label=append(section,'label','Поиск плательщика');
      const search=append(label,'input');search.type='search';search.placeholder='Имя или название';search.autocomplete='off';
      const list=append(section,'ul');
      const status=append(section,'p');status.setAttribute('role','status');
      let expanded=directory.requested===true;
      const more=button(section,'Показать все ('+names.length+')',()=>{expanded=true;filter();search.focus()});
      function filter(){
        const query=fold(search.value);
        const matches=names.filter(name=>fold(name).includes(query));
        const visible=query||expanded?matches:matches.slice(0,3);
        list.replaceChildren();
        for(const name of visible)button(append(list,'li'),name,()=>send('Плательщик: '+name,chatId,directory.questionId));
        more.hidden=visible.length===matches.length;
        status.textContent=matches.length?'':'Совпадений нет.';
      }
      search.oninput=filter;
      search.onkeydown=event=>{
        if(event.key==='ArrowDown' && list.firstElementChild){event.preventDefault();list.querySelector('button').focus()}
      };
      filter();
    }else{
      append(section,'p',directory.source==='bank'?'В списке пока нет плательщиков.':'Не удалось загрузить список плательщиков.');
    }
    button(section,'Ввести другое имя',writeName);
    const newPayer=button(section,'Новый контрагент',()=>{
      editor.hidden=false;newPayer.hidden=true;nameInput.focus();
    });
    const editor=append(section,'div');editor.className='payer-editor';editor.hidden=true;
    const label=append(editor,'label','Имя или название контрагента');
    const nameInput=append(label,'input');nameInput.maxLength=80;nameInput.required=true;nameInput.autocomplete='off';
    nameInput.oninput=()=>nameInput.setCustomValidity('');
    const notice=append(editor,'p');notice.setAttribute('role','status');
    let submittedName,requestId,saving=false;
    button(editor,'Сохранить и выбрать',async()=>{
      if(saving)return;
      const name=nameInput.value.trim();
      if(!name){nameInput.setCustomValidity('Введите имя или название.');nameInput.reportValidity();return}
      if(submittedName!==name){submittedName=name;requestId=crypto.randomUUID()}
      const controls=section.querySelectorAll('input,button');
      saving=true;controls.forEach(control=>control.disabled=true);notice.textContent='Сохраняю…';
      try{
        const data=await post({action:'createCounterparty',name,requestId,confirmed:true});
        const canonical=data.counterparty?.name;
        if(typeof canonical!=='string' || !canonical.trim())throw Error('Не удалось получить имя сохранённого контрагента.');
        if(current())send('Плательщик: '+canonical,chatId,directory.questionId);
      }catch(error){
        if(section.isConnected)notice.textContent=error.message||'Не удалось сохранить контрагента.';
      }finally{
        saving=false;controls.forEach(control=>control.disabled=false);
      }
    });
    button(editor,'Отмена',()=>{editor.hidden=true;newPayer.hidden=false;notice.textContent='';newPayer.focus()});
  }
  return {show,clear,submitted};
}
