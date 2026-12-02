import {directoryDialog} from './directory-dialog.js';
import {identityLabel,invalidUnp,payerLabel,samePayer,unpError} from './counterparty-identity.js';
const fold=value=>value.trim().toLocaleLowerCase('ru').replace(/ё/gu,'е');
function append(parent,tag,text){
  const node=document.createElement(tag);
  if(text!==undefined)node.textContent=text;
  parent.append(node);
  return node;
}

// The editor only saves a directory entry. The caller chooses how to use that entry.
export function openCounterpartyEditor(container,{value='',saveLabel,save,onSaved,onCancel,current=()=>true,focus=true}){
  const editor=append(container,'div');editor.className='payer-editor';
  const label=append(editor,'label',identityLabel);
  const input=append(label,'input');input.maxLength=80;input.required=true;input.autocomplete='off';input.value=value;
  const notice=append(editor,'p');notice.setAttribute('role','status');
  const submit=append(editor,'button',saveLabel);submit.type='button';
  const cancel=append(editor,'button','Отменить');cancel.type='button';
  let previous,requestId,saving=false;
  input.oninput=()=>input.setCustomValidity('');
  input.onkeydown=event=>{if(event.key==='Enter' && !event.isComposing){event.preventDefault();submit.click()}};
  submit.onclick=async()=>{
    if(saving || !current())return;
    const name=input.value.trim();
    if(!name || invalidUnp(name)){input.setCustomValidity(unpError);input.reportValidity();return}
    if(previous!==name){previous=name;requestId=crypto.randomUUID()}
    saving=true;input.disabled=submit.disabled=cancel.disabled=true;notice.textContent='Сохраняю…';
    try{
      const data=await save(name,requestId);
      if(editor.isConnected && current())await onSaved(data,notice);
    }catch(error){
      if(editor.isConnected)notice.textContent=error.message||'Не удалось сохранить контрагента.';
    }finally{
      saving=false;input.disabled=submit.disabled=cancel.disabled=false;
    }
  };
  cancel.onclick=()=>{if(!saving && current()){editor.remove();onCancel()}};
  if(focus)input.focus();
  return editor;
}

function directoryChoices(container,directory,button,selectName,writeName,create){
  const payers=directory.source==='bank' && Array.isArray(directory.payers)
    ? directory.payers.filter(payer=>typeof payer?.name==='string' && payer.name.trim()):[];
  const label=append(container,'label',identityLabel);
  const search=append(label,'input');search.type='search';search.placeholder=identityLabel;search.autocomplete='off';search.maxLength=80;
  const status=append(container,'p');status.setAttribute('role','status');
  const newPayer=button(container,'Новый контрагент',()=>create(search.value.trim()));
  button(container,'Ввести вручную',writeName);
  const list=append(container,'ul');
  function filter(){
    const query=fold(search.value);
    const matches=payers.filter(payer=>fold(payerLabel(payer)).includes(query));
    list.replaceChildren();
    for(const payer of matches)button(append(list,'li'),payerLabel(payer),()=>selectName(payer.name));
    newPayer.textContent=query?'Создать контрагента':'Новый контрагент';
    newPayer.hidden=Boolean(query && payers.some(payer=>samePayer(search.value,payer)));
    status.textContent=directory.source!=='bank'?'Не удалось загрузить список плательщиков.':
      matches.length?'':query?'Совпадений нет.':'В списке пока нет плательщиков.';
  }
  search.oninput=filter;
  search.onkeydown=event=>{
    if(event.key==='ArrowDown' && list.firstElementChild){event.preventDefault();list.querySelector('button').focus()}
  };
  filter();
  return search;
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
  function show(row,directory,chatId,form,autoOpen=true){
    clear();
    const standalone=form?.mode==='standalone';
    const formOpen=standalone || (form?.mode==='promise' && directory?.questionId && form.questionId===directory.questionId);
    const {section,body,dialog,trigger,open}=directoryDialog(row,'payer-directory',standalone?'Новый контрагент':'Выбор плательщика');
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
    if(!directory && !standalone){
      trigger.onclick=()=>{if(current())send('Покажи список',chatId)};
      return;
    }
    const selectName=name=>{dialog.close();return send('Плательщик: '+name,chatId,directory.questionId)};
    const choices=append(body,'div');
    let search,addButton,identityPanel;
    function showForm(focus=true){
      if(!form?.identityChoices){create(form?.name||'',focus);return}
      choices.hidden=true;
      if(!identityPanel){
        identityPanel=append(body,'fieldset');
        identityPanel.className='identity-choices';
        append(identityPanel,'legend','Какой реквизит сохранить?');
        const {name,unp}=form.identityChoices;
        for(const value of [name,'УНП '+unp])button(identityPanel,value,()=>{
          identityPanel.hidden=true;
          create(value,true,true);
        });
      }
      identityPanel.hidden=false;
      if(focus)identityPanel.querySelector('button').focus();
    }
    function create(value,focus=true,fromChoice=false){
      choices.hidden=true;
      openCounterpartyEditor(body,{value,focus,current,
        saveLabel:standalone?'Сохранить контрагента':'Сохранить и выбрать',
        save:(name,requestId)=>post({action:'createCounterparty',name,requestId,confirmed:true}),
        onSaved(data,notice){
          const canonical=data.counterparty?.name;
          if(typeof canonical!=='string' || !canonical.trim())throw Error('Не удалось получить имя сохранённого контрагента.');
          if(!standalone && dialog.open){selectName(canonical);return}
          if(!standalone){
            if(!directory.payers.some(p=>samePayer(canonical,p)))directory.payers.push(data.counterparty);
            show(row,directory,chatId,undefined,false);return;
          }
          dialog.close();section.replaceChildren(notice);active=undefined;
          notice.textContent='Контрагент '+canonical+' сохранён в справочнике.';
          notice.tabIndex=-1;notice.focus({preventScroll:true});
        },
        onCancel(){
          if(fromChoice){showForm();return}
          choices.hidden=false;(search??addButton).focus();
        }
      });
    }
    if(standalone)addButton=button(choices,'Добавить контрагента',()=>showForm());
    else search=directoryChoices(choices,directory,button,selectName,()=>{dialog.close();writeName()},create);
    if(formOpen)showForm(false);
    if(autoOpen)open();
  }
  return {show,clear,submitted};
}
