import type { OwnerClaimImportDoor } from './owner-claim-status.mjs';

/** A seed's idempotent demo data, run once after the owner exists. */
export type SeedDemo<Env> = (env: Env, context: { ownerEmail: string; now: Date }) => Promise<void>;
export interface DemoOptions<Env> {
  seed?: SeedDemo<Env>;
  /** The D1 binding for the demo's seeding marker (default DB). */
  binding?: string;
  /** The active owner's email, or null before one exists (default: Base operator-auth's owner). */
  owner?: (env: Env) => Promise<string | null>;
  /** The seed's Business import door for Base's owner-claim-status door (./owner-claim-status.mjs); default: every
   * import-kit door's revoked keys, and open only where a door row is enabled. */
  importDoor?: (env: Env) => OwnerClaimImportDoor;
}
/** Demo mode for a seed's Worker (unchanged unless RER_DEMO=1), with Base's owner-claim-status door mounted. Import it first. */
export function withDemo<Env, Handler extends { fetch?: (request: never, env: Env, execution: never) => unknown }>(worker: Handler, options?: DemoOptions<Env>): Handler;
/** Real public checks that use a write-shaped HTTP method (such as POST probes). */
export function fetchDemoRead(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
/** Mock a non-HTTP send only in a demo, otherwise run the real send. */
export function demoEffect<Result>(send: () => Result | Promise<Result>, success: Result | (() => Result | Promise<Result>)): Promise<Result>;
