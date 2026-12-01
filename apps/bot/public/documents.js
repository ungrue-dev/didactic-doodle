import {openDismissibleDialog} from './dialog.js';
import {decisionLabels} from './workspace-review-labels.js';
function element(parent, tag, text, className) {
  const node=document.createElement(tag);
  if(text!==undefined)node.textContent=text;
  if(className)node.className=className;
  parent.append(node);
  return node;
}
function button(parent,label,click) {
  const node=element(parent,'button',label);
  node.type='button'; node.addEventListener('click',click); return node;
}
async function request(payload) {
  let res;
  try{res=await fetch('/api/chat',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)})}
  catch{throw Error('Не удалось связаться с банком. Проверьте подключение и повторите.')}
  const data=await res.json().catch(()=>null);
  if(!res.ok || !data)throw Error(typeof data?.error==='string' && data.error.trim() || (res.status===413?'Файл слишком большой. Предельный размер PDF — 2 МиБ.':'Банк временно недоступен. Откройте список документов заново и проверьте статус перед повтором.'));
  return data;
}
const date=value=>new Date(value.length===10 ? value+'T12:00:00Z' : value).toLocaleDateString('ru-RU',{timeZone:'Europe/Minsk'});
const documentTime=new Intl.DateTimeFormat('ru-RU',{dateStyle:'short',timeStyle:'short',timeZone:'Europe/Minsk'});
const documentStatus={pending:'Ожидает подписи',signed:'Подписан',sent:'Отправлен',cancelled:'Отменён'};
const statusLabel=doc=>doc.cancelReceipt?.withdrawn || doc.withdrawn?'Отозван':documentStatus[doc.status]||'Статус недоступен';
const operations={
  signDocument:{choose:decisionLabels.document},
  sendDocument:{choose:'Отправить',confirm:'Подтвердить отправку',question:'Отправить документ в демобанк?'},
  signAndSendDocument:{choose:'Подписать и отправить',confirm:'Подтвердить подпись и отправку',question:'Подписать документ и отправить его в демобанк?',detail:'Банк сохранит учебную подпись и зарегистрирует отправку.'},
  cancelDocument:{choose:'Отменить',confirm:'Подтвердить отмену',question:'Отменить документ?',detail:'Документ останется в списке со статусом «Отменён».'}
};
function actionTickets({tickets,ticket,document:doc}){
  return tickets??(doc.status==='pending' && ticket?{signDocument:ticket}:{});
}
function actionCopy(action,doc){
  const copy=operations[action];
  if(action==='sendDocument')return {...copy,detail:'Документ будет отправлен с сохранённой подписью.'};
  if(action==='signAndSendDocument' && doc.receipt)return {...copy,confirm:operations.sendDocument.confirm,question:'Отправить подписанный документ в демобанк?',detail:'Существующая подпись сохранится.'};
  if(action==='cancelDocument' && doc.status==='sent')return {...copy,question:'Отозвать отправленный документ из демобанка?',detail:'Банк сохранит квитанцию об отправке и зарегистрирует отзыв.'};
  return copy;
}
const maxPdfSize=2*1024*1024;
async function encodePdf(file){
  if(file.size===0 || file.size>maxPdfSize)throw Error('Выберите непустой PDF размером до 2 МиБ.');
  if(file.name.length>120 || !/\.pdf$/iu.test(file.name))throw Error('Выберите файл .pdf с именем до 120 символов.');
  if(await file.slice(0,5).text()!=='%PDF-')throw Error('Файл не распознан как PDF.');
  const contentBase64=await new Promise((resolve,reject)=>{
    const reader=new FileReader();
    reader.onload=()=>resolve(reader.result.split(',')[1]);
    reader.onerror=()=>reject(Error('Не удалось прочитать файл. Выберите его ещё раз.'));
    reader.readAsDataURL(file);
  });
  return {name:file.name,contentBase64};
}

