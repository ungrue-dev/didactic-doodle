export function trustedParents(env = process.env) {
  const values = (env.EMBED_PARENT_ORIGINS || '').split(/[\s,]+/).filter(Boolean);
  return [...new Set(values.map(value => {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.origin !== value || value.includes('*')) {
      throw new Error('EMBED_PARENT_ORIGINS requires exact HTTPS origins.');
    }
    return url.origin;
  }))];
}

export function securityPolicy(parents = []) {
  return "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self'; manifest-src 'self'; connect-src 'self'; frame-ancestors "
    + (parents.length ? parents.join(' ') : "'none'") + "; base-uri 'none'; form-action 'self'";
}
