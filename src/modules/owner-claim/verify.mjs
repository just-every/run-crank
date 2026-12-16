// Portable Web Crypto verifier. This file has no application or database imports.
import { isLoopbackHost } from '../operator-auth/loopback.mjs';
export class OwnerClaimError extends Error {
  constructor(code = 'invalid_claim', status = 403) { super(code); this.name = 'OwnerClaimError'; this.code = code; this.status = status; }
}
const fail = () => { throw new OwnerClaimError(); };
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const exactKeys = (value, keys) => object(value) && Object.keys(value).sort().join(',') === [...keys].sort().join(',');
function coordinate(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(value)) return false;
  return btoa(atob(value.replaceAll('-', '+').replaceAll('_', '/'))).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '') === value;
}
function origin(value) {
  try { const u = new URL(value); return u.origin === value && !u.username && !u.password && (u.protocol === 'https:' || (u.protocol === 'http:' && isLoopbackHost(u.hostname))); } catch { return false; }
}
export function configureClaim(input) {
  if (!input || !origin(input.issuer) || !origin(input.appOrigin)
    || typeof input.installationId !== 'string' || !input.installationId.trim() || input.installationId.length > 256
    || typeof input.expectedEmail !== 'string' || input.expectedEmail !== input.expectedEmail.trim().toLowerCase()
    || !/^[^\s@<>\x00-\x1f]+@[^\s@<>\x00-\x1f]+\.[^\s@<>\x00-\x1f]+$/.test(input.expectedEmail) || input.expectedEmail.length > 254
    || !object(input.publicKeys) || !Object.keys(input.publicKeys).length) throw new OwnerClaimError('invalid_configuration', 503);
  const publicKeys = Object.create(null);
  for (const [kid, key] of Object.entries(input.publicKeys)) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(kid) || !object(key)
      || Object.keys(key).some(name => !['kty', 'crv', 'x', 'y', 'kid', 'alg', 'use', 'key_ops', 'ext'].includes(name))
      || key.kty !== 'EC' || key.crv !== 'P-256' || !coordinate(key.x) || !coordinate(key.y)
      || (Object.hasOwn(key, 'kid') && key.kid !== kid) || (Object.hasOwn(key, 'alg') && key.alg !== 'ES256')
      || (Object.hasOwn(key, 'use') && key.use !== 'sig') || (Object.hasOwn(key, 'ext') && typeof key.ext !== 'boolean')
      || (Object.hasOwn(key, 'key_ops') && (!Array.isArray(key.key_ops) || key.key_ops.length !== 1 || key.key_ops[0] !== 'verify'))) throw new OwnerClaimError('invalid_configuration', 503);
    publicKeys[kid] = Object.freeze({ ...key, ...(key.key_ops ? { key_ops: Object.freeze([...key.key_ops]) } : {}) });
  }
  return Object.freeze({ issuer: input.issuer, installationId: input.installationId, appOrigin: input.appOrigin, expectedEmail: input.expectedEmail, publicKeys: Object.freeze(publicKeys) });
}
function decode(segment) {
  if (!/^[A-Za-z0-9_-]+$/.test(segment)) fail();
  try {
    const raw = atob(segment.replaceAll('-', '+').replaceAll('_', '/'));
    const bytes = Uint8Array.from(raw, c => c.charCodeAt(0));
    if (btoa(raw).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '') !== segment) fail();
    return bytes;
  } catch { fail(); }
}
function json(segment) {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(decode(segment));
    const value = JSON.parse(text);
    if (!object(value)) fail();
    // Reject duplicate decoded member names, including escaped aliases. Walk whole string tokens so colons or
    // escaped quotes inside values cannot masquerade as members.
    const keys = new Set();
    for (let i = 0; i < text.length; i++) {
      if (text[i] !== '"') continue;
      const start = i++;
      while (i < text.length && text[i] !== '"') {
        if (text[i] === '\\') i++;
        i++;
      }
      const end = i + 1;
      let next = end;
      while (next < text.length && /\s/.test(text[next])) next++;
      if (text[next] !== ':') continue;
      const key = JSON.parse(text.slice(start, end));
      if (keys.has(key)) fail();
      keys.add(key);
    }
    return value;
  } catch { fail(); }
}
export async function verifyOwnerClaim(token, input) {
  const config = configureClaim(input);
  const now = input.now ?? Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(now) || now < 0) throw new OwnerClaimError('invalid_configuration', 503);
  if (typeof token !== 'string' || token.length > 8192) fail();
  const parts = token.split('.');
  if (parts.length !== 3) fail();
  const header = json(parts[0]);
  if (!exactKeys(header, ['alg', 'typ', 'kid']) || header.alg !== 'ES256' || header.typ !== 'rer-owner-claim+jwt'
    || typeof header.kid !== 'string' || !Object.hasOwn(config.publicKeys, header.kid)) fail();
  const signature = decode(parts[2]);
  if (signature.length !== 64) fail();
  try {
    const key = await crypto.subtle.importKey('jwk', config.publicKeys[header.kid], { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    if (!await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, signature, new TextEncoder().encode(`${parts[0]}.${parts[1]}`))) fail();
  } catch { fail(); }
  const claim = json(parts[1]);
  if (!exactKeys(claim, ['v', 'iss', 'aud', 'installationId', 'email', 'jti', 'iat', 'exp'])
    || claim.v !== 1 || claim.iss !== config.issuer || claim.aud !== config.appOrigin || claim.installationId !== config.installationId
    || claim.email !== config.expectedEmail || typeof claim.jti !== 'string'
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(claim.jti)
    || !Number.isSafeInteger(claim.iat) || !Number.isSafeInteger(claim.exp) || claim.iat < 0
    || claim.iat - now > 30 || claim.exp <= now || claim.exp <= claim.iat || claim.exp - claim.iat > 300) fail();
  return Object.freeze(claim);
}

