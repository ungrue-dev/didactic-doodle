import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';

export const createDocumentPrompt='Добавь документ для подписания.';

function samplePdf(){
  const objects=['<< /Type /Catalog /Pages 2 0 R >>','<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R >>','<< /Length 0 >>\nstream\n\nendstream'];
  let text='%PDF-1.4\n';
  const offsets=objects.map((object,i)=>{
    const offset=text.length;
    text+=(i+1)+' 0 obj\n'+object+'\nendobj\n';
    return offset.toString().padStart(10,'0')+' 00000 n \n';
  });
  const start=text.length;
  text+='xref\n0 5\n0000000000 65535 f \n'+offsets.join('')+'trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n'+start+'\n%%EOF\n';
  return Buffer.from(text,'ascii');
}

export async function checkDocumentCreate({evaluate,waitFor,command,view,press,api,reload,key}){
  const form='.document-create',list='.document-list',dialog='.business-document[open]';
  const el=selector=>'document.querySelector('+JSON.stringify(selector)+')';
  const button=(scope,label)=>'Array.from(document.querySelectorAll('+JSON.stringify(scope+' button')+')).find(b=>b.textContent.trim()==='+JSON.stringify(label)+')';
  const listDocs=async()=>(await api({action:'listDocuments'})).documents;
  const readDoc=async id=>(await api({action:'readDocument',id})).document;
  const title='Акт передачи эскиза',plainTitle='Письмо о доставке';
  const pdf=samplePdf(),digest=createHash('sha256').update(pdf).digest('hex');
  const dir=await mkdtemp(join(tmpdir(),'vadarod-document-')),downloads=join(dir,'downloads'),filename='archive-proof.pdf';
  async function type(name,text){
    await press(el(form+' [name="'+name+'"]'));
    await command('Input.insertText',{text});
  }
  async function attach(file){
    const {root}=await command('DOM.getDocument',{});
    const {nodeId}=await command('DOM.querySelector',{nodeId:root.nodeId,selector:form+' input[type=file]'});
    await command('DOM.setFileInputFiles',{nodeId,files:[join(dir,file)]});
  }
  async function openForm(){
    await press(button(list,'Добавить документ'));
    await waitFor(el(form)+' && location.hash==="#documents/new"');
  }
  const submit=()=>press(button(form,'Добавить документ'));
  async function closeAndRefresh(title,status){
    await press(button(dialog,'Закрыть'));
    const row=button(list,title);
    await waitFor('!'+el(dialog)+' && ('+row+')?.closest("li").querySelector("small").textContent.endsWith('+JSON.stringify(status)+')');
  }
  try{
    await mkdir(downloads);await writeFile(join(dir,filename),pdf);
    await writeFile(join(dir,'broken.pdf'),'invalid PDF data');
    await command('Browser.setDownloadBehavior',{behavior:'allow',downloadPath:downloads});
    await view('documents');
    const before=await listDocs();
    await view('chat');await press(el('#assistant-new-chat'));
    await press(button('#intro','Создай документ'));
    await waitFor(el(form)+' && location.hash==="#documents/new"');
    assert.deepEqual(await listDocs(),before,'starter opens the document editor without saving');
    await type('title','Отменённый документ');await attach(filename);
    await press(button(form,'Отмена'));await waitFor(el(list)+' && !'+el(form));
    assert.deepEqual(await listDocs(),before,'cancel discarded both metadata and attachment');

    await view('chat');await press(el('#assistant-new-chat'));
    await waitFor('document.body.dataset.page==="chat" && !document.querySelector("footer form button").disabled');
    await press(el('#msg'));await command('Input.insertText',{text:createDocumentPrompt});await press(el('footer form button'));
    await press(button('#log','Открыть форму документа'));
    await waitFor(el(form)+' && location.hash==="#documents/new"');
    assert.deepEqual(await listDocs(),before,'opening the form from chat must not register a document');

    await type('title',title);
    await waitFor(el(form+' [name=date]')+'.value');
    await submit();
    assert.equal(await evaluate(el(form+' [name=body]')+'.validity.customError'),true);
    assert.deepEqual(await listDocs(),before,'title alone does not create an empty document');
    await attach('broken.pdf');
    await submit();
    await waitFor('/PDF/.test('+el(form+' [role=status]')+'?.textContent)');
    assert.deepEqual(await listDocs(),before,'invalid PDF did not land in the bank');
    assert.equal(await evaluate(el(form+' [name=title]')+'.value'),title);

    await attach(filename);
    // Drop one success response after the real bank commit. Keeping the form
    // and retrying through its submit button must recover the very same record.
    await evaluate(`{const real=window.fetch;window.fetch=async (target,options)=>{
      if(target==='/api/chat' && options?.body && JSON.parse(options.body).action==='createDocument'){
        window.fetch=real;const response=await real(target,options);
        if(response.ok){window.documentCreateReplyDropped=true;throw Error('Lost local test response.');}
        return response;
      }
      return real(target,options);
    };true}`);
    await submit();
    await waitFor('window.documentCreateReplyDropped && !'+el(form+' button[type=submit]')+'.disabled && '+el(form+' [role=status]')+'.textContent.trim()');
    const interrupted=await listDocs();
    assert.equal(interrupted.length,before.length+1);
    const committed=interrupted.find(doc=>doc.title===title);
    assert.ok(committed,'the bank saved the record before the response was dropped');
    await submit();
    const row=button(list,title);
    await waitFor(row);
    let docs=await listDocs();
    assert.equal(docs.length,before.length+1);
    const created=docs.find(doc=>doc.title===title);
    assert.equal(created.id,committed.id);assert.equal(created.status,'pending');
    const original=await readDoc(created.id);
    assert.equal(original.attachment.sha256,digest);assert.equal(original.attachment.size,pdf.length);
    assert.equal(original.receipt,undefined);
    await reload();await waitFor(row);await press(row);await waitFor(el(dialog));
    assert.match(await evaluate(el(dialog)+'.innerText'),/archive-proof\.pdf/);
    await press(button(dialog,'Скачать PDF'));
    const destination=join(downloads,filename);
    let retrieved;
    for(let i=0;i<80;i++){
      try{retrieved=await readFile(destination);break;}catch(error){if(error.code!=='ENOENT')throw error;}
      await delay(50);
    }
    assert.deepEqual(retrieved,pdf,'bytes downloaded by Chromium after a reload match the initial file');
    assert.equal((await readDoc(created.id)).status,'pending');
    assert.equal(await evaluate('('+button(dialog,'Отправить')+').disabled'),true);
    await press(button(dialog,'Подписать'));
    await waitFor(el(dialog+' .document-receipt'));
    const signed=await readDoc(created.id);
    assert.equal(signed.status,'signed');assert.equal(signed.receipt.revision,original.revision);
    assert.equal(signed.attachment.sha256,digest);
    await closeAndRefresh(title,'Подписан');

    await openForm();await type('title',plainTitle);await type('body','Передать эскиз на склад в среду.');
    await submit();await waitFor(button(list,plainTitle));
    docs=await listDocs();assert.equal(docs.length,before.length+2);
    const text=await readDoc(docs.find(doc=>doc.title===plainTitle).id);
    assert.equal(text.body,'Передать эскиз на склад в среду.');
    assert.equal(text.status,'pending');assert.ok(!text.attachment);
    await press(button(list,plainTitle));await waitFor(el(dialog));
    assert.equal(await evaluate('Boolean('+button(dialog,'Скачать PDF')+')'),false);
    // Observe the browser's real requests without changing any bank response.
    await evaluate(`{const fetchDocument=window.fetch;window.documentDecisions=[];
      window.fetch=(url,init)=>{
        if(url==='/api/chat' && init?.body){const {action}=JSON.parse(init.body);
          if(['signDocument','sendDocument','signAndSendDocument','cancelDocument'].includes(action))window.documentDecisions.push(action);
        }
        return fetchDocument(url,init);
      };true}`);
    const decisions=()=>evaluate('window.documentDecisions');
    const choose=action=>el(dialog+' [data-document-action="'+action+'"]');
    const confirm=action=>el(dialog+' [data-document-confirm="'+action+'"]');
    async function prepare(action,document){
      const before=await decisions();
      await press(choose(action));await waitFor(confirm(action));
      assert.deepEqual(await decisions(),before);
      assert.deepEqual(await readDoc(document.id),document,'opening a confirmation is read-only');
    }
    async function finish(action,id,status){
      const before=await decisions();
      await press(confirm(action));
      await waitFor('!'+confirm(action)+' && '+el(dialog+' .document-stamp'));
      assert.deepEqual(await decisions(),[...before,action],'one click makes exactly one matching bank decision');
      const updated=await readDoc(id);assert.equal(updated.status,status);
      return updated;
    }
    async function addText(title){
      await openForm();await type('title',title);await type('body','Согласование условий поставки.');
      await waitFor(el(form+' [name=date]')+'.value');await submit();
      await press(button(list,title));await waitFor(el(dialog));
      return readDoc((await listDocs()).find(d=>d.title===title).id);
    }
    function checkReceipt(receipt,doc,at){
      assert.ok(receipt?.id);assert.equal(receipt.documentId,doc.id);
      assert.equal(receipt.revision,doc.revision);assert.ok(Number.isFinite(Date.parse(receipt[at])));
    }
    const send='sendDocument',signSend='signAndSendDocument',cancel='cancelDocument';
    // Ordinary navigation through the review, including closing it, leaves the record intact.
    assert.equal(await evaluate(choose(send)+'.disabled'),true);
    await evaluate(choose(send)+'.click()');
    assert.deepEqual(await decisions(),[]);
    await prepare(cancel,text);await key('Escape','Escape');await waitFor('!'+el(dialog));
    assert.deepEqual(await readDoc(text.id),text);
    await press(button(list,plainTitle));await press(button(dialog,'Подписать'));
    await waitFor(el(dialog+' .document-stamp')+' && !'+choose(send)+'.disabled');
    assert.deepEqual(await decisions(),['signDocument']);
    const signedText=await readDoc(text.id);
    await prepare(send,signedText);
    const sent=await finish(send,text.id,'sent');
    assert.deepEqual(sent.receipt,signedText.receipt);
    checkReceipt(sent.sendReceipt,text,'sentAt');assert.equal(sent.sendReceipt.recipient,'Учебный банк');
    assert.match(await evaluate(el(dialog)+'.innerText'),new RegExp(sent.sendReceipt.id));
    await closeAndRefresh(text.title,'Отправлен');

    const combined=await addText('Согласование условий закупки');
    await prepare(signSend,combined);await press(button(dialog,'Назад'));await waitFor(choose(signSend));
    await prepare(signSend,combined);
    const signedAndSent=await finish(signSend,combined.id,'sent');
    checkReceipt(signedAndSent.receipt,combined,'signedAt');checkReceipt(signedAndSent.sendReceipt,combined,'sentAt');
    assert.notEqual(signedAndSent.receipt.id,signedAndSent.sendReceipt.id);
    const confirmation=await evaluate(el(dialog)+'.innerText');
    for(const id of [signedAndSent.receipt.id,signedAndSent.sendReceipt.id])assert.ok(confirmation.includes(id));
    await closeAndRefresh(combined.title,'Отправлен');

    const discard=await addText('Отменённая заявка на поставку');
    await prepare(cancel,discard);await press(button(dialog,'Назад'));await waitFor(choose(cancel));
    await prepare(cancel,discard);
    const cancelled=await finish(cancel,discard.id,'cancelled');
    checkReceipt(cancelled.cancelReceipt,discard,'cancelledAt');
    assert.equal(cancelled.cancelReceipt.previousStatus,'pending');assert.equal(cancelled.cancelReceipt.withdrawn,false);
    assert.ok(!cancelled.receipt && !cancelled.sendReceipt);
    await closeAndRefresh(discard.title,'Отменён');

    await press(button(list,combined.title));await prepare(cancel,signedAndSent);
    const recalled=await finish(cancel,combined.id,'cancelled');
    assert.equal(recalled.cancelReceipt.withdrawn,true);assert.equal(recalled.cancelReceipt.previousStatus,'sent');
    checkReceipt(recalled.cancelReceipt,combined,'cancelledAt');
    assert.deepEqual(recalled.receipt,signedAndSent.receipt);assert.deepEqual(recalled.sendReceipt,signedAndSent.sendReceipt);
    await closeAndRefresh(combined.title,'Отозван');

    const stable=await listDocs();await reload();
    for(const [doc,label] of [[signed,'Подписан'],[sent,'Отправлен'],[cancelled,'Отменён'],[recalled,'Отозван']]){
      const row=button(list,doc.title);
      await waitFor(row);assert.ok((await evaluate('('+row+').closest("li").querySelector("small").textContent')).endsWith(label));
      assert.deepEqual(await readDoc(doc.id),doc);
      await press(row);await waitFor(el(dialog));
      for(const field of ['receipt','sendReceipt','cancelReceipt']){
        if(doc[field])assert.ok((await evaluate(el(dialog)+'.innerText')).includes(doc[field].id));
      }
      if(doc.status==='cancelled')assert.equal(await evaluate('Boolean('+el(dialog+' [data-document-action]')+')'),false);
      await key('Escape','Escape');await waitFor('!'+el(dialog));
    }
    assert.deepEqual(await listDocs(),stable);
  }finally{
    await command('Browser.setDownloadBehavior',{behavior:'default'});
    await rm(dir,{recursive:true,force:true});
  }
}
