import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

/** Every scope the phase-0/1/2 surface knows about. Unknown scopes are rejected
 *  when a key is created so typos cannot silently grant nothing (or worse,
 *  be misread later). */
export const KNOWN_SCOPES = Object.freeze([
  'basemap:read',
  'asset:read',
  'asset:write',
  'layer:read',
  'layer:write',
  'snapshot:read',
  'aggregate:run',
  'topology:run',
  'geofence:read',
  'geofence:write',
  'track:read',
  'track:write',
  'resource:read',
  'resource:write',
  'scene:read',
  'scene:write',
  'admin:keys',
  'admin:audit',
]);

export function hashKey(plaintext) {
  return createHash('sha256').update(String(plaintext), 'utf8').digest('hex');
}

/** Generate a new plaintext key. Only its sha256 hash is ever stored. */
export function generateKey() {
  return `afk_${randomBytes(24).toString('base64url')}`;
}

export function keyPrefix(plaintext) {
  return String(plaintext).slice(0, 12);
}

export function hashesEqual(a, b) {
  const ba = Buffer.from(String(a), 'hex');
  const bb = Buffer.from(String(b), 'hex');
  return ba.length === bb.length && ba.length > 0 && timingSafeEqual(ba, bb);
}

export function hasScope(grantedScopes, required) {
  if (!required) return true;
  const granted = grantedScopes ?? [];
  return granted.includes('*') || granted.includes(required);
}

export function parseBearer(header) {
  if (!header || typeof header !== 'string') return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1].trim() : null;
}

export function isKeyUsable(key, now = new Date()) {
  if (!key) return { ok: false, code: 'INVALID_ACCESS_KEY', message: 'Access key is not recognized.' };
  if (key.enabled === false || key.revokedAt) {
    return { ok: false, code: 'ACCESS_KEY_DISABLED', message: 'Access key is disabled or revoked.' };
  }
  if (key.tenantEnabled === false) {
    return { ok: false, code: 'TENANT_DISABLED', message: 'Tenant is disabled.' };
  }
  if (key.expiresAt && new Date(key.expiresAt).getTime() <= now.getTime()) {
    return { ok: false, code: 'ACCESS_KEY_EXPIRED', message: 'Access key has expired.' };
  }
  return { ok: true };
}
