import {lexer} from './vendor/marked/marked.esm.js';

// Decode character references only. The parser never receives a model-supplied tag.
const entityParser=new DOMParser();
function decode(text){
  return text.replace(/&(?:#[0-9]{1,8}|#x[0-9a-f]{1,8}|[a-z][a-z0-9]{0,31});/gi,
    entity=>entityParser.parseFromString(entity,'text/html').body.textContent);
}
function webLink(href){
  const value=decode(href);
  if(!/^https?:\/\//i.test(value) || /[\u0000-\u0020\u007f\\]/u.test(value))return null;
  try{
    const url=new URL(value);
    return url.username || url.password?null:url.href;
  }catch{return null;}
}
function append(parent,tag,text){
  const item=document.createElement(tag);
  if(text!==undefined)item.textContent=text;
  parent.append(item);
  return item;
}

function table(parent,token){
  const region=append(parent,'div');region.className='markdown-table';region.tabIndex=0;
  region.setAttribute('role','region');region.setAttribute('aria-label','Таблица из ответа');
  const grid=append(region,'table');
  function row(group,cells,tag){
    const tr=append(group,'tr');
    for(const cell of cells){
      const td=append(tr,tag);
      if(tag==='th')td.scope='col';
      if(cell.align)td.dataset.align=cell.align;
      render(td,cell.tokens);
    }
  }
  row(append(grid,'thead'),token.header,'th');
  const body=append(grid,'tbody');
  for(const cells of token.rows)row(body,cells,'td');
}

// Build allowed DOM nodes from Markdown tokens. Raw HTML, attributes and remote
// media are never installed in the document.
function render(parent,tokens){
  for(const token of tokens){
    switch(token.type){
      case 'paragraph':render(append(parent,'p'),token.tokens);break;
      case 'heading':render(append(parent,'h'+token.depth),token.tokens);break;
      case 'blockquote':case 'strong':case 'em':case 'del':
        render(append(parent,token.type),token.tokens);break;
      case 'list':{
        const list=append(parent,token.ordered?'ol':'ul');
        if(token.ordered && token.start!==1)list.start=token.start;
        for(const item of token.items)render(append(list,'li'),item.tokens);
        break;
      }
      case 'checkbox':{
        const box=append(parent,'input');box.type='checkbox';box.checked=token.checked;box.disabled=true;
        box.setAttribute('aria-label',token.checked?'Выполнено':'Не выполнено');
        parent.append(' ');break;
      }
      case 'table':table(parent,token);break;
      case 'code':{
        const block=append(parent,'pre');block.tabIndex=0;
        append(block,'code',token.text);break;
      }
      case 'codespan':append(parent,'code',token.text);break;
      case 'link':{
        const href=webLink(token.href);
        if(!href){render(parent,token.tokens);break;}
        const anchor=append(parent,'a');anchor.href=href;anchor.rel='noreferrer noopener';
        if(token.title)anchor.title=decode(token.title);
        render(anchor,token.tokens);break;
      }
      case 'image':render(parent,token.tokens);break;
      case 'text':
        if(token.tokens)render(parent,token.tokens);
        else parent.append(decode(token.text));
        break;
      case 'br':case 'hr':append(parent,token.type);break;
      case 'space':case 'def':break;
      default:parent.append(token.text??token.raw);
    }
  }
}

export function markdown(parent,text){
  const content=document.createElement('div');content.className='markdown';
  try{render(content,lexer(text,{gfm:true,breaks:true}));}
  catch{content.textContent=text;}
  parent.replaceChildren(content);
}
