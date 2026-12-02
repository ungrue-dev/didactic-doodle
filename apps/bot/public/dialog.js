// Require both ends of a gesture on the backdrop so selecting text or dragging
// a scrollbar out of a document leaves the open record intact.
const configured = new WeakSet();
export function openDismissibleDialog(dialog){
  if(configured.has(dialog)){dialog.showModal();return}
  configured.add(dialog);
  let pressedOutside=false;
  function onBackdrop(event){
    if(event.target!==dialog)return false;
    const {left,right,top,bottom}=dialog.getBoundingClientRect();
    return event.clientX<left || event.clientX>=right || event.clientY<top || event.clientY>=bottom;
  }
  dialog.addEventListener('pointerdown',event=>{pressedOutside=event.button===0 && onBackdrop(event)});
  dialog.addEventListener('pointercancel',()=>{pressedOutside=false});
  dialog.addEventListener('click',event=>{
    if(pressedOutside && onBackdrop(event))dialog.close();
    pressedOutside=false;
  });
  dialog.showModal();
}
