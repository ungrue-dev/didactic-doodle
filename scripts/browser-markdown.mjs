import assert from 'node:assert/strict';

export const markdownRequest='Покажи пример форматирования для заметки.';
export const markdownSample=[
  '## План на неделю',
  '',
  '> **Согласовано** и _проверено_.',
  '',
  '| Задача | Понедельник | Вторник | Среда | Четверг | Пятница | Суббота |',
  '| :--- | ---: | :---: | --- | --- | --- | --- |',
  '| Бумага \\| картон | **20** | ~~позже~~ | проверка | повторить | согласовать | готово |',
  '',
  '3. Первая задача',
  '   - [x] Согласована',
  '',
  '~~~text',
  'текст = "<img src=x>";',
  '~~~',
  '',
  '---',
  '',
  'Внутри строки `слово`. Символы &lt; и &amp;.',
  '',
  '<img src=x onerror=alert(1)>',
  '',
  '[Опасная ссылка](javascript:alert(1))',
].join('\n');

export async function checkMarkdown({evaluate,waitFor,view,press}){
  await view('chats');
  await press('document.querySelector(".archive-new")');
  await waitFor('document.body.dataset.page==="chat" && !document.querySelector("footer form button").disabled');
  await evaluate('document.querySelector("#msg").value='+JSON.stringify(markdownRequest)+';document.querySelector("footer form").requestSubmit()');
  async function checkAnswer(selector){
    await waitFor('document.querySelector('+JSON.stringify(selector+' table')+')');
    const report=await evaluate(`(()=>{
      const body=document.querySelector(`+JSON.stringify(selector)+`),region=body.querySelector('.markdown-table'),cell=body.querySelector('tbody td');
      return {heading:body.querySelector('h2')?.textContent,quote:body.querySelector('blockquote strong')?.textContent,
        columns:region.querySelectorAll('th[scope=col]').length,bodyRows:region.querySelectorAll('tbody tr').length,
        firstCell:cell.textContent,number:region.querySelector('td[data-align=right] strong')?.textContent,
        strike:region.querySelector('td[data-align=center] del')?.textContent,start:body.querySelector('ol')?.start,
        task:body.querySelector('ol ul input')?.checked && body.querySelector('ol ul input')?.disabled,
        fence:body.querySelector('pre code')?.textContent,code:body.querySelector('p code')?.textContent,
        htmlIsText:body.textContent.includes('<img src=x onerror=alert(1)>'),
        entities:body.textContent.includes('Символы < и &.'),hr:!!body.querySelector('hr'),
        activeMarkup:body.querySelectorAll('img,script,iframe,[onerror],a[href]').length,
        pageOverflow:document.documentElement.scrollWidth>innerWidth+1,
        regionScrollable:region.scrollWidth>region.clientWidth+1,regionFits:region.offsetWidth<=body.clientWidth+1,
        regionFocusable:region.tabIndex===0,width:innerWidth};
    })()`);
    assert.equal(report.heading,'План на неделю');assert.equal(report.quote,'Согласовано');
    assert.equal(report.columns,7);assert.equal(report.bodyRows,1);assert.equal(report.firstCell,'Бумага | картон');
    assert.equal(report.number,'20');assert.equal(report.strike,'позже');assert.equal(report.start,3);assert.equal(report.task,true);
    assert.equal(report.fence,'текст = "<img src=x>";');assert.equal(report.code,'слово');
    assert(report.htmlIsText && report.entities && report.hr);assert.equal(report.activeMarkup,0);
    assert(!report.pageOverflow && report.regionFits && report.regionFocusable);
    if(report.width<=390)assert(report.regionScrollable,'Wide tables scroll inside the message on mobile');
  }
  await checkAnswer('#log .answer .markdown');
  await view('chats');
  await press('[...document.querySelectorAll(".archive-entry")].find(b=>b.querySelector("strong").textContent==='+JSON.stringify(markdownRequest)+')');
  await checkAnswer('#log .archived:not(.mine) .markdown');
  const links=await evaluate(`(async()=>{
    const {markdown}=await import('/markdown.js'),target=document.createElement('div');
    const disallowed=['javascript:alert(1)','JaVaScRiPt&#58;alert(1)','data:text/html,test',
      'file:///path','//example.org/a','https://user:pw@example.org/a'];
    const samples=['[Открыть](https://example.org/a?x=1&amp;y=2)',
      ...disallowed.map(url=>'[Текст]('+url+')'),'![Описание](https://example.org/image.png)',
      '<script>alert(1)</script>','<svg onload=alert(1)>'];
    markdown(target,samples.join('\\n\\n'));
    return {hrefs:[...target.querySelectorAll('a')].map(a=>a.href),
      unsafe:target.querySelectorAll('img,svg,script,[onload]').length};
  })()`);
  assert.deepEqual(links,{hrefs:['https://example.org/a?x=1&y=2'],unsafe:0});
}
