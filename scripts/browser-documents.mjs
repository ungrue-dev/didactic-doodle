import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'

// Called by the desktop and mobile Chromium suite in the current bank session.
export async function checkDocumentReview({evaluate,waitFor,key,view,api,motion,command}) {
  const selector='dialog.business-document[open]'
  const read=id=>api({action:'readDocument',id})
  const buttonExpression=label=>`[...document.querySelectorAll("${selector} button")].find(b=>b.textContent===${JSON.stringify(label)})`
  async function press(expression) {
    await waitFor(expression)
    await evaluate(expression+'.focus()')
    await key('Enter','Enter')
  }
  await evaluate(`window.documentFetch=window.fetch.bind(window);
    window.documentFault='list-failed';
    window.fetch=async (url,init)=>{
      const action=url==='/api/chat' && JSON.parse(init.body).action;
      if(action==='listDocuments' && documentFault==='list-failed')return Response.json({error:'Список временно недоступен.'},{status:503});
      if(action==='listDocuments' && documentFault==='empty')return Response.json({documents:[]});
      if(action==='signDocument' && documentFault==='response-lost') {
        const response=await documentFetch(url,init);
        if(!response.ok)return response;
        throw new TypeError('Связь прервана');
      }
      if(action==='signDocument' && documentFault==='response-delayed'){
        const response=await documentFetch(url,init);
        await new Promise(resolve=>window.releaseDocumentReply=resolve);
        return response;
      }
      return documentFetch(url,init);
    };true`)
  await view('documents')
  await waitFor('document.querySelector(".document-list [role=status] button")')
  assert.match(await evaluate('document.querySelector(".document-list [role=status]").textContent'),/Список временно недоступен/)
  await evaluate("window.documentFault='empty'")
  await press('document.querySelector(".document-list [role=status] button")')
  await waitFor('document.querySelector(".document-list [role=status]").textContent.includes("нет документов")')
  assert.equal(await evaluate('document.querySelectorAll(".document-list li").length'),0)
  await evaluate('window.documentFault=null')
  const defaults=(await api({action:'listDocuments'})).documents
  assert.deepEqual(defaults.map(doc=>doc.id),['estimate','delivery'])
  const {document:custom}=await api({action:'createDocument',confirmed:true,requestId:randomUUID(),title:'Акт приёмки образцов',date:'2026-03-21',body:'Образцы приняты на склад.'})
  await view('chat')
  await view('documents')
  const rows='document.querySelectorAll(".document-list li button")'
  await waitFor(rows+'.length===3')
  for(const [index,id] of [[0,'estimate'],[1,'delivery']]) {
    const row=rows+'['+index+']'
    const {document:original}=await read(id)
    await press(row)
    await waitFor('document.querySelector("'+selector+'")')
    const visible=await evaluate('document.querySelector("'+selector+'").innerText')
    for(const paragraph of original.body.split('\n\n'))assert(visible.includes(paragraph))
    assert.ok(await evaluate('document.querySelector("'+selector+'").scrollWidth<=document.querySelector("'+selector+'").clientWidth+1'))
    assert.equal(await evaluate('('+buttonExpression('Отправить')+').disabled'),true)
    const inside=await evaluate('document.querySelector("'+selector+' h2").getBoundingClientRect().toJSON()')
    for(const [x,y] of [[inside.x+4,inside.y+4],[2,2]]){
      for(const type of ['mousePressed','mouseReleased'])await command('Input.dispatchMouseEvent',{type,button:'left',clickCount:1,x,y})
      if(x!==2)assert.equal(await evaluate('document.querySelector("'+selector+'").open'),true)
    }
    await waitFor('!document.querySelector("'+selector+'") && document.activeElement===('+row+')')
    assert.equal((await read(id)).document.status,'pending')

    await press(row)
    await waitFor(buttonExpression('Подписать'))
    await evaluate('window.documentFault='+JSON.stringify(index===1?'response-lost':null))
    await press(buttonExpression('Подписать'))
    if(index===1){
      await waitFor('document.querySelector("'+selector+' [role=alert]")')
      assert.equal(await evaluate('Boolean('+buttonExpression('Подписать')+')'),false)
      await press(buttonExpression('Закрыть и обновить список'))
    } else {
      await waitFor('document.querySelector(".document-stamp")')
      assert.equal(await evaluate('getComputedStyle(document.querySelector(".document-stamp")).animationName'),motion==='reduce'?'none':'document-stamp')
      await press(buttonExpression('Закрыть'))
    }
    await waitFor('('+row+').closest("li").textContent.includes("Подписан")')
    assert.equal(await evaluate('document.activeElement===('+row+')'),true,'return focus to the refreshed document row')
    const signed=await read(id)
    assert.equal(signed.document.status,'signed')
    assert.equal(signed.document.receipt.revision,original.revision)
    assert.equal(signed.ticket,undefined)
    await press(row)
    await waitFor('document.querySelector(".document-receipt")')
    assert.match(await evaluate('document.querySelector(".document-receipt").textContent'),new RegExp(signed.document.receipt.id))
    assert.equal(await evaluate('Boolean('+buttonExpression('Подписать')+')'),false)
    await key('Escape','Escape')
    await waitFor('!document.querySelector("'+selector+'") && document.activeElement===('+row+')')
  }
  // Close the dialog while a committed signature is still travelling to the browser.
  const customRow='document.querySelector('+JSON.stringify('.document-list [data-document-id="'+custom.id+'"]')+')'
  await press(customRow)
  await waitFor(buttonExpression('Подписать'))
  await evaluate("window.documentFault='response-delayed'")
  await press(buttonExpression('Подписать'))
  await waitFor('Boolean(window.releaseDocumentReply)')
  await key('Escape','Escape')
  await waitFor('!document.querySelector("'+selector+'")')
  await evaluate('releaseDocumentReply();true')
  await waitFor('('+customRow+').closest("li").textContent.includes("Подписан")')
  assert.equal(await evaluate('document.activeElement===('+customRow+')'),true)
  await evaluate('window.fetch=window.documentFetch')
}
