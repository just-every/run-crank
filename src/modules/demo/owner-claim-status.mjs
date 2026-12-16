// Base's owner-claim-status door. withDemo (./index.mjs) mounts it on the Worker every seed exports, so a seed has the
// door the moment it takes Base, with no seed code. It is the optional stronger binding of one installation to one
// Business: it answers only Run Edit Run's signed grant, writes nothing, and is open only when the deploy set
// RER_OWNER_CLAIM_*.
import { OwnerClaimError, verifyRerGrant } from '../owner-claim/verify.mjs';

/** The one path Run Edit Run's signed owner-claim-status grant is answered on. */
export const OWNER_CLAIM_STATUS_PATH = '/api/rer/owner-claim-status';
/** Which door answered: `base` for this one, `seed` for a seed's own door (foundation/runtime/owner-claim-status.ts). */
export const OWNER_CLAIM_DOOR_HEADER = 'rer-owner-claim-door';

const SETTINGS = ['RER_OWNER_CLAIM_ISSUER', 'RER_OWNER_CLAIM_INSTALLATION_ID', 'RER_OWNER_CLAIM_APP_ORIGIN', 'RER_OWNER_CLAIM_PUBLIC_KEYS'];
const headers = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', [OWNER_CLAIM_DOOR_HEADER]: 'base' };
const answer = (body, status, extra = {}) => Response.json(body, { status, headers: { ...headers, ...extra } });

/** The Business trust the deploy carries, or null when it set none of RER_OWNER_CLAIM_* (unpaired: the door is closed).
 * Any one setting opens the door, so a partial or malformed trust is refused 503 rather than silently closed. */
function businessTrust(env) {
  if (!SETTINGS.some(name => typeof env[name] === 'string' && env[name] !== '')) return null;
  return {
    issuer: env.RER_OWNER_CLAIM_ISSUER, installationId: env.RER_OWNER_CLAIM_INSTALLATION_ID,
    appOrigin: env.RER_OWNER_CLAIM_APP_ORIGIN || env.AUTH_ORIGIN,
    expectedEmail: typeof env.OWNER_EMAIL === 'string' ? env.OWNER_EMAIL.trim().toLowerCase() : env.OWNER_EMAIL,
    publicKeys: JSON.parse(env.RER_OWNER_CLAIM_PUBLIC_KEYS),
  };
}

/** The import-kit door tables this database has. A seed without a Business import door has neither. */
async function importDoorTables(db) {
  const { results } = await db.prepare(`SELECT name FROM sqlite_master WHERE type='table'
    AND name IN ('ik_door_settings','ik_door_revoked_keys')`).all();
  return new Set(results.map(row => row.name));
}

/**
 * POST /api/rer/owner-claim-status: Run Edit Run's app.verify_owner reads this installation's native owner. A grant
 * signed for this exact installation, owner and origin is answered with
 * `{v:1, installationId, appOrigin, email, challenge, owner:{id, role:'owner', status:'active'}, importDoor:{enabled}, deployment}`,
 * where `challenge` is the grant's `jti` and `owner.id` the active owner operator whose email is the configured owner.
 * Refusals carry `{error}` only: 405 not POST, 404 unpaired, 401 unsigned, 403 any other grant or a key the owner
 * revoked, 400 a body other than `{}`, 409 no native owner yet, 503 a malformed trust or an unavailable store.
 *
 * `importDoor(env)` names the seed's Business import door: `key`, its import-kit installation key, and `enabled`, the
 * SQL for its switch. Without it every revoked key counts, and the switch reads open only where a door row is enabled
 * and RER_IMPORT_DOOR is not `off`. A database with no import-kit tables has nothing revoked and the door closed.
 */
