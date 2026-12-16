import type { OwnerClaimConfig } from './index.mjs';

export type { OwnerClaim, OwnerClaimConfig } from './index.mjs';
export { OwnerClaimError, verifyOwnerClaim } from './index.mjs';
export function configureClaim(input: OwnerClaimConfig): Readonly<OwnerClaimConfig>;

/** The configuration a RER grant is checked against: the claim's, with an optional clock in epoch seconds. */
export type RerGrantConfig = OwnerClaimConfig & { now?: number };
/** A verified RER-signed read: exactly these members, `action` the route's own. */
export interface RerReadGrant {
  v: 1; iss: string; aud: string; installationId: string; email: string;
  jti: string; iat: number; exp: number; action: string;
}
export function boundGrant(value: Record<string, unknown>, config: Readonly<OwnerClaimConfig>, now: number): boolean;
export function signedGrant(token: unknown, input: RerGrantConfig): Promise<{ payload: Record<string, unknown>; kid: string; config: Readonly<OwnerClaimConfig>; now: number }>;
export function verifyRerGrant(request: Request, input: RerGrantConfig, action: string): Promise<{ grant: Readonly<RerReadGrant>; kid: string }>;
