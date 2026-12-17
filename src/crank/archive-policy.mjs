import { makePart, ArchiveVerifier, ContentVerifier } from '@runeditrun/rer/internal/modules/portability/format.mjs';
import { schemaIdentityOf } from '@runeditrun/rer/internal/modules/portability/schema-identity.mjs';
import { fenceRow, importRow, importSafety, validateRestore } from './restore-policy.mjs';

// Agent scope ceilings travel inactive; neither credentials nor broader authority are restored.
// Intake definitions and run-linked records travel inactive with no local member grants.
// Email aliases travel inactive; value-free receipts and sealed run files retain custody.
// Read-only invoice searches retain sealed unfinished pages in the existing request
// checkpoint inventory; final search results use sealed step values. Restore keeps
// the original bytes and identities with credentials and execution authority absent.
// AI classifications retain validated outputs, model provenance and bounded response
// checkpoints in the existing step, attempt and usage inventory, without model keys.
// App subject indexes, pending-row digests, field-value digests and erased-record fences use the default portable
// inventory. Polls restore inactive; no receiving authority travels with history.
// Digest definitions, entries, release receipts and erased-name fences use the
// default portable inventory; the restore policy clears their receiving authority.
// Credentials, data-class keys (DATA-003: an archive carries sealed values and blind-index
// digests only), receiving authority and active execution never travel; older
// archives are normalized to the same inactive state on import (DATA-001).
// Business settings bind the receiving owner and roster. Their signed document,
// overrides, logo and apply history belong to that same installation.
const localTables = new Set([
  'bs_settings', 'bs_team', 'bs_overrides', 'bs_logo', 'bs_audit', 'bs_assert',
  'agent_door_state', 'agent_door_agents', 'agent_door_calls', 'agent_door_approvals', 'agent_door_reviews', 'agent_door_relay',
]);

// Both callers supply fully verified Data v2 records (readArchive in Data,
// fileRecords in the installer). Count surviving parts on the first pass so
// file restores can stream without buffering the archive. No output means the
// original goes straight to the normal importer.
export async function projectArchive(read, write) {
  let original, closing, removed, partCount = 0;
  const keep = item => item.kind !== 'row' || !localTables.has(item.table);
  for await (const record of read()) {
    if (record.kind === 'manifest') {
      original = record;
      removed = original.tables.filter(table => localTables.has(table.name)).map(table => table.name);
      if (!removed.length) return;
    } else if (record.kind === 'part') {
      if (record.items.some(keep)) partCount++;
    } else if (record.kind === 'closing') closing = record;
  }

  // Retain all schema objects, migration evidence, journals and other data for
  // strict destination checks. Only the named local tables lose their rows.
  const tables = original.tables.filter(table => !localTables.has(table.name));
  const manifest = { ...original, tables, partCount,
    excludedTables: [...new Set([...(original.excludedTables ?? []), ...removed])].sort(),
    schema: await schemaIdentityOf(tables, original.schemaObjects),
  };
  const content = new ContentVerifier(manifest), archive = new ArchiveVerifier(manifest);
  await write(manifest);
  let index = 0, verified = false;
  for await (const record of read()) {
    if (record.kind === 'closing') verified = record.archiveHash === closing.archiveHash;
    if (record.kind !== 'part') continue;
    const items = record.items.filter(keep);
    if (!items.length) continue;
    const part = await makePart(index++, items);
    archive.add(part);
    for (const item of items) content.add(item);
    await write(part);
  }
  if (!verified || index !== partCount) throw new Error('Archive changed during restore');
  await write({ kind: 'closing', partCount, contentHash: content.digest(), archiveHash: archive.digest() });
  return closing;
}

export async function restoreArchive(records) {
  const projected = [];
  await projectArchive(() => records, row => projected.push(row));
  return projected.length ? projected : records;
}

export default {
  product: 'automation/crank',
  includeTables: ['crank_erased_webhook_events'],
  // Door claims, policy and pending actions are installation-local authority.
  // Passive agent audit and usage history remain portable.
  excludeTables: [...localTables, 'crank_intake_members', 'crank_custom_search_keys', 'crank_sample_listeners', 'crank_team_migration_reports', 'crank_recurring_claims', 'crank_mcp_clients', 'crank_mcp_calls', 'crank_oauth_refresh_leases', 'crank_notice_routes', 'crank_installation_signing', 'crank_gateway_nonces', 'crank_team_authority', 'crank_service_accounts', 'crank_gateway_tasks', 'crank_custom_hook_checks', 'crank_agent_followup_people', 'crank_agent_followup_authorizations', 'crank_agent_followup_admissions', 'crank_collect_assignments', 'crank_team_access', 'crank_workflow_idempotency', 'crank_task_idempotency', 'crank_grants', 'crank_grant_admissions', 'crank_request_admissions', 'crank_tokens', 'crank_authority_guards', 'crank_hooks', 'crank_oauth_apps', 'crank_oauth_states', 'crank_locks', 'crank_log_sinks', 'crank_ops_events', 'ik_door_settings', 'ik_door_revoked_keys', 'ik_door_grants', 'crank_payload_keys'],
  secretColumns: { crank_gateways:['code_hash','code_expires_at','credential_hash','public_key','fingerprint'], crank_connections: ['secret_iv', 'secret_ciphertext'] },
  // Restore compares these names with earlier archives. Deploy validates the actual mail settings.
  requiredConfiguration: ['OWNER_EMAIL','SESSION_SECRET','AUTH_ORIGIN','MAIL_PROVIDER','MAIL_FROM','CRANK_TARGET_ORIGIN','CRANK_TARGET_TOKEN'],
  exportRow: fenceRow,
  importSafety,
  importRow,
  validateStaged: validateRestore,
};
