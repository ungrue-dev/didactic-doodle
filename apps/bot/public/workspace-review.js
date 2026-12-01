import {taxChangeDisplay} from './tax-ui.js';

const settings=new Set(['balanceFloor','taxUpdate']);
const labels={
  balanceFloor:'Проверить изменение порога',taxUpdate:'Проверить налоговые данные',
  document:'Открыть документ',receipt:'Открыть квитанцию',draft:'Проверить черновик',
  incoming:'Открыть форму поступления',cashflow:'Открыть график',
  reviewPromise:'Проверить обещание'
};

function element(parent,tag,text){
  const node=document.createElement(tag);if(text!==undefined)node.textContent=text;parent.append(node);return node;
}
function floorValue(value,currency){
  if(value===null)return 'Выключен';
  const minor=BigInt(value);
  return new Intl.NumberFormat('ru-RU').format(minor/100n)+','+String(minor%100n).padStart(2,'0')+' '+currency;
}

// The archived card identifies a review. All terms below come from its fresh server recheck.
function openSettings(preview,review,trigger,notify,post,onApplied,active){
  const floor=preview.kind==='balanceFloor';
  const title=floor?'Изменение порога остатка':'Изменение налоговых данных';
  const changes=floor?[[preview.accountName,floorValue(preview.previousMinor,preview.currency),floorValue(preview.floorMinor,preview.currency)]]:
    preview.changes.map(change=>taxChangeDisplay(change,preview.currency));
  const dialog=element(document.body,'dialog');dialog.className='workspace-settings';
  dialog.setAttribute('aria-label',title);element(dialog,'h2',title);
  const table=element(dialog,'table'),head=element(table,'thead'),columns=element(head,'tr');
  for(const name of ['Поле','Сейчас','После сохранения'])element(columns,'th',name).scope='col';
  const body=element(table,'tbody');
  for(const [name,before,after] of changes){
    const row=element(body,'tr');element(row,'th',name).scope='row';element(row,'td',before);element(row,'td',after);
  }
  const status=element(dialog,'p');status.setAttribute('role','status');
  const controls=element(dialog,'div');controls.className='workspace-controls';
  const cancel=element(controls,'button','Отмена');cancel.type='button';cancel.dataset.cancelReview='';
  const apply=element(controls,'button',floor?'Сохранить порог':'Сохранить и пересчитать');
  apply.type='button';apply.dataset.applyReview='';
  let pending=false;
  cancel.onclick=()=>dialog.close();
  dialog.addEventListener('cancel',e=>{if(pending)e.preventDefault()});
  dialog.addEventListener('close',()=>{dialog.remove();if(trigger.isConnected)trigger.focus()},{once:true});
  apply.onclick=async()=>{
    if(pending||apply.disabled)return;
    if(!active()){
      status.textContent='Откройте предложение в исходном чате.';
      apply.remove();cancel.textContent='Закрыть';cancel.focus();return;
    }
    pending=true;apply.disabled=cancel.disabled=true;status.textContent='Сохраняем изменения…';
    try{
      const answer=await post({action:'applyWorkspaceReview',chatId:review.chatId,reviewId:review.id,confirmed:true});
      if(answer.status!=='applied')throw Error('Проверьте текущие настройки перед повторной попыткой.');
      status.textContent=floor?'Порог сохранён.':'Налоговые данные сохранены.';
      notify(status.textContent);onApplied(preview.kind);
    }catch(error){status.textContent=error.message||'Проверьте актуальные настройки.';}
    finally{
      pending=false;apply.remove();cancel.disabled=false;cancel.textContent='Закрыть';cancel.focus();
    }
  };
  dialog.showModal();cancel.focus();
}

export function renderWorkspaceReview(row,review,{post,currentChat,open,onApplied}){
  if(!review?.id || !review.chatId || !Object.hasOwn(labels,review.preview?.kind))return;
  const section=element(row,'section');section.className='workspace-review';
  const kind=review.preview.kind;
  const button=element(section,'button',review.preview.label||labels[kind]);
  button.type='button';button.dataset.openReview=kind;
  const status=element(section,'span');status.setAttribute('role','status');
  const active=()=>currentChat()===review.chatId && button.isConnected && !document.querySelector('#log').hidden;
  button.onclick=async()=>{
    if(button.disabled||!active())return;
    button.disabled=true;status.textContent='Проверяем актуальные данные…';
    let available=true;
    try{
      const {preview,actionTicket}=await post({action:'openWorkspaceReview',chatId:review.chatId,reviewId:review.id});
      if(!active())return;
      if(preview?.kind!==kind)throw Error('Действие изменилось. Запросите актуальные данные.');
      status.textContent='';
      if(settings.has(kind)){
        openSettings(preview,review,button,text=>{status.textContent=text},post,onApplied,active);
      }else await open(preview,button,active,actionTicket);
    }catch(error){
      if(!active())return;
      if(error.status===409||error.status===404)available=false;
      status.textContent=error.message||'Не удалось открыть карточку.';
    }finally{button.disabled=!available;}
  };
}
