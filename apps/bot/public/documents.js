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
  if(!res.ok || !data)throw Error(data?.error || (res.status===413?'Файл слишком большой. Предельный размер PDF — 2 МиБ.':'Банк временно недоступен.'));
  return data;
}
const date=value=>new Date(value.length===10 ? value+'T12:00:00Z' : value).toLocaleDateString('ru-RU',{timeZone:'Europe/Minsk'});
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
  async function load(restoreId) {
    try {
      const {documents}=await request({action:'listDocuments'});
      const focused=document.activeElement;
      const restore=root.isConnected && (focused===title || focused===document.body || focused?.dataset.documentId===restoreId);
      list.replaceChildren();status.textContent=createdId && documents.some(d=>d.id===createdId)?'Документ добавлен.':documents.length?'':'В этой сессии пока нет документов.';
      createdId=undefined;
      for(const doc of documents) {
        const row=element(list,'li');
        const open=button(row,doc.title,async()=>{
          open.disabled=true;
          try {
            await openDocument(doc.id,open,load);
          } catch(error){status.textContent=error.message}
          finally{open.disabled=false}
        });
        open.className='activity-text';open.dataset.documentId=doc.id;
        if(restore && doc.id===restoreId)open.focus();
        element(row,'small',[doc.number,date(doc.date),doc.status==='signed'?'Подписан':'Ожидает подписи'].join(' · '));
      }
    } catch(error){
      status.textContent=error.message;
      button(status,'Обновить список',()=>load());
    }
  }
  await load(createdId);
}
function showDocument({document:doc,ticket},trigger,refresh) {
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
  const state=element(dialog,'div');
  let dirty=false;
  function close(){dialog.close()}
  function actions(){return element(state,'div',undefined,'document-actions')}
  function review() {
    state.replaceChildren();
    const row=actions();
    button(row,decisionLabels.documentReview,confirm);
    button(row,'Закрыть',close);
  }
  function signed() {
    state.replaceChildren();
    const result=element(state,'p','✓ Подписан в демо-среде','document-stamp');
    result.setAttribute('role','status');
    element(state,'p','Подписал '+doc.receipt.signer+' · '+date(doc.receipt.signedAt));
    element(state,'p','Квитанция '+doc.receipt.id,'document-receipt');
    button(actions(),'Закрыть',close);
  }
  function confirm() {
    state.replaceChildren();
    const question=element(state,'p','Подписать эту версию документа? Банк сохранит учебную подпись и выдаст квитанцию.');
    question.tabIndex=-1;question.focus();
    const row=actions();
    const approve=button(row,decisionLabels.document,async()=>{
      approve.disabled=true;cancel.disabled=true;
      try{
        const response=await request({action:'signDocument',ticket,confirmed:true});
        doc=response.document;dirty=true;
        if(dialog.open)signed();
        else await refresh(doc.id);
      } catch(error){
        // A lost response may follow a committed signature. Re-read before any retry.
        dirty=true;
        if(dialog.open){
          state.replaceChildren();element(state,'p',error.message).setAttribute('role','alert');
          button(actions(),'Закрыть и обновить список',close);
        } else await refresh(doc.id);
      }
    });
    const cancel=button(row,'Отмена',close);
  }
  if(doc.status==='signed')signed();else review();
  dialog.addEventListener('close',()=>{dialog.remove();if(dirty)refresh(doc.id);else trigger?.focus()},{once:true});
  dialog.showModal();
}
