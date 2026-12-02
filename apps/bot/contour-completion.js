import {Agent} from 'undici';
import {boundedJson} from './guards.js';
import {createContourPrivacy, IncompleteContourReference, InvalidContourArguments, InvalidContourReply} from './contour-privacy.js';
import {encodeContourTools} from './contour-privacy-tools.js';
import {contourModelCredentials} from './contour.js';
import {requestCompletion} from './model-transport.js';

// Node fetch uses Undici's five-minute header and body-idle limits by default.
// A quiet connection is valid while a reasoning model prepares its completion.
// DNS/TCP/TLS setup remains bounded; no model-specific policy is shared with the bank.
const dispatcher=new Agent({connectTimeout:10000,headersTimeout:0,bodyTimeout:0});

function configuredGateway(env, request) {
  const credentials = contourModelCredentials(env);
  if (Object.hasOwn(credentials, 'OPENROUTER_API_KEY')) {
    const {OPENROUTER_API_KEY, OPENROUTER_MODEL} = credentials;
    if (!OPENROUTER_API_KEY) throw new Error('Missing Preview model credentials');
    return (body, signal) => requestCompletion(request, OPENROUTER_API_KEY, body, signal, OPENROUTER_MODEL);
  }
  const origin = new URL(credentials.CONTOUR_MODEL_ORIGIN);
  if (origin.protocol !== 'https:' || origin.origin !== credentials.CONTOUR_MODEL_ORIGIN ||
      /(^|\.)openrouter\.ai\.?$/i.test(origin.hostname)) {
    throw new Error('Configure an approved HTTPS gateway origin');
  }
  const model = credentials.CONTOUR_MODEL_ID?.trim();
  const token = credentials.CONTOUR_MODEL_TOKEN?.trim();
  if (!model || !token) throw new Error('Missing private model configuration');
  const url = new URL('/v1/chat/completions', origin);
  return (body, signal) => request(url, {
    method: 'POST', headers: {'Content-Type': 'application/json', Authorization: 'Bearer '+token},
    body: JSON.stringify({model, ...body}), redirect: 'error', dispatcher, signal,
  });
}

export function previewCompletion(env, request, recordProtocol) {
  if (env.VERCEL_ENV !== 'preview') throw new Error('Protected preview required');
  const send = configuredGateway(env, request);
  return async ({messages, tools, tool_choice}, signal) => {
    if (!Array.isArray(messages) || !messages.length) throw new Error('Missing model messages');
    signal?.throwIfAborted();
    const privacy = createContourPrivacy();
    // Register the bound tool values first so the same values in the conversation
    // have the same aliases. This mapping is local to this one model response.
    const safeTools = encodeContourTools(tools,tool_choice,privacy);
    // Validate restored values against the original bank-bound fields and enums,
    // including when multiple valid IDs are present elsewhere in this round.
    const roundSchemas = new Map((tools ?? []).map(tool => [tool.function.name,tool.function.parameters]));
    const safeMessages = privacy.encodeMessages(messages);
    const forced = safeTools.tool_choice?.function?.name;
    const allowed = new Set(safeTools.tool_choice === 'none' ? [] : forced ? [forced] : (safeTools.tools ?? []).map(tool => tool.function.name));
    async function fetchDecoded(messagesToSend) {
      let response;
      try {
        response = await send({messages:messagesToSend, ...safeTools}, signal);
      } catch (error) {
        if (!signal?.aborted) recordProtocol?.('transport_error');
        throw error;
      }
      if (!response.ok) {
        recordProtocol?.('provider_http');
        return response;
      }
      let restored,completion;
      try {
        completion = await boundedJson(response,64000);
        signal?.throwIfAborted();
        restored = privacy.decodeCompletion(completion,allowed,roundSchemas,forced);
      } catch (error) {
        if (signal?.aborted) throw error;
        if (error instanceof TypeError) {
          recordProtocol?.('transport_error');
          throw error;
        }
        const invalid = error instanceof InvalidContourReply ? error : new InvalidContourReply(completion===undefined?'response_json':'envelope');
        recordProtocol?.(invalid.reason);
        throw invalid;
      }
      const {message} = restored.choices[0];
      recordProtocol?.(message.tool_calls?.length?'ok_tool':message.content?.trim()?'ok_text':'empty_message');
      // Restoring identifiers changes both the bytes and their length.
      const headers = new Headers(response.headers);
      for (const name of ['content-length','content-encoding','content-range','etag','digest','content-digest','repr-digest','content-md5']) headers.delete(name);
      headers.set('Content-Type','application/json; charset=utf-8');
      return Response.json(restored,{status:response.status,statusText:response.statusText,headers});
    }
    try {
      return await fetchDecoded(safeMessages);
    } catch (error) {
      const abbreviated = error instanceof IncompleteContourReference;
      if (!abbreviated && !(forced && error instanceof InvalidContourArguments)) throw error;
      signal?.throwIfAborted();
      // The first reply has never reached a tool. Reuse only the masked input
      // and its reference map; do not echo even a fragment of the invalid reply.
      const correction = forced
        ? 'Вызови назначенный инструмент один раз. Передай JSON строго по его схеме: только разрешённые поля, все обязательные поля, включая вложенные. При пустом properties передай {} без фильтров. Значения enum и ссылки скопируй целиком из схемы и проверенных данных, включая скобки.'
        : 'В предыдущем ответе ссылки были сокращены. Скопируй все нужные ссылки из данных целиком, включая скобки. Сохрани названия и остальные проверенные реквизиты.';
      return fetchDecoded([{role:'system',content:correction}, ...safeMessages]);
    }
  };
}
