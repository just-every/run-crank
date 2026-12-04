import { makePart, ArchiveVerifier, ContentVerifier } from '@runeditrun/rer/internal/modules/portability/format.mjs';
import { schemaIdentityOf } from '@runeditrun/rer/internal/modules/portability/schema-identity.mjs';

export const localAuthorityTables = [
  'bs_settings', 'bs_team', 'agent_door_state', 'agent_door_agents', 'agent_door_calls',
  'agent_door_approvals', 'agent_door_reviews', 'agent_door_relay',
];

const portable = item => item.kind !== 'row' || !localAuthorityTables.includes(item.table);

// Both readers verify the original. Count the surviving parts before hashing the new
// manifest so even a part containing only source bindings can be dropped.
export async function planAuthorityProjection(records) {
  let original, excluded, sourceHash, partCount = 0;
  for await (const record of records) {
    if (record.kind === 'manifest') {
      original = record;
      excluded = original.tables.map(table => table.name).filter(name => localAuthorityTables.includes(name));
      if (!excluded.length) return null;
    } else if (record.kind === 'part' && record.items.some(portable)) partCount++;
    else if (record.kind === 'closing') sourceHash = record.archiveHash;
  }
  const tables = original.tables.filter(table => !localAuthorityTables.includes(table.name));
  const manifest = { ...original, tables, partCount,
    excludedTables: [...new Set([...(original.excludedTables ?? []), ...excluded])].sort(),
    schema: await schemaIdentityOf(tables, original.schemaObjects),
  };
  return { manifest, sourceHash };
}

export async function* projectAuthority({ manifest, sourceHash }, records) {
  const content = new ContentVerifier(manifest), archive = new ArchiveVerifier(manifest);
  let count = 0;
  yield manifest;
  for await (const record of records) {
    if (record.kind === 'part') {
      const items = record.items.filter(portable);
      if (!items.length) continue;
      const part = await makePart(count++, items);
      archive.add(part);
      for (const item of items) content.add(item);
      yield part;
    } else if (record.kind === 'closing') {
      if (record.archiveHash !== sourceHash || count !== manifest.partCount) throw new Error('Archive changed during restore');
      yield { kind: 'closing', partCount: count, contentHash: content.digest(), archiveHash: archive.digest() };
    }
  }
}
