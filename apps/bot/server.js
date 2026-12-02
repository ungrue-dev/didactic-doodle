import voice from './api/voice.js';
import embed from './api/embed.js';
import {securityPolicy} from './embed-policy.js';
import activity from './api/activity.js';
import http from 'node:http';
import {readFile} from 'node:fs/promises';
import handler from './api/chat.js';
export function app(api=handler,readActivity=activity,speech=voice){return http.createServer(async(req,res)=>{
 const path = req.url.split('?')[0];
 if(['/embed','/embed/'].includes(path))return embed(req,res);
 res.setHeader('Content-Security-Policy',securityPolicy());
 if(path==='/api/voice')return speech(req,res);
 if(req.url==='/api/chat')return api(req,res);
 if(req.url.split('?')[0]==='/api/activity')return readActivity(req,res);
 const pages={
   '/voice.js':['voice.js','text/javascript'], '/voice.css':['voice.css','text/css'],
   '/navigation.css':['navigation.css','text/css'], '/navigation.js':['navigation.js','text/javascript'],
   '/workspace-review-labels.js':['workspace-review-labels.js','text/javascript'],
   '/workspace-review.js':['workspace-review.js','text/javascript'],
   '/markdown.js':['markdown.js','text/javascript'],'/markdown.css':['markdown.css','text/css'],
   '/vendor/marked/marked.esm.js':['vendor/marked/marked.esm.js','text/javascript'],
   '/vendor/marked/LICENSE':['vendor/marked/LICENSE','text/plain'],
   '/cashflow-chart.js':['cashflow-chart.js','text/javascript'],
   '/dashboard.js':['dashboard.js','text/javascript'],
   '/mark.svg':['mark.svg','image/svg+xml'], '/manifest.webmanifest':['manifest.webmanifest','application/manifest+json'],
   '/fonts/onest-cyrillic.woff2':['fonts/onest-cyrillic.woff2','font/woff2'],
   '/fonts/onest-latin.woff2':['fonts/onest-latin.woff2','font/woff2'],
   '/fonts/OFL.txt':['fonts/OFL.txt','text/plain'],
   '/action-log.js':['action-log.js','text/javascript'],'/action-log.css':['action-log.css','text/css'],
   '/dialog.js':['dialog.js','text/javascript'], '/documents.js':['documents.js','text/javascript'],
   '/counterparty-identity.js':['counterparty-identity.js','text/javascript'],
   '/directory-dialog.js':['directory-dialog.js','text/javascript'],
   '/payer-directory.js':['payer-directory.js','text/javascript'],
   '/transaction-search.js':['transaction-search.js','text/javascript'],
   '/balance-floor.js':['balance-floor.js','text/javascript'],
   '/promises.js':['promises.js','text/javascript'], '/views.js':['views.js','text/javascript'],'/':['index.html','text/html'],'/app.js':['app.js','text/javascript'],'/style.css':['style.css','text/css']};
 const page=Object.hasOwn(pages,req.url)&&pages[req.url];if(!page){res.writeHead(404).end();return}
 res.setHeader('Content-Type',page[1].startsWith('text/')?page[1]+'; charset=utf-8':page[1]);res.end(await readFile(new URL('./public/'+page[0],import.meta.url)))
})}
if(process.argv[1]===new URL(import.meta.url).pathname)app().listen(Number(process.env.PORT||3000),'127.0.0.1');
