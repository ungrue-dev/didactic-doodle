// The same Upstash database can serve several projects without sharing session data.
export function redisCredentials(env) {
  const pairs = [
    [env.SESSION_REDIS_URL, env.SESSION_REDIS_TOKEN],
    [env.UPSTASH_REDIS_REST_URL, env.UPSTASH_REDIS_REST_TOKEN],
    [env.KV_REST_API_URL, env.KV_REST_API_TOKEN]
  ];
  return pairs.find(([url, token]) => url && token) || [];
}

export function namespace(env) {
  return encodeURIComponent(env.REDIS_NAMESPACE || 'vadarod');
}
