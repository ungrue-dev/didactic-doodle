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
  const res=await fetch('/api/chat',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});
  const data=await res.json();
  if(!res.ok)throw Error(data.error||'Банк временно недоступен.');
  return data;
}
const date=value=>new Date(value.length===10 ? value+'T12:00:00Z' : value).toLocaleDateString('ru-RU',{timeZone:'Europe/Minsk'});
// Opening a record always starts at the read-only review. Signing remains the
// separate explicit action inside that dialog, including when opened from chat.
export async function openDocument(id,trigger,refresh=()=>trigger?.focus()){
  const response=await request({action:'readDocument',id});
  if(trigger && (!trigger.isConnected || !trigger.getClientRects().length))return;
  showDocument(response,trigger,refresh);
}
export async function renderDocuments(panel) {
  const root=element(panel,'section',undefined,'document-list');
  const title=element(root,'h1','Документы');
  title.tabIndex=-1;title.focus();
  const status=element(root,'p','Загружаем документы…');status.setAttribute('role','status');
  const list=element(root,'ul');
  async function load(restoreId) {
    try {
      const {documents}=await request({action:'listDocuments'});
      const focused=document.activeElement;
      const restore=root.isConnected && (focused===document.body || focused?.dataset.documentId===restoreId);
      list.replaceChildren();status.textContent=documents.length?'':'В этой сессии пока нет документов.';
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
  await load();
}
function showDocument({document:doc,ticket},trigger,refresh) {
  const dialog=element(document.body,'dialog',undefined,'business-document');
  dialog.setAttribute('aria-labelledby','business-document-title');
  const heading=element(dialog,'h2',doc.title);heading.id='business-document-title';
  element(dialog,'p',doc.number+' · '+date(doc.date));
  for(const para of doc.body.split('\n\n'))element(dialog,'p',para);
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
