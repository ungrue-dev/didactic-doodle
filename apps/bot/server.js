import activity from './api/activity.js';
import http from 'node:http';
import {readFile} from 'node:fs/promises';
import handler from './api/chat.js';
export function app(api=handler,readActivity=activity){return http.createServer(async(req,res)=>{
 res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
 if(req.url==='/api/chat')return api(req,res);
 if(req.url.split('?')[0]==='/api/activity')return readActivity(req,res);
 const pages={
   '/fonts/onest-cyrillic.woff2':['fonts/onest-cyrillic.woff2','font/woff2'],
   '/fonts/onest-latin.woff2':['fonts/onest-latin.woff2','font/woff2'],
   '/fonts/OFL.txt':['fonts/OFL.txt','text/plain'],
   '/action-log.js':['action-log.js','text/javascript'],'/action-log.css':['action-log.css','text/css'],
   '/balance-floor.js':['balance-floor.js','text/javascript'],
   '/promises.js':['promises.js','text/javascript'], '/views.js':['views.js','text/javascript'],'/':['index.html','text/html'],'/app.js':['app.js','text/javascript'],'/style.css':['style.css','text/css']};
 const page=Object.hasOwn(pages,req.url)&&pages[req.url];if(!page){res.writeHead(404).end();return}
 res.setHeader('Content-Type',page[1].startsWith('text/')?page[1]+'; charset=utf-8':page[1]);res.end(await readFile(new URL('./public/'+page[0],import.meta.url)))
})}
if(process.argv[1]===new URL(import.meta.url).pathname)app().listen(Number(process.env.PORT||3000),'127.0.0.1');
