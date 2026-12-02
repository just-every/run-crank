import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { unstable_splitSqlQuery } from 'wrangler';
import { migrationReplay } from '@runeditrun/rer/internal/modules/portability/migration-history.mjs';
import { migrationStatements } from '@runeditrun/rer/internal/modules/portability/migration-sql.mjs';
import { policy as archivePolicy, schemaIdentity } from '@runeditrun/rer/modules/portability/catalogue';
import { createRequire } from 'node:module';
import policy from '../src/crank/archive-policy.mjs';

export const archiveMigrationModule = fileURLToPath(new URL('../src/crank/archive-migration-history.ts', import.meta.url));
const directory = new URL('../migrations/core/', import.meta.url);
const cache = new URL('../.cache/archive-migrations/', import.meta.url);
const require = createRequire(import.meta.url);
const rerVersion = require('@runeditrun/rer/package.json').version;
export const archiveSqliteModule = require.resolve('sql.js/dist/sql-asm.js');
export async function archiveSqliteSource() {
  // This engine only uses its memory filesystem. Disable Emscripten's host
  // discovery: Workers expose WorkerGlobalScope without a browser location.
  return 'const globalThis = {};\n' + await readFile(archiveSqliteModule, 'utf8');
}

// Bundle destination-owned migration statements, hashes and seeded rows. Cache
// common prefix schemas; the Worker replays any other selected ledger in isolated
// SQLite, including missing middle migrations. No archive SQL is ever executed.
// Cache by all replay inputs so separate test processes do not each rebuild the
// same history. A migration/policy/tool/runtime change selects a fresh cache.
export async function archiveMigrationSource(extraMigrations = [], watch = () => {}) {
  const plan = [];
  watch(directory);
  for (const name of (await readdir(directory)).filter(name => name.endsWith('.sql')).sort()) {
    const path = new URL(name, directory);
    watch(path);
    plan.push({ name, sql: await readFile(path, 'utf8') });
  }
  plan.push(...extraMigrations);
  plan.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  const files = plan.map(({ name, sql }) => ({ name,
    sha256: createHash('sha256').update(sql).digest('hex'),
    statements: migrationStatements(sql, unstable_splitSqlQuery),
  }));
  const key = createHash('sha256').update(JSON.stringify({ files, policy, rerVersion, sqlite: process.versions.sqlite }))
    .update(await readFile(new URL(import.meta.url))).digest('hex');
  const cached = new URL(key + '.mjs', cache);
  try { return await readFile(cached, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const config = archivePolicy(policy), schemas = {};
  const scratch = new DatabaseSync(':memory:'), names = [];
  const db = { prepare(sql) {
    const query = scratch.prepare(sql);
    return { all: async () => ({ results: query.all() }) };
  } };
  let requests;
  const quote = name => '"' + name.replaceAll('"', '""') + '"';
  try {
    // Prefixes share their migration history. Advance one real SQLite database
    // after recording each prefix with the same projections used during restore.
    for (const file of [null, ...files]) {
      if (file) {
        for (const sql of file.statements) scratch.exec(sql);
        names.push(file.name);
      }
      schemas[JSON.stringify(names)] = await Promise.all([
        schemaIdentity(db, config),
        schemaIdentity(db, config, { tablesOnly: true }),
        schemaIdentity(db, config, { legacyExcludedObjects: true }),
      ]);
    }
    requests = scratch.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()
      .map(({ name }) => ({ name, columns: scratch.prepare(`PRAGMA table_info(${quote(name)})`).all().map(column => column.name) }));
  } finally { scratch.close(); }
  const images = await migrationReplay(files, policy).rowImages(requests, 10000);
  const seeds = requests.filter(request => images.has(request.name))
    .map(request => ({ ...request, images: images.get(request.name) }));
  const source = `export default ${JSON.stringify({ files, schemas, seeds })};`;
  await mkdir(cache, { recursive: true });
  const pending = new URL(key + '.' + process.pid + '.new', cache);
  await writeFile(pending, source);
  await rename(pending, cached);
  return source;
}

export function archiveMigrationsPlugin() {
  const id = archiveMigrationModule;
  return { name: 'crank-archive-migrations',
    async load(source) {
      if (source === archiveSqliteModule) return archiveSqliteSource();
      if (source === id) return archiveMigrationSource([], path => this.addWatchFile(fileURLToPath(path)));
    },
  };
}
