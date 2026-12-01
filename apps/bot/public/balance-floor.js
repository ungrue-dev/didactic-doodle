export function installBalanceFloor(post){
 const panel=document.querySelector('#balance-floor');
 const select=panel.querySelector('select'),amount=panel.querySelector('input');
 const save=panel.querySelector('button'),status=panel.querySelector('[role=status]');
 let accounts=[],busy=false;
 function display(){
   const account=accounts.find(a=>a.id===select.value);
   amount.value=account?.floorMinor==null?'':(account.floorMinor/100).toFixed(2);
   amount.placeholder='Выключен';
 }
 function lock(locked){busy=locked;select.disabled=amount.disabled=save.disabled=locked||!accounts.length}
 async function refresh(){
   if(!panel.open||busy)return;
   lock(true);status.textContent='Загрузка…';
   try{
     const data=await post({action:'getFloors'});accounts=data.accounts;
     select.replaceChildren(...accounts.map(a=>new Option(a.name+' · '+a.currency,a.id)));
     display();status.textContent='';
   }catch(e){accounts=[];status.textContent=e.message}
   finally{lock(false)}
 }
 panel.addEventListener('toggle',refresh);
 panel.addEventListener('floor-changed',refresh);
 select.addEventListener('change',()=>{display();status.textContent=''});
 save.addEventListener('click',async()=>{
   const account=accounts.find(a=>a.id===select.value);
   if(!account||busy)return;
   const value=amount.value.trim().replace(',','.');
   if(value && !/^\d{1,13}(?:\.\d{1,2})?$/.test(value)){
     status.textContent='Введите неотрицательную сумму с точностью до двух знаков.';return;
   }
   const [whole,fraction='']=value.split('.');
   const floorMinor=value?Number(whole)*100+Number(fraction.padEnd(2,'0')):null;
   lock(true);
   try{
     const data=await post({action:'setFloor',accountId:account.id,currency:account.currency,floorMinor});
     accounts=data.accounts;display();status.textContent=floorMinor===null?'Предупреждение выключено.':'Порог сохранён.';
   }catch(e){status.textContent=e.message}
   finally{lock(false)}
 });
}
export function showFloorWarning(parent,warning){
 if(!warning)return;
 const format=new Intl.NumberFormat('ru-RU',{style:'currency',currency:warning.currency});
 const money=n=>format.format(n/100);
 const note=document.createElement('p');note.className='balance-floor-warning';
 note.textContent='После платежа с учётом комиссии останется '+money(warning.projectedMinor)+'. Это ниже вашего порога '+money(warning.floorMinor)+'.';
 parent.append(note);
}
