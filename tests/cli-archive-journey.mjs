import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdtemp, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileRecords } from '@runeditrun/rer/modules/portability/files';
import { businessArchiveFixture } from './business-archive-journey.mjs';

async function checkout() {
  const root = await mkdtemp(join(tmpdir(), 'crank-cli-archive-'));
  try {
    for (const name of ['OPERATIONS.json', 'RUN-LOCALLY.md', 'ACCEPTANCE.md', 'package.json', 'pnpm-lock.yaml',
      '.node-version', 'wrangler.jsonc', 'vite.config.ts', 'deploy-demo.json', 'deploy-site.json', 'agent-surface.json',
      'rer-project.json', 'rer-setup.json', 'src', 'scripts', 'migrations', 'public']) {
      await cp(name, join(root, name), { recursive: true });
    }
    await symlink(resolve('node_modules'), join(root, 'node_modules'), 'dir');
    return root;
  } catch (error) { await rm(root, { recursive: true, force: true }); throw error; }
}

function rer(root, ...args) {
  const run = spawnSync(resolve('node_modules/.bin/rer'), [...args, '--json'], {
    cwd: root, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024,
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CLOUDFLARE_CF_FETCH_ENABLED: 'false' },
  });
  if (run.error) throw run.error;
  const events = run.stdout.trim().split('\n').map(line => JSON.parse(line));
  const result = events.at(-1);
  assert.equal(result.event, 'result');
  assert.equal(result.exitCode, run.status);
  return { result, error: events.find(event => event.event === 'error') };
}

async function database(root) {
  const directory = join(root, '.wrangler/state/v3/d1/miniflare-D1DatabaseObject');
  const files = (await readdir(directory)).filter(name => /^[0-9a-f]{64}\.sqlite$/.test(name));
  assert.equal(files.length, 1);
  return new DatabaseSync(join(directory, files[0]));
}

async function custody(root, markers, destination = false) {
  const db = await database(root);
  try {
    const rows = sql => db.prepare(sql).all().map(row => ({ ...row }));
    assert.deepEqual(rows('SELECT digest, invite, erasure_id FROM bs_retired ORDER BY digest'), markers);
    assert.deepEqual(rows('SELECT owner_id FROM bs_settings'), destination ? [{ owner_id: 'receiving-owner' }] : []);
    assert.deepEqual(rows('SELECT business_id, business_role FROM bs_team'), destination ? [{ business_id: 'receiving-admin', business_role: 'admin' }] : []);
  } finally { db.close(); }
}

// Synthetic v1 uses the same part and content checksums but has no manifest binding.
function versionOne(text) {
  const records = text.trimEnd().split('\n').map(JSON.parse);
  records[0].version = 1;
  delete records.at(-1).archiveHash;
  return records.map(record => JSON.stringify(record) + '\n').join('');
}

