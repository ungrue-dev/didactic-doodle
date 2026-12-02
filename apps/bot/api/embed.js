import {readFile} from 'node:fs/promises';
import {securityPolicy, trustedParents} from '../embed-policy.js';
import {isContour} from '../contour.js';

export default async function embed(req, res) {
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('Content-Security-Policy', securityPolicy());
  if (!['GET','HEAD'].includes(req.method)) {res.writeHead(405, {Allow:'GET, HEAD'}).end();return;}
  try {
    const page = await readFile(new URL('../public/index.html', import.meta.url));
    const env=process.env;
    const parents=trustedParents(isContour(env)?{EMBED_PARENT_ORIGINS:env.CONTOUR_EMBED_PARENT_ORIGINS}:env);
    res.setHeader('Content-Security-Policy', securityPolicy(["'self'", ...parents]));
    res.setHeader('Content-Type','text/html; charset=utf-8');
    res.end(req.method === 'HEAD' ? undefined : page);
  } catch {
    res.writeHead(503).end('Не удалось открыть встроенный модуль.');
  }
}
