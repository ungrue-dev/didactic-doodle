import {exactHttpsOrigins} from './embed-policy.js';

export function isContour(env) {
  return env.VERCEL_GIT_COMMIT_REF === 'preview/protected-contour' || env.CONTOUR_ENABLED === 'true';
}

function origin(value) {
  if (!value || exactHttpsOrigins(value).length !== 1 || new URL(value).origin !== value) {
    throw new Error('An exact HTTPS origin is required for contour Preview');
  }
  return value;
}

function secret(value) {
  if (!value || !/^[\x21-\x7e]{32,256}$/u.test(value)) throw new Error('Missing contour secret');
  return value;
}

export function contourEnv(env) {
  if (!isContour(env)) return env;
  if (env.VERCEL_ENV !== 'preview') throw new Error('Contour requires Preview');

  const deploymentOrigins = [env.VERCEL_URL, env.VERCEL_BRANCH_URL].filter(Boolean)
    .map(host => origin('https://' + host));
  const app = origin(env.CONTOUR_APP_ORIGIN || deploymentOrigins[0]);
  const bank = origin(env.CONTOUR_BANK_URL);
  const redis = origin(env.CONTOUR_REDIS_URL);
  const token = env.CONTOUR_REDIS_TOKEN?.trim();
  const signing = secret(env.CONTOUR_SESSION_SECRET);
  const service = secret(env.CONTOUR_BANK_SERVICE_KEY);
  const approval = secret(env.CONTOUR_BANK_APPROVAL_KEY);
  const sharedRedis = [env.SESSION_REDIS_URL, env.UPSTASH_REDIS_REST_URL, env.KV_REST_API_URL]
    .filter(Boolean).map(value => new URL(value).origin);
  const sharedTokens = [env.SESSION_REDIS_TOKEN, env.UPSTASH_REDIS_REST_TOKEN, env.KV_REST_API_TOKEN];
  const sharedSecrets = [env.SESSION_SECRET, env.BANK_SERVICE_KEY, env.BANK_APPROVAL_KEY];
  if (!token || sharedTokens.includes(token) || sharedRedis.includes(redis) ||
      [signing, service, approval].some(key => sharedSecrets.includes(key)) ||
      new Set([signing, service, approval]).size !== 3 ||
      bank === 'https://vadarod-demo-bank.vercel.app' || (env.BANK_URL && new URL(env.BANK_URL).origin === bank)) {
    throw new Error('Dedicated contour Preview resources are required');
  }

  return {
    VERCEL: '1', VERCEL_ENV: 'preview', CONTOUR_ENABLED: 'true', JEV_ENABLED: 'false',
    APP_ORIGIN: app, APP_ORIGIN_ALIASES: deploymentOrigins.join(' '),
    EMBED_PARENT_ORIGINS: exactHttpsOrigins(env.CONTOUR_EMBED_PARENT_ORIGINS).join(' '),
    BANK_URL: bank, BANK_SERVICE_KEY: service, BANK_APPROVAL_KEY: approval, SESSION_SECRET: signing,
    SESSION_REDIS_URL: redis, SESSION_REDIS_TOKEN: token, REDIS_NAMESPACE: 'vadarod-contour-preview',
    CONTOUR_MODEL_ORIGIN: env.CONTOUR_MODEL_ORIGIN,
    CONTOUR_MODEL_TOKEN: env.CONTOUR_MODEL_TOKEN,
    CONTOUR_MODEL_ID: env.CONTOUR_MODEL_ID,
  };
}
