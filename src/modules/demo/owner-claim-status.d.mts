/** One D1 fragment, bound in order. */
export interface OwnerClaimStatusSql { sql: string; params?: unknown[] }
/** The seed's Business import door, for the read's revoked keys and switch. */
export interface OwnerClaimImportDoor {
  /** Its import-kit installation key (ik_door_settings / ik_door_revoked_keys). */
  key?: string;
  /** Whether it is open; defaults to its stored switch. */
  enabled?: OwnerClaimStatusSql;
}
export interface OwnerClaimStatusOptions<Env> {
  /** The D1 binding holding operator-auth's owner (default DB). */
  binding?: string;
  importDoor?: (env: Env) => OwnerClaimImportDoor;
}
export const OWNER_CLAIM_STATUS_PATH: '/api/rer/owner-claim-status';
export const OWNER_CLAIM_DOOR_HEADER: 'rer-owner-claim-door';
export function ownerClaimStatusResponse<Env>(request: Request, env: Env, options?: OwnerClaimStatusOptions<Env>): Promise<Response>;
export function withOwnerClaimStatus<Env, Handler extends { fetch?: (request: never, env: Env, execution: never) => unknown }>(worker: Handler, options?: OwnerClaimStatusOptions<Env>): Handler;
