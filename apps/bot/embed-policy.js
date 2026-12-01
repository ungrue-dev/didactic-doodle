export function exactHttpsOrigins(list) {
  const values = (list || '').split(/[\s,]+/).filter(Boolean);
  return [...new Set(values.map(value => {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.origin !== value || value.includes('*')) {
      throw new Error('Expected an exact HTTPS origin.');
    }
    return url.origin;
  }))];
}

export function trustedParents(env = process.env) {
  return exactHttpsOrigins(env.EMBED_PARENT_ORIGINS);
}

export function securityPolicy(parents = []) {
  return "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self'; media-src 'self' blob:; manifest-src 'self'; connect-src 'self'; frame-ancestors "
    + (parents.length ? parents.join(' ') : "'none'") + "; base-uri 'none'; form-action 'self'";
}