export function newDocumentForm(panel,openList) {
  const form=element(panel,'form',undefined,'document-create');
  const heading=element(form,'h1','Новый документ');heading.id='document-create-title';
  form.setAttribute('aria-labelledby',heading.id);
  function field(text,tag,name,maxLength){
    const label=element(form,'label',text);
    const control=element(label,tag);
    control.name=name;
    if(maxLength)control.maxLength=maxLength;
    control.oninput=()=>control.setCustomValidity('');
    return control;
  }
  const title=field('Название документа','input','title',160);title.required=true;
  const number=field('Номер документа','input','number',80);number.placeholder='Назначить автоматически';
  const issued=field('Дата документа','input','date');issued.type='date';issued.required=true;
  let dateEdited=false;
  issued.addEventListener('input',()=>{dateEdited=true});
  const body=field('Текст или комментарий','textarea','body',10000);body.rows=4;
  const attachment=field('Файл PDF','input','attachment');attachment.type='file';attachment.accept='.pdf,application/pdf';
  const hint=element(form,'small','Добавьте текст или файл PDF до 2 МиБ.');hint.id='document-content-help';
  body.setAttribute('aria-describedby',hint.id);attachment.setAttribute('aria-describedby',hint.id);
  attachment.onchange=()=>{attachment.setCustomValidity('');body.setCustomValidity('')};
  const notice=element(form,'p');notice.setAttribute('role','status');
  const actions=element(form,'div',undefined,'document-actions');
  const save=element(actions,'button','Добавить документ');save.type='submit';
  button(actions,'Отмена',()=>openList());
  title.focus();
  request({action:'getOverview'}).then(data=>{
    if(form.isConnected && !dateEdited)issued.value=data.monthlyCashflow?.today||'';
  }).catch(()=>{/* The date remains editable if the bank calendar is unavailable. */});
  let previous,requestId,saving=false;
  form.onsubmit=async event=>{
    event.preventDefault();
    if(saving)return;
    const file=attachment.files[0],terms={title:title.value.trim(),date:issued.value,body:body.value.trim()};
    if(number.value.trim())terms.number=number.value.trim();
    if(!terms.title){title.setCustomValidity('Введите название документа.');title.reportValidity();return}
    if(!terms.body && !file){body.setCustomValidity('Добавьте текст или выберите файл PDF.');body.reportValidity();return}
    const signature=JSON.stringify(terms);
    if(previous?.signature!==signature || previous.file!==file){
      previous={signature,file};requestId=crypto.randomUUID();
    }
    saving=true;
    const controls=[...form.elements];controls.forEach(control=>control.disabled=true);
    notice.textContent='Добавляем документ…';
    try{
      if(file)terms.attachment=await encodePdf(file);
      if(!form.isConnected)return;
      const {document:created}=await request({action:'createDocument',requestId,confirmed:true,...terms});
      if(form.isConnected)openList(created.id);
    }catch(error){notice.textContent=error.message}
    finally{saving=false;controls.forEach(control=>control.disabled=false)}
  };
}
// Opening a record always starts at the read-only review. Signing remains the
// separate explicit action inside that dialog, including when opened from chat.
export async function openDocument(id,trigger,refresh=()=>trigger?.focus()){
  const response=await request({action:'readDocument',id});
  if(trigger && (!trigger.isConnected || !trigger.getClientRects().length))return;
  showDocument(response,trigger,refresh);
}
export async function renderDocuments(panel,openNew,createdId) {
  const root=element(panel,'section',undefined,'document-list');
  const title=element(root,'h1','Документы');
  title.tabIndex=-1;title.focus();
  const add=button(root,'Добавить документ',openNew);
  add.className='document-add';
  const status=element(root,'p','Загружаем документы…');status.setAttribute('role','status');
  const list=element(root,'ul');
  const rows=new Map();
  let version=0;
  function makeRow(id){
    const row=document.createElement('li');
    const open=button(row,'',async()=>{
      open.disabled=true;
      try{await openDocument(id,open,load)}
      catch(error){status.textContent=error.message}
      finally{open.disabled=false}
    });
    open.className='activity-text';open.dataset.documentId=id;
    return {row,open,meta:element(row,'small')};
  }
  async function load(restoreId) {
    const loading=++version;
    try {
      const {documents}=await request({action:'listDocuments'});
      if(loading!==version || !root.isConnected)return;
      const focused=document.activeElement;
      const restore=root.isConnected && (focused===title || focused===document.body || focused?.dataset.documentId===restoreId);
      status.textContent=createdId && documents.some(d=>d.id===createdId)?'Документ добавлен.':documents.length?'':'В этой сессии пока нет документов.';
      createdId=undefined;
      const currentIds=new Set(documents.map(doc=>doc.id));
      for(const [id,entry] of rows){
        if(!currentIds.has(id)){entry.row.remove();rows.delete(id)}
      }
      let next=list.firstElementChild;
      for(const doc of documents) {
        const entry=rows.get(doc.id)??makeRow(doc.id);
        const {row,open,meta}=entry;
        rows.set(doc.id,entry);
        if(row!==next)list.insertBefore(row,next);
        next=row.nextElementSibling;
        open.textContent=doc.title;
        meta.textContent=[doc.number,date(doc.date),statusLabel(doc)].join(' · ');
        if(restore && doc.id===restoreId)open.focus();
      }
    } catch(error){
      if(loading!==version || !root.isConnected)return;
      status.textContent=error.message;
      button(status,'Обновить список',()=>load());
    }
  }
  await load(createdId);
}
function showDocument(response,trigger,refresh) {
  let doc=response.document,tickets=actionTickets(response);
  const dialog=element(document.body,'dialog',undefined,'business-document');
  dialog.setAttribute('aria-labelledby','business-document-title');
  const heading=element(dialog,'h2',doc.title);heading.id='business-document-title';
  element(dialog,'p',doc.number+' · '+date(doc.date));
  for(const para of (doc.body||'').split('\n\n').filter(Boolean))element(dialog,'p',para);
  if(doc.attachment){
    element(dialog,'p',doc.attachment.name,'document-file-name');
    const download=button(dialog,'Скачать PDF',async()=>{
      download.disabled=true;notice.textContent='Загружаем PDF…';
      try{
        const {file}=await request({action:'readDocumentFile',id:doc.id});
        if(!dialog.open)return;
        if(file.contentType!=='application/pdf' || typeof file.contentBase64!=='string')throw Error('Не удалось прочитать PDF.');
        const binary=atob(file.contentBase64);
        const bytes=new Uint8Array(binary.length);
        for(let i=0;i<binary.length;i++)bytes[i]=binary.charCodeAt(i);
        const url=URL.createObjectURL(new Blob([bytes],{type:'application/pdf'}));
        const link=element(dialog,'a');link.href=url;link.download=file.name;link.hidden=true;
        link.click();link.remove();setTimeout(()=>URL.revokeObjectURL(url),60000);
        notice.textContent='';
      }catch(error){notice.textContent=error.message}
      finally{download.disabled=false}
    });
    const notice=element(dialog,'p');notice.setAttribute('role','status');
  }
  const state=element(dialog,'section',undefined,'document-lifecycle');
  let dirty=false,busy=false;
  function refreshList(){
    if(!dirty){trigger?.focus();return}
    dirty=false;
    refresh(doc.id);
  }
  function facts(){
    const {receipt,sendReceipt,cancelReceipt}=doc;
    for(const [fact,label,actor,at] of [
      [receipt,'Подписал',receipt?.signer,receipt?.signedAt],
      [sendReceipt,'Отправил',sendReceipt?.sender,sendReceipt?.sentAt],
      [cancelReceipt,cancelReceipt?.withdrawn?'Отозвал':'Отменил',cancelReceipt?.cancelledBy,cancelReceipt?.cancelledAt]
    ]){
      if(!fact)continue;
      const group=element(state,'div',undefined,'document-receipt');
      element(group,'strong',label+' · '+actor);
      element(group,'time',documentTime.format(new Date(at))+' (Минск)').dateTime=at;
      if(fact===sendReceipt)element(group,'span','Получатель · '+fact.recipient);
      element(group,'small','Квитанция '+fact.id);
    }
  }
  function render(selected,focus=false,warning=''){
    state.replaceChildren();
    const status=element(state,'p',statusLabel(doc),doc.status==='pending'?'document-status':'document-stamp');
    status.setAttribute('role','status');status.id='document-current-status';
    facts();
    if(warning)element(state,'p',warning).setAttribute('role','alert');
    let question;
    if(selected){
      const copy=actionCopy(selected,doc);
      question=element(state,'h3',copy.question);question.tabIndex=-1;
      element(state,'p',copy.detail);
      const approve=button(state,copy.confirm,()=>apply(selected));
      approve.dataset.documentConfirm=selected;
    }
    const available=Object.keys(operations).filter(key=>key!==selected && (tickets[key] || key==='sendDocument' && doc.status==='pending'));
    if(available.length){
      const choices=element(state,'div',undefined,'document-action-options');
      for(const key of available){
        const choice=button(choices,operations[key].choose,()=>key==='signDocument'?apply(key):render(key,true));
        choice.dataset.documentAction=key;
        if(!tickets[key]){
          choice.disabled=true;
          choice.title='Сначала подпишите документ';
          choice.setAttribute('aria-describedby',status.id);
        }
      }
    }
    const nav=element(state,'div',undefined,'document-navigation');
    if(selected)button(nav,'Назад',()=>{
      render();
      state.querySelector('[data-document-action="'+selected+'"]')?.focus();
    });
    const close=button(nav,'Закрыть',()=>dialog.close());
    if(focus)(question||close).focus();
  }
  async function apply(action){
    if(busy || !dialog.open || !tickets[action])return;
    busy=true;
    state.querySelectorAll('button').forEach(button=>button.disabled=true);
    let result;
    try{
      result=await request({action,ticket:tickets[action],confirmed:true});
    }catch(error){
      dirty=true;busy=false;
      if(!dialog.open){refreshList();return}
      state.replaceChildren();
      element(state,'p',error.message).setAttribute('role','alert');
      button(state,'Закрыть и обновить список',()=>dialog.close()).focus();
      return;
    }
    doc=result.document;dirty=true;tickets={};
    let warning='';
    if(dialog.open && doc.status!=='cancelled'){
      try{
        const latest=await request({action:'readDocument',id:doc.id});
        doc=latest.document;tickets=actionTickets(latest);
      }catch{warning='Обновите документ, чтобы увидеть доступные действия.'}
    }
    busy=false;
    if(dialog.open)render(null,true,warning);
    else refreshList();
  }
  render();
  dialog.addEventListener('close',()=>{dialog.remove();if(!busy)refreshList()},{once:true});
  openDismissibleDialog(dialog);
}
