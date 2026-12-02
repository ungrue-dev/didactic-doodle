import {exactHttpsOrigins} from './embed-policy.js';
import {redisCredentials} from './redis-config.js';

const previewNamespace = 'vadarod-contour-preview';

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

// Any explicit private-model field selects that configuration, including an
// incomplete one. A private gateway outage must never reroute a conversation.
export function contourModelCredentials(env) {
  const {CONTOUR_MODEL_ORIGIN, CONTOUR_MODEL_TOKEN, CONTOUR_MODEL_ID} = env;
  if ([CONTOUR_MODEL_ORIGIN, CONTOUR_MODEL_TOKEN, CONTOUR_MODEL_ID].some(value => value !== undefined)) {
    return {CONTOUR_MODEL_ORIGIN, CONTOUR_MODEL_TOKEN, CONTOUR_MODEL_ID};
  }
  return {
    OPENROUTER_API_KEY: env.OPENROUTER_API_KEY?.trim() || env.OPEN_ROUTER_API_KEY?.trim(),
    OPENROUTER_MODEL: env.OPENROUTER_MODEL?.trim() || undefined,
  };
}

export function contourEnv(env) {
  if (!isContour(env)) return env;
  if (env.VERCEL_ENV !== 'preview') throw new Error('Contour requires Preview');

  const deploymentOrigins = [env.VERCEL_URL, env.VERCEL_BRANCH_URL].filter(Boolean)
    .map(host => origin('https://' + host));
  const app = origin(env.CONTOUR_APP_ORIGIN || deploymentOrigins[0]);
  const bank = origin(env.CONTOUR_BANK_URL);
  const dedicatedRedis = env.CONTOUR_REDIS_URL !== undefined || env.CONTOUR_REDIS_TOKEN !== undefined;
  const [redisUrl, redisToken] = dedicatedRedis ? [env.CONTOUR_REDIS_URL, env.CONTOUR_REDIS_TOKEN] : redisCredentials(env);
  const redis = origin(redisUrl);
  const token = redisToken?.trim();
  const signing = secret(env.CONTOUR_SESSION_SECRET);
  const service = secret(env.CONTOUR_BANK_SERVICE_KEY);
  const approval = secret(env.CONTOUR_BANK_APPROVAL_KEY);
  const sharedSecrets = [env.SESSION_SECRET, env.BANK_SERVICE_KEY, env.BANK_APPROVAL_KEY];
  if (!token || [signing, service, approval].some(key => sharedSecrets.includes(key)) ||
      new Set([signing, service, approval]).size !== 3 ||
      bank === 'https://vadarod-demo-bank.vercel.app' || (env.BANK_URL && new URL(env.BANK_URL).origin === bank)) {
    throw new Error('Dedicated contour Preview resources are required');
  }
  const model = contourModelCredentials(env);
  // Keep the existing Preview session prefix unless the ordinary application
  // already uses that exact prefix on a shared database.
  const namespace = env.REDIS_NAMESPACE === previewNamespace ? previewNamespace+'-isolated' : previewNamespace;

  return {
    VERCEL: '1', VERCEL_ENV: 'preview', CONTOUR_ENABLED: 'true',
    ...(model.OPENROUTER_API_KEY ? {CONTOUR_OPENROUTER: 'true', JEV_ENABLED: 'true'} : {JEV_ENABLED: 'false'}),
    APP_ORIGIN: app, APP_ORIGIN_ALIASES: deploymentOrigins.join(' '),
    EMBED_PARENT_ORIGINS: exactHttpsOrigins(env.CONTOUR_EMBED_PARENT_ORIGINS).join(' '),
    BANK_URL: bank, BANK_SERVICE_KEY: service, BANK_APPROVAL_KEY: approval, SESSION_SECRET: signing,
    SESSION_REDIS_URL: redis, SESSION_REDIS_TOKEN: token, REDIS_NAMESPACE: namespace,
    ...model,
  };
}
