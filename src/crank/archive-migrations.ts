import bundledHistory from './archive-migration-history'
import { replayArchiveSchema } from './archive-replay.mjs'
import { companyContent, firstOwner } from './first-run'
import { matchMigrationLedger, readLedger } from '@runeditrun/rer/internal/modules/portability/ledgers.mjs'
import { PortabilityError, type MigrationReplay } from '@runeditrun/rer/internal/modules/portability/index.mjs'

/** Record file hashes in native D1 exports. The runner checks the full replay
 * against the live schema before attaching this history to an archive. */
export async function archiveMigrationHistory(db: D1Database) {
  const ledger = await readLedger(db)
  if (ledger?.table !== 'd1_migrations') return ledger
  return { ...ledger, owners: true, entries: ledger.entries.map(entry => ({ ...entry, table: ledger.table })) }
}

type ImageRequest = { name: string; columns: string[] }

// Reconstruct the installer's original rows from the immutable draft snapshot,
// its creation audit and the local owner claim. Never take values from the
// editable workflow. An unknown column has no baseline and blocks replacement.
const starterFields: Record<string, Record<string, string>> = {
  crank_workflows: {
    id: 'd.workflow_id', name: "json_extract(d.metadata_json,'$.name')",
    description: "json_extract(d.metadata_json,'$.description')", folder: "''", owner_id: 'owner.id',
    draft_json: 'd.graph_json', draft_updated_at: 'd.created_at', status: "'draft'", published_version_id: 'NULL',
    settings_json: "'{}'", created_by: "'installer'", created_at: 'd.created_at',
    data_class: "'none'", identifier_fields_json: "'[]'", environment: "'production'",
  },
  crank_workflow_drafts: {
    id: 'd.id', workflow_id: 'd.workflow_id', base_version_id: 'NULL', graph_json: 'd.graph_json',
    graph_digest: 'd.graph_digest', metadata_json: 'd.metadata_json', created_by: "'installer'", created_at: 'd.created_at',
  },
  crank_audit: {
    id: 'a.id', at: 'a.at', actor_id: "'installer'", action: "'workflow.create'", subject_kind: "'workflow'",
    subject_id: 'd.workflow_id', version_id: 'NULL', detail_json: `'{"source":"first-run"}'`,
  },
}

async function addStarterImages(db: D1Database, requests: ImageRequest[], images: Map<string, string[]>) {
  const projections = []
  for (const [table, fields] of Object.entries(starterFields)) {
    // The shared importer requests every occupied table. All three must be
    // present and have an otherwise empty migration baseline.
    const request = requests.find(request => request.name === table)
    if (!request || images.get(table)?.length !== 0 || !request.columns.every(column => Object.hasOwn(fields, column))) return
    const values = request.columns.map(column => `quote(${fields[column]})`)
    projections.push(`json_array(${values.join(',')}) AS ${table}`)
  }
  const starter = await db.prepare(`SELECT ${projections.join(',')}
    FROM crank_workflow_drafts d JOIN crank_audit a ON a.subject_id=d.workflow_id
    CROSS JOIN (${firstOwner}) owner
    WHERE d.created_by='installer' AND d.base_version_id IS NULL
      AND a.actor_id='installer' AND a.action='workflow.create' AND a.subject_kind='workflow'
      AND a.detail_json='{"source":"first-run"}'`).first<Record<string, string>>()
  // Base compares every column and the row count again inside the import batch.
  if (starter) for (const [table, image] of Object.entries(starter)) images.set(table, [image])
}

// Only destination-owned migration files and the destination's applied ledger
// select replay evidence. The shared importer verifies the live schema, places
// the archive in this history and decides whether later changes are additive.
export async function archiveMigrations(db: D1Database): Promise<MigrationReplay & { rowImages(requests: ImageRequest[], limit: number): Promise<Map<string, string[]>> }> {
  const history = bundledHistory
  if (!history) throw new PortabilityError('schema_mismatch')
  const names = matchMigrationLedger((await readLedger(db))?.entries ?? [], history.files)
  const selected = names.map(name => history.files.find(file => file.name === name)!)
  return { names,
    statements: name => selected.find(file => file.name === name)!.statements,
    sha256: name => selected.find(file => file.name === name)?.sha256,
    async rowImages(requests, limit) {
      // Seed evidence is for the complete installed build. An older applied
      // prefix without row evidence remains occupied rather than being erased.
      if (selected.length !== history.files.length) return new Map()
      const images = new Map(requests.flatMap(request => {
        const seed = history.seeds.find(seed => seed.name === request.name && JSON.stringify(seed.columns) === JSON.stringify(request.columns))
        return seed && seed.images.length <= limit ? [[seed.name, seed.images] as [string, string[]]] : []
      }))
      if (companyContent && limit >= 1) await addStarterImages(db, requests, images)
      return images
    },
    async schemaAfter(chosen, options: { tablesOnly?: boolean; legacyExcludedObjects?: boolean } = {}) {
      const ordered = selected.filter(file => chosen.includes(file.name))
      if (ordered.length !== chosen.length) throw new PortabilityError('schema_mismatch')
      const cached = history.schemas[JSON.stringify(ordered.map(file => file.name))]
      return cached
        ? cached[options.tablesOnly ? 1 : options.legacyExcludedObjects ? 2 : 0]
        : replayArchiveSchema(ordered, options)
    },
  }
}