// RER grants: Run Edit Run's signed requests to a seed (the import door's and the owner-claim-status read), under the
// same owner-claim key ring as the claim. One implementation for every seed: import-kit's door and Base's
// owner-claim-status door both verify here.
const grantConfigKeys = ['issuer', 'installationId', 'appOrigin', 'expectedEmail', 'publicKeys', 'now'];
const readKeys = ['v', 'iss', 'aud', 'installationId', 'email', 'jti', 'iat', 'exp', 'action'];

/** The members every RER grant carries, bound to the server-owned claim config: exact issuer, app origin (`aud`),
 * installation and owner email, a UUID `jti`, and a lifetime of at most 300 seconds issued no later than 30 s ahead. */
export function boundGrant(value, config, now) {
  return value.v === 1 && value.iss === config.issuer && value.aud === config.appOrigin
    && value.installationId === config.installationId && value.email === config.expectedEmail
    && typeof value.jti === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value.jti)
    && typeof value.iat === 'number' && typeof value.exp === 'number'
    && Number.isSafeInteger(value.iat) && Number.isSafeInteger(value.exp) && value.iat >= 0
    && value.iat - now <= 30 && value.exp > now && value.exp > value.iat && value.exp - value.iat <= 300;
}

/** The signature and header every RER grant shares: ES256 under the configured key ring, header exactly
 * `{alg: 'ES256', typ: 'rer-import-grant+jwt', kid}`. Returns the unchecked payload with the configuration it binds to.
 * Throws OwnerClaimError 503 `invalid_configuration` (any config member besides the claim's and `now`, or a config
 * configureClaim refuses) or 403 `invalid_grant`. */
export async function signedGrant(token, input) {
  if (!object(input) || Reflect.ownKeys(input).some(key => typeof key !== 'string' || !grantConfigKeys.includes(key))) throw new OwnerClaimError('invalid_configuration', 503);
  let config;
  try { config = configureClaim(input); } catch { throw new OwnerClaimError('invalid_configuration', 503); }
  const now = input.now === undefined ? Math.floor(Date.now() / 1000) : input.now;
  if (!Number.isSafeInteger(now) || now < 0) throw new OwnerClaimError('invalid_configuration', 503);
  try {
    if (typeof token !== 'string' || token.length > 8192) fail();
    const parts = token.split('.');
    if (parts.length !== 3) fail();
    const header = json(parts[0]);
    if (!exactKeys(header, ['alg', 'typ', 'kid']) || header.alg !== 'ES256' || header.typ !== 'rer-import-grant+jwt'
      || typeof header.kid !== 'string' || !Object.hasOwn(config.publicKeys, header.kid)) fail();
    const signature = decode(parts[2]);
    if (signature.length !== 64) fail();
    const key = await crypto.subtle.importKey('jwk', config.publicKeys[header.kid], { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    if (!await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, signature, new TextEncoder().encode(`${parts[0]}.${parts[1]}`))) fail();
    return { payload: json(parts[1]), kid: header.kid, config, now };
  } catch { throw new OwnerClaimError('invalid_grant'); }
}

/** An RER-signed read on a seed route: `Authorization: Bearer <grant>` whose payload is exactly
 * `{v, iss, aud, installationId, email, jti, iat, exp, action}` with `action` the route's own, addressed to the
 * claim's app origin. Nonces are not recorded: use it for reads whose repeat within 300 seconds discloses nothing more.
 * Throws OwnerClaimError: 401 `grant_required`, 403 `invalid_grant` or `grant_binding_mismatch`, 503 `invalid_configuration`. */
export async function verifyRerGrant(request, input, action) {
  if (typeof action !== 'string' || !/^[a-z][a-z0-9-]{0,62}$/.test(action)) throw new OwnerClaimError('invalid_configuration', 503);
  const authorization = request.headers.get('Authorization');
  if (!authorization?.startsWith('Bearer ')) throw new OwnerClaimError('grant_required', 401);
  const { payload, kid, config, now } = await signedGrant(authorization.slice(7), input);
  if (!exactKeys(payload, readKeys) || !boundGrant(payload, config, now) || payload.action !== action) throw new OwnerClaimError('invalid_grant');
  if (new URL(request.url).origin !== config.appOrigin) throw new OwnerClaimError('grant_binding_mismatch');
  return { grant: Object.freeze(payload), kid };
}