export async function cliArchiveJourney(t) {
  const { current, legacy, markers } = await businessArchiveFixture();
  const root = await checkout();
  const recover = (output = 'exports/recovered.rer') => ['--legacy-v1', '--acknowledge-unverified-metadata', '--output', output];
  try {
    for (const [file, text] of Object.entries({ 'v1.rer': versionOne(legacy), 'prior.rer': legacy,
      'current.rer': current, 'damaged.rer': legacy.replaceAll('source-owner', 'other-owner') })) {
      await writeFile(join(root, file), text, { mode: 0o600 });
    }
    const restore = (file, ...flags) => rer(root, 'import', '--input', file, '--yes', ...flags);
    await t.test('ordinary v1 import explains acknowledged recovery', () => {
      const { result, error } = restore('v1.rer');
      assert.equal(error?.code, 'restore_refused', error?.message);
      assert.equal(result.exitCode, 4);
      assert.match(error.message, /legacy_archive_unverifiable/);
      assert.match(error.message, /--legacy-v1/);
    });
    await t.test('damaged prior v2 explains re-export', () => {
      const { result, error } = restore('damaged.rer');
      assert.equal(error?.code, 'transfer_failed', error?.message);
      assert.equal(result.exitCode, 1);
      assert.match(error.message, /part_checksum/);
      assert.match(error.message, /re-export/i);
    });
    await t.test('damaged v2 closing hash preserves the structured refusal', async () => {
      const records = legacy.trimEnd().split('\n');
      const closing = JSON.parse(records.pop());
      records.push(JSON.stringify({ ...closing, archiveHash: '0'.repeat(64) }), '');
      await writeFile(join(root, 'closing.rer'), records.join('\n'), { mode: 0o600 });
      const { result, error } = restore('closing.rer');
      assert.equal(error?.code, 'restore_refused', error?.message);
      assert.equal(result.exitCode, 4);
      assert.match(error.message, /archive_checksum/);
      assert.match(error.message, /re-export/i);
    });
    await t.test('acknowledgement still refuses damaged v1 source bindings', async () => {
      await writeFile(join(root, 'damaged-v1.rer'), versionOne(legacy).replaceAll('source-owner', 'other-owner'), { mode: 0o600 });
      const { result, error } = restore('damaged-v1.rer', ...recover());
      assert.equal(result.ok, false);
      assert.match(error?.message, /part_checksum/);
      await assert.rejects(stat(join(root, 'exports/recovered.rer')), { code: 'ENOENT' });
    });
    await t.test('acknowledged v1 recovers into an empty installation and writes v2', async () => {
      const { result, error } = restore('v1.rer', ...recover());
      assert.equal(result.ok, true, error?.message);
      assert.equal(result.legacyRecovery, true);
      assert.equal(result.unverifiedMetadata, true);
      assert.equal(result.input, 'v1.rer');
      assert.equal(result.output, 'exports/recovered.rer');
      assert.equal(result.sourceArchiveHash, undefined);
      const db = await database(root);
      try {
        const audit = db.prepare('SELECT details FROM rer_portability_recovery_audit').all();
        assert.equal(audit.length, 1);
        const details = JSON.parse(audit[0].details);
        assert.equal(details.event, 'legacy_v1_unverified_restore');
        assert.equal(details.acknowledgedUnverifiedMetadata, true);
      } finally { db.close(); }
      await custody(root, markers);
      const retired = [];
      for await (const record of fileRecords(join(root, result.output))) {
        if (record.kind === 'manifest') {
          assert.equal(record.version, 2);
          assert.ok(!record.tables.some(t => ['bs_settings', 'bs_team'].includes(t.name)));
        }
        for (const item of record.items ?? []) if (item.table === 'bs_retired') retired.push(item.row);
      }
      assert.deepEqual(retired.sort((a, b) => a.digest.localeCompare(b.digest)), markers);
    });
    for (const file of ['current.rer', 'prior.rer']) await t.test('local v2 import from ' + file, async () => {
      await rm(join(root, '.wrangler'), { recursive: true, force: true });
      if (file === 'prior.rer') {
        const blank = rer(root, 'export', '--output', 'exports/empty.rer');
        assert.equal(blank.result.ok, true, blank.error?.message);
        const db = await database(root);
        try {
          db.exec("INSERT INTO bs_settings(singleton,owner_id) VALUES(1,'receiving-owner')");
          db.exec("INSERT INTO bs_team(email,invite,state,business_id,business_role) VALUES('admin@receiving.test',1,'active','receiving-admin','admin')");
        } finally { db.close(); }
        const occupied = restore('v1.rer', ...recover('exports/occupied.rer'));
        assert.equal(occupied.error?.code, 'restore_refused', occupied.error?.message);
        assert.equal(occupied.result.exitCode, 4);
        assert.match(occupied.error.message, /legacy_target_not_empty/);
        await custody(root, [], true);
        await assert.rejects(stat(join(root, 'exports/occupied.rer')), { code: 'ENOENT' });
      }
      const { result, error } = restore(file);
      assert.equal(result.ok, true, error?.message);
      assert.equal(result.input, file);
      if (file === 'prior.rer') assert.equal(result.sourceArchiveHash, JSON.parse(legacy.trimEnd().split('\n').at(-1)).archiveHash);
      await custody(root, markers, file === 'prior.rer');
    });
  } finally { await rm(root, { recursive: true, force: true }); }
}