export async function ownerClaimStatusResponse(request, env, { binding = 'DB', importDoor } = {}) {
  if (request.method !== 'POST') return answer({ error: 'method_not_allowed' }, 405, { allow: 'POST' });
  try {
    const trust = businessTrust(env);
    if (!trust) return answer({ error: 'not_found' }, 404);
    const { grant, kid } = await verifyRerGrant(request, trust, 'owner-claim-status');
    const body = await request.text();
    let input = null;
    try { input = body.length <= 64 ? JSON.parse(body) : null; } catch { /* refused below */ }
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length) return answer({ error: 'invalid_input' }, 400);
    const db = env[binding];
    const door = importDoor?.(env) ?? {};
    const tables = await importDoorTables(db);
    const revoked = !tables.has('ik_door_revoked_keys') ? { sql: '0' } : door.key === undefined
      ? { sql: 'EXISTS(SELECT 1 FROM ik_door_revoked_keys WHERE kid=?)', params: [kid] }
      : { sql: 'EXISTS(SELECT 1 FROM ik_door_revoked_keys WHERE installation_id=? AND kid=?)', params: [door.key, kid] };
    const enabled = door.enabled ?? (env.RER_IMPORT_DOOR === 'off' || !tables.has('ik_door_settings') ? { sql: '0' }
      : door.key === undefined ? { sql: 'EXISTS(SELECT 1 FROM ik_door_settings WHERE enabled=1)' }
        : { sql: 'COALESCE((SELECT enabled FROM ik_door_settings WHERE installation_id=?),0)', params: [door.key] });
    // One snapshot: an active owner operator with the configured mailbox, on an installation whose owner is admitted.
    const state = await db.prepare(`SELECT (${revoked.sql}) AS revoked,
      (SELECT o.id FROM oa_operators o WHERE o.role='owner' AND o.status='active' AND o.email=? COLLATE NOCASE
        AND EXISTS(SELECT 1 FROM oa_bootstrap WHERE singleton=1) ORDER BY o.created_at, o.id LIMIT 1) AS owner_id,
      (${enabled.sql}) AS enabled`)
      .bind(...revoked.params ?? [], trust.expectedEmail, ...enabled.params ?? [])
      .first();
    if (!state || state.revoked) return answer({ error: 'invalid_grant' }, 403);
    if (!state.owner_id) return answer({ error: 'native_owner_unavailable' }, 409);
    return answer({ v: 1, installationId: trust.installationId, appOrigin: trust.appOrigin, email: trust.expectedEmail,
      challenge: grant.jti, owner: { id: state.owner_id, role: 'owner', status: 'active' },
      importDoor: { enabled: state.enabled === 1 },
      // The same deployment the /health body names (foundation/runtime/deployment-health.ts).
      deployment: { sourceSha: env.RER_DEPLOY_SOURCE ?? null, fingerprint: env.RER_DEPLOY_FINGERPRINT ?? null, versionId: env.RER_VERSION?.id ?? null } }, 200);
  } catch (error) {
    if (error instanceof OwnerClaimError) return answer({ error: error.code }, error.status);
    // A malformed trust or an unavailable store never exposes its inputs.
    return answer({ error: 'owner_verification_unavailable' }, 503);
  }
}

/**
 * Mounts the door on a seed's Worker. The seed is asked first, exactly as it would be without Base's door: an answer
 * from the seed's own door (marked `rer-owner-claim-door: seed`) stands, so a seed that carries its own door keeps it
 * and the path is never answered twice. A seed that is unavailable (503, such as an overloaded store or a Durable Object
 * reset) answers for itself, as a seed that throws does: its own door may sit behind the layer that answered, so this
 * door never answers over it. Any other answer the seed gives on this path is discarded unread and this door answers
 * instead, so the seed's own session and origin guards never stand in front of the signed read.
 */
export function withOwnerClaimStatus(worker, options) {
  if (typeof worker?.fetch !== 'function') return worker;
  // Keep every other handler (scheduled, queue, email), own or inherited, exactly as the seed wrote it.
  return Object.assign(Object.create(Object.getPrototypeOf(worker)), worker, {
    async fetch(request, env, execution) {
      if (new URL(request.url).pathname !== OWNER_CLAIM_STATUS_PATH) return worker.fetch(request, env, execution);
      const seed = await worker.fetch(request.clone(), env, execution);
      if (seed.headers.get(OWNER_CLAIM_DOOR_HEADER) === 'seed' || seed.status === 503) return seed;
      await seed.body?.cancel();
      return ownerClaimStatusResponse(request, env, options);
    },
  });
}
