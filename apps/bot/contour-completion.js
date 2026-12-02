import {Agent} from 'undici';

// Node fetch uses Undici's five-minute header and body-idle limits by default.
// A quiet connection is valid while a reasoning model prepares its completion.
// DNS/TCP/TLS setup remains bounded; no model-specific policy is shared with the bank.
const dispatcher=new Agent({connectTimeout:10000,headersTimeout:0,bodyTimeout:0});

export function previewCompletion(env, request) {
  if (env.VERCEL_ENV !== 'preview') throw new Error('Protected preview required');
  const origin = new URL(env.CONTOUR_MODEL_ORIGIN);
  if (origin.protocol !== 'https:' || origin.origin !== env.CONTOUR_MODEL_ORIGIN ||
      /(^|\.)openrouter\.ai\.?$/i.test(origin.hostname)) {
    throw new Error('Configure an approved HTTPS gateway origin');
  }
  const model = env.CONTOUR_MODEL_ID?.trim();
  const token = env.CONTOUR_MODEL_TOKEN?.trim();
  if (!model || !token) throw new Error('Missing private model configuration');
  const url = new URL('/v1/chat/completions', origin);
  return ({messages, tools, tool_choice}, signal) => {
    if (!Array.isArray(messages) || !messages.length) throw new Error('Missing model messages');
    return request(url, {
      method: 'POST', headers: {'Content-Type': 'application/json', Authorization: 'Bearer '+token},
      body: JSON.stringify({model, messages, tools, tool_choice}), redirect: 'error', dispatcher, signal,
    });
  };
}
