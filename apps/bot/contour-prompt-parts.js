// Keep the origin of prompt fragments until the private transport encodes them.
// History loaded from storage cannot acquire this metadata via JSON.
const sources = new WeakMap();

export function systemPrompt(...parts) {
  const fragments = parts.flatMap(part => sources.get(part) ?? [part]);
  const content = fragments.map(part => typeof part === 'string' ? part : JSON.stringify(part.data)).join(' ');
  const message = Object.freeze({role: 'system', content});
  sources.set(message, fragments);
  return message;
}

export function readSystemParts(message) {
  return sources.get(message);
}
