import assert from 'node:assert/strict';

export const pickerTrigger='#log button.directory-trigger';
const modal='dialog.counterparty-dialog[open]';
const element=selector=>'document.querySelector('+JSON.stringify(selector)+')';

export async function dismissDirectory({press,waitFor,key},method='button'){
  if(method==='escape'){
    await key('Escape','Escape');
  }else{
    await press(`[...${element(modal)}.querySelectorAll('button')].find(b=>b.getAttribute('aria-label')==='Закрыть справочник' || b.textContent.trim()==='Закрыть')`);
  }
  await waitFor('!'+element(modal));
}

export async function checkDirectoryBackdrop({command,evaluate,waitFor}){
  assert.ok(await evaluate(element(modal)+'.matches(":modal")'));
  const point=await evaluate(`(()=>{
    const rect=document.querySelector('${modal}').getBoundingClientRect();
    const points=[[2,2],[innerWidth-2,2],[2,innerHeight-2],[innerWidth-2,innerHeight-2]];
    const [x,y]=points.find(([x,y])=>x<rect.left || x>rect.right || y<rect.top || y>rect.bottom) || [];
    return {x,y,mobile:matchMedia('(max-width:800px)').matches};
  })()`);
  assert.ok(Number.isFinite(point.x) && Number.isFinite(point.y),'Directory must leave a reachable backdrop');
  const {x,y}=point;
  if(point.mobile){
    await command('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x,y}]});
    await command('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
  }else{
    for(const type of ['mousePressed','mouseReleased']){
      await command('Input.dispatchMouseEvent',{type,x,y,button:'left',clickCount:1});
    }
  }
  await waitFor('!'+element(modal));
}
