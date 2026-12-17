import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { harness } from './harness.mjs';
import { makePart, ArchiveVerifier, ContentVerifier } from '@runeditrun/rer/modules/portability/format';
import { connection, deliver, doorImport, estimateHold, fakeEdge, fakeSecret, hookUrl, jsonResponse, publish, startRun, settled } from './kit.mjs';

const target = 'http://127.0.0.1:9';
export const archive = async h => {
  const response = await h.send('/api/crank/data/export', {}, h.owner);
  assert.equal(response.status, 200, response.text);
  return response.text;
};
export const inventory = text => {
  const rows = text.trim().split('\n').map(JSON.parse).flatMap(line => line.items ?? []).filter(item => item.kind === 'row');
  return rows.map(({ table, row }) => JSON.stringify({ table, row })).sort();
};
// Make a checksummed but semantically invalid archive through the documented format.
export async function rewritten(text, change) {
  const lines = text.trim().split('\n').map(JSON.parse), manifest = lines[0];
  const parts = await Promise.all(lines.slice(1, -1).map(part => makePart(part.index, part.items.map(item => {
    if (item.kind === 'row') change(item.table, item.row);
    return item;
  }))));
  const content = new ContentVerifier(manifest), archiveHash = new ArchiveVerifier(manifest);
  for (const part of parts) { archiveHash.add(part); for (const item of part.items) content.add(item); }
  return [...[manifest, ...parts, { kind: 'closing', partCount: parts.length, contentHash: content.digest(), archiveHash: archiveHash.digest() }].map(JSON.stringify), ''].join('\n');
}
const delay = { id: 'wait', type: 'delay', mode: 'for', input: { amount: 1, unit: 'minutes' } };
const effect = connectionId => ({ id: 'record', type: 'http', connection_id: connectionId, input: { method: 'POST', url: 'https://ledger.example/entries', body: { customer: 'Harbor Workshop', amount: '95.00' } } });

/** All fixture records enter through public doors; only the provider is faked. */
export async function restoreFixture() {
  const fake = fakeEdge();
  let releaseExecution, arrived;
  const blocked = new Promise(resolve => { releaseExecution = resolve; });
  const started = new Promise(resolve => { arrived = resolve; });
  fake.routes.set('ledger.example', async ({ url }) => {
    if (url.pathname === '/pending') { arrived(); await blocked; }
    return url.pathname === '/feed' ? jsonResponse({ items: [{ id: 'invoice-1042' }] }) : jsonResponse({ id: 'entry-1042' });
  });
  const source = await harness(target, { edge: fake.edge });
  const token = fakeSecret('restore-ledger');
  try {
    const bound = await connection(source, { app: 'http', label: 'Harbor ledger', auth_kind: 'bearer', domains: ['ledger.example'], secret: { token } });
    const workflow = await publish(source, 'Harbor refunds awaiting settlement', { trigger: { type: 'manual' }, steps: [delay, effect(bound.id)] });
    const resume = await startRun(source, workflow, { customer: 'Harbor Workshop', refund: '95.00' });
    const cancel = await startRun(source, workflow, { customer: 'Cedar Dental', refund: '120.00' });
    const approval = await publish(source, 'Manager review', { trigger: { type: 'manual' }, steps: [{ id: 'review', type: 'approval', input: { customer: 'Cedar Dental', amount: '120.00' } }, effect(bound.id)] });
    const waitingApproval = await startRun(source, approval, {});
    const queued = await publish(source, 'Invoice delay queue', { trigger: { type: 'manual' }, steps: [{ id: 'wait', type: 'delay', mode: 'queue', input: { queue: 'invoice dispatch', spacing_seconds: 60 } }, effect(bound.id)] });
    await startRun(source, queued, {});
    const callback = await publish(source, 'Settlement callback', { trigger: { type: 'manual' }, steps: [{ id: 'link', type: 'map', input: { url: '{{run.resume_urls.callback}}' } }, { id: 'callback', type: 'wait_for_callback', timeout: { amount: 1, unit: 'minutes' } }, effect(bound.id)] });
    const callbackRun = await startRun(source, callback, {});
    const scheduled = await publish(source, 'Daily settlement report', { trigger: { type: 'schedule', every_minutes: 5, timezone: 'America/New_York' }, steps: [{ id: 'read', type: 'map', input: { day: 'settlement' } }] });
    const poll = await publish(source, 'Ledger feed', { trigger: { type: 'url_poll', url: 'https://ledger.example/feed', connection_id: bound.id, interval_minutes: 1, items_path: 'items', id_path: 'id' }, steps: [effect(bound.id)] });
    const instant = await publish(source, 'Invoice events held for review', { trigger: { type: 'webhook', envelope: true }, steps: [effect(bound.id)] });
    const oldHook = await hookUrl(source, instant);
    await source.post(`workflows/${instant.id}/pause`);
    await deliver(source, oldHook, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ event_id: 'held-invoice-1042', input: { customer: 'Harbor Workshop' } }) });
    const [hold] = await source.get(`workflows/${instant.id}/holds`);
    await estimateHold(source, hold.id);
    const completed = await publish(source, 'Recorded invoice', { trigger: { type: 'manual' }, steps: [{ id: 'approve', type: 'approval', input: { amount: '95.00' } }, effect(bound.id)] });
    const prepared = await startRun(source, completed, {});
    const finished = await source.post(`workflow-runs/${prepared.id}/approve`, { path: prepared.waits[0].path, digest: prepared.waits[0].proposal_digest });
    const obligation = await source.post('reports/obligations', { run_id: finished.id, key: 'ledger-entry', description: 'Ledger entry independently reconciled' }, source.owner, 201);
    await source.post(`reports/obligations/${obligation.id}/verify`, { evidence: 'Ledger entry 1042 checked by the owner', confirm_business_outcome: true });
    const legacy = await source.flow('Legacy approval');
    const pendingLegacy = await source.run(legacy);
    const erased = await source.run(legacy, 'erased-before-backup', { customer: 'Removed customer' });
    const failedLegacy = await source.run(legacy, 'failed-before-backup');
    assert.equal((await source.post(`runs/${failedLegacy.id}/approve`)).state, 'failed', 'a failed delivery stays replayable at the source');
    await source.post(`runs/${erased.id}/reject`); await source.post(`flows/${legacy.id}/pause`);
    await source.post('data/erase', { run_id: erased.id, confirm: 'ERASE' });
    const files = await publish(source, 'Invoice supporting files', { trigger: { type: 'webhook' }, steps: [{ id: 'file', type: 'map', input: { file: '{{trigger.files.invoice}}' } }] });
    const form = new FormData(); form.append('invoice', new File(['Invoice 1042 · Harbor Workshop · USD 95.00'], 'invoice-1042.txt', { type: 'text/plain' }));
    const uploaded = await deliver(source, await hookUrl(source, files), { method: 'POST', body: form });
    await settled(source, uploaded.value.run_id);
    await source.post(`workflows/${completed.id}/historical`, { source: { url: 'https://ledger.example/feed', connection_id: bound.id, items_path: 'items', id_path: 'id' }, cost: { components: ['orchestration', 'connectors', 'models', 'executors'].map(kind => ({ kind, usd_per_run: '0', assumption: 'No charges at the test provider edge' })) } }, source.owner, 201);
    const text = (await readFile('public/fixtures/n8n-workflow.json', 'utf8')).replaceAll('http://127.0.0.1:9051', target);
    await doorImport(source, text);
    const agent = await source.post('tokens', { label: 'Source assistant', scope: 'agent' }, source.owner, 201);
    const interrupted = await publish(source, 'Interrupted ledger write', { settings: { max_concurrency: 1 }, trigger: { type: 'manual' }, steps: [{ ...effect(bound.id), input: { ...effect(bound.id).input, url: 'https://ledger.example/pending' } }] });
    const pendingExecution = startRun(source, interrupted, {});
    await started;
    const queuedRun = await startRun(source, interrupted, {});
    assert.equal(queuedRun.status, 'queued');
    return { source, fake, bound, token, workflow, resume, cancel, approval, waitingApproval, callbackRun, scheduled, poll, instant, oldHook, hold, finished, pendingLegacy, failedLegacy, agent, interrupted, queuedRun, pendingExecution, releaseExecution };
  } catch (error) { releaseExecution(); await source.close(); throw error; }
}

const marker = 'Synthetic Business restore draft';
const graph = { trigger: { type: 'manual' }, steps: [{ id: 'marker', type: 'map', input: { value: 'draft-only' } }] };

async function seedBusiness(db, site) {
  const owner = site + '-business-owner', admin = site + '-business-admin';
  const email = site + '-admin@example.test', operator = site + '-operator';
  const document = JSON.stringify({ business: site, owner_id: owner, rev: 1, values: {}, team: [{ id: admin, email, role: 'admin', invite: 1 }] });
  await db.batch([
    db.prepare("INSERT INTO oa_operators(id,email,display_name,role,status,created_at) VALUES(?,?,'Synthetic admin','admin','active',0)").bind(operator, email),
    db.prepare('INSERT INTO bs_settings(singleton,rev,document,owner_id) VALUES(1,1,?,?)').bind(document, owner),
    db.prepare("INSERT INTO bs_team(email,operator_id,invite,state,business_id,business_role) VALUES(?,?,1,'active',?,'admin')").bind(email, operator, admin),
    db.prepare("INSERT INTO bs_audit(actor,action,changed_at) VALUES(?,'applied','2026-01-01T00:00:00Z')").bind(site + '-owner@example.test'),
  ]);
}

async function localAccess(db) {
  const tables = ['bs_settings', 'bs_team', 'bs_audit', 'oa_bootstrap', 'oa_operators'];
  const rows = await db.batch(tables.map(table => db.prepare('SELECT * FROM ' + table + ' ORDER BY rowid')));
  return Object.fromEntries(tables.map((table, index) => [table, rows[index].results]));
}

async function checkBusinessRestore(receiving, before) {
  const [draft] = await receiving.get('workflows');
  assert.equal(draft.name, marker);
  assert.equal(draft.status, 'draft');
  assert.deepEqual((await receiving.get('workflows/' + draft.id)).draft, graph);
  assert.equal(await receiving.db.prepare('SELECT owner_id FROM crank_workflows WHERE id=?').bind(draft.id).first('owner_id'), 'restore:awaiting-adoption');
  assert.deepEqual(await localAccess(receiving.db), before);
}

export async function businessRestoreJourney() {
  const source = await harness(target);
  let current;
  try {
    await seedBusiness(source.db, 'source');
    await source.post('workflows', { name: marker, graph }, source.owner, 201);
    current = await archive(source);
  } finally { await source.close(); }

  // Same fixture exported by 0.1.3 at 99ad9517. Its first parts contain only
  // Business rows, so dropping rows without rebuilding the part sequence fails.
  const previous = gunzipSync(await readFile('tests/fixtures/0.1.3-business.rer.gz')).toString('utf8');
  assert.ok(previous.includes('source-business-owner') && previous.includes('source-business-admin'));
  for (const text of [current, previous]) {
    for (const configured of [false, true]) {
      const receiving = await harness(target);
      try {
        if (configured) await seedBusiness(receiving.db, 'destination');
        const before = await localAccess(receiving.db);
        if (text === previous) {
          const corrupt = previous.replace('source-business-admin', 'changed-business-admin');
          const refused = await receiving.post('data/restore', { archive: corrupt, confirm: 'RESTORE' }, receiving.owner, 400);
          assert.equal(refused.error, 'part_checksum');
          assert.deepEqual(await receiving.get('workflows'), []);
          assert.deepEqual(await localAccess(receiving.db), before);
        }
        const result = await receiving.post('data/restore', { archive: text, confirm: 'RESTORE' });
        assert.equal(result.phase, 'complete');
        await checkBusinessRestore(receiving, before);
      } finally { await receiving.close(); }
    }
  }
  assert.doesNotMatch(current, /source-business-owner|source-business-admin|source-(admin|owner)@example\.test/);
  const manifest = JSON.parse(current.split('\n')[0]);
  for (const name of ['bs_settings', 'bs_team', 'bs_audit', 'bs_overrides', 'bs_logo', 'bs_assert']) {
    assert.ok(manifest.excludedTables.includes(name));
    assert.ok(!manifest.tables.some(table => table.name === name));
  }
}

// Exercise the installer's file projection with the pinned importer's own
// migration replay and staging against a different local Business roster.
export async function businessFileRestoreJourney() {
  const { restoreFile } = await import('../scripts/installer/restore.mjs');
  const { default: policy } = await import('../src/crank/archive-policy.mjs');
  const { createPortability } = await import('@runeditrun/rer/modules/portability');
  const { importArchive } = await import('@runeditrun/rer/modules/portability/files');
  const { migrationReplay } = await import('@runeditrun/rer/modules/portability/migration-history');
  const { appliedMigrations } = await import('@runeditrun/rer/portability-migrations');
  const { unstable_splitSqlQuery } = await import('wrangler');
  const root = await mkdtemp(join(tmpdir(), 'crank-business-'));
  let receiving;
  try {
    receiving = await harness(target);
    const { db } = receiving;
    await seedBusiness(db, 'destination');
    const before = await localAccess(db);
    const files = await appliedMigrations(process.cwd(), db, 'DB', {}, unstable_splitSqlQuery);
    const service = await createPortability({ db, policy, migrations: async () => migrationReplay(files, policy) });
    const original = gunzipSync(await readFile('tests/fixtures/0.1.3-business.rer.gz')).toString('utf8');
    const closing = JSON.parse(original.trim().split('\n').at(-1));
    const path = join(root, 'original.rer'), context = { root, path, store: { logPath: join(root, 'install.log') } };
    const restore = () => restoreFile(context, input => importArchive(service, input.path, []));
    await writeFile(path, original.replace(closing.archiveHash, '0'.repeat(64)), { mode: 0o600 });
    await assert.rejects(restore, /archive_checksum/);
    assert.deepEqual(await receiving.get('workflows'), []);
    assert.deepEqual(await localAccess(db), before);

    await writeFile(path, original);
    const receipt = await restore();
    assert.equal(receipt.input, 'original.rer');
    assert.equal(receipt.archiveHash, closing.archiveHash);
    assert.notEqual(receipt.normalizedArchiveHash, closing.archiveHash);
    assert.deepEqual(await readdir(root), ['original.rer']);
    assert.equal(await readFile(path, 'utf8'), original);
    await checkBusinessRestore(receiving, before);
  } finally { await receiving?.close(); await rm(root, { recursive: true, force: true }); }
}

export async function restoreJourney() {
  await businessRestoreJourney();
  await businessFileRestoreJourney();
  await migrationRestoreJourney();
  // A real export from main before installation-local door tables were excluded.
  // Agents were never used; migration 0091 alone must not make the backup unrestorable.
  const mainArchive = gunzipSync(await readFile('tests/fixtures/main-agent-archive.rer.gz')).toString('utf8');
  const receiving = await harness(target);
  try {
    await receiving.post('data/restore', { archive: mainArchive, confirm: 'RESTORE' });
  } finally { await receiving.close(); }

  const fixture = await restoreFixture(), { source, fake, bound, token, workflow, resume, cancel, approval, waitingApproval, scheduled, poll, oldHook, hold, pendingLegacy, failedLegacy, agent } = fixture;
  let restored, corrupt, older;
  try {
    const exported = await archive(source), original = inventory(exported);
    fixture.releaseExecution();
    const interruptedRun = await fixture.pendingExecution;
    assert.ok(original.length > 0, 'a populated portable record inventory');
    for (const secret of [token, agent.token, new URL(oldHook).pathname.split('/').at(-1)]) assert.ok(!exported.includes(secret), 'no source credentials travel');
    restored = await harness(target, { edge: fake.edge });
    const networkBefore = fake.requests.length;
    await restored.post('data/restore', { archive: exported, confirm: 'RESTORE' });
    assert.equal((await restored.get(`workflow-runs/${interruptedRun.id}`)).steps[0].status, 'uncertain', 'an interrupted write cannot be blindly replayed');
    assert.equal((await restored.get(`workflow-runs/${fixture.queuedRun.id}`)).status, 'paused', 'queued work loses receiving authority');
    const reexported = inventory(await archive(restored)), added = reexported.filter(row => !original.includes(row));
    assert.deepEqual(added.map(row => [JSON.parse(row).table, JSON.parse(row).row.action]), [['crank_audit', 'data.restore']], 'the receiving audit adds only its restore record');
    assert.deepEqual(reexported.filter(row => row !== added[0]), original, 'every portable record survives export/restore/re-export');
    const review = (await restored.get(`workflows/${workflow.id}`)).restore;
    assert.deepEqual(review.runs.map(r => r.id).sort(), [resume.id, cancel.id].sort());
    assert.equal(review.connections[0].status, 'needs_reconnect');
    assert.ok((await restored.get('workflows')).every(w => ['paused', 'draft'].includes(w.status)));
    const raw = await restored.db.prepare('SELECT lease_id,lease_expires_at,continuation_authority FROM crank_wf_runs').all();
    assert.ok(raw.results.every(r => r.lease_id === null && r.lease_expires_at === null && r.continuation_authority === 0));
    await restored.restart();
    await restored.tick(Date.now() + 86400000 * 2);
    assert.equal(fake.requests.length, networkBefore, 'restart and due waits/polls/schedules/holds cause no network effect');
    assert.equal((await restored.get(`workflow-runs/${resume.id}`)).status, 'paused');
    assert.equal((await restored.get(`workflow-runs/${resume.id}`)).waits[0].resolved_at, null);
    assert.ok(Date.parse((await restored.get(`workflows/${scheduled.id}/trigger`)).schedule.next_due_at) > Date.now() + 86400000 * 2);
    assert.ok(Date.parse((await restored.get(`workflows/${poll.id}/trigger`)).poll.next_due_at) > Date.now() + 86400000 * 2);
    assert.equal((await restored.get(`holds/${hold.id}`)).status, 'open');
    await restored.post(`workflow-runs/${resume.id}/resume`, {}, restored.owner, 409);
    await restored.post(`workflows/${workflow.id}/resume`, {}, restored.owner, 409);
    await restored.post(`workflows/${workflow.id}/publish`, {}, restored.owner, 422);
    const wait = waitingApproval.waits[0];
    await restored.post(`workflow-runs/${waitingApproval.id}/approve`, { path: wait.path, digest: wait.proposal_digest }, restored.owner, 409);
    const oldCallback = fixture.callbackRun.steps.find(s => s.step_id === 'link').output.url;
    assert.equal((await deliver(restored, oldCallback, { method: 'POST', body: '{}' })).value.accepted, false);
    assert.equal((await deliver(restored, oldHook, { method: 'POST', body: '{}' })).status, 404);
    await restored.get('state', '', 401, { authorization: 'Bearer ' + agent.token });
    await restored.post(`runs/${pendingLegacy.id}/approve`, {}, '', 401);
    await restored.post(`connections/${bound.id}/rotate`, { secret: { token: fakeSecret('receiving-ledger') } });
    const current = (await restored.get(`workflows/${workflow.id}`)).restore;
    await restored.post(`workflows/${workflow.id}/publish`, { restore_snapshot: current.snapshot, restore_decisions: { [resume.id]: 'resume' } }, restored.owner, 409);
    await restored.post(`workflows/${workflow.id}/publish`, { restore_snapshot: review.snapshot, restore_decisions: { [resume.id]: 'resume', [cancel.id]: 'cancel' } }, restored.owner, 409);
    const published = await restored.post(`workflows/${workflow.id}/publish`, { restore_snapshot: current.snapshot, restore_decisions: { [resume.id]: 'resume', [cancel.id]: 'cancel' } }, restored.owner, 201);
    assert.equal(published.workflow.restore, null);
    assert.equal((await restored.get(`workflow-runs/${resume.id}`)).version_id, resume.version_id, 'resume adopts the original frozen graph');
    assert.equal((await restored.get(`workflow-runs/${cancel.id}`)).status, 'cancelled');
    assert.equal(fake.requests.length, networkBefore, 'publish records choices without implicitly dispatching');
    await restored.tick(Date.now() + 120000);
    assert.equal((await restored.get(`workflow-runs/${resume.id}`)).status, 'succeeded');
    assert.equal(fake.requests.length, networkBefore + 1, 'only the explicitly resumed run dispatches once');
    const audit = await restored.get('audit');
    assert.ok(audit.some(a => a.action === 'restore.resume' && a.actor_id === published.version.authority.publisher && a.actor_id !== resume.version.published_by));
    assert.ok(audit.some(a => a.action === 'restore.cancel' && a.subject_id === cancel.id));
    await restored.post('data/restore', { archive: exported, confirm: 'RESTORE' }, restored.owner, 409);
    corrupt = await harness(target);
    const bad = await corrupt.send('/api/crank/data/restore', { archive: exported.replace('Harbor Workshop', 'Tampered Workshop'), confirm: 'RESTORE' }, corrupt.owner);
    assert.ok(bad.status >= 400);
    assert.deepEqual(await corrupt.get('workflows'), []);
    assert.deepEqual((await corrupt.get('workflow-runs')).runs, []);
    for (const change of [
      (table, row) => { if (table === 'crank_workflow_versions') row.graph_json = '{}'; },
      (table, row) => { if (table === 'crank_wf_runs') row.version_id = 'unknown-version'; },
    ]) {
      const refused = await corrupt.send('/api/crank/data/restore', { archive: await rewritten(exported, change), confirm: 'RESTORE' }, corrupt.owner);
      assert.equal(refused.status, 400, refused.text);
      assert.match(refused.text, /staged_validation/);
      assert.deepEqual(await corrupt.get('workflows'), [], 'a broken graph or reference commits no product records');
    }
    // DATA-001 older archive: written by a source without the export fence, so it
    // carries live activation state. Import normalizes it inactive for adoption.
    const due = new Date(Date.now() - 60000).toISOString();
    const unsafe = await rewritten(exported, (table, row) => {
      if (table === 'crank_workflows') { const { restore_pending, ...settings } = JSON.parse(row.settings_json); Object.assign(row, { owner_id: row.created_by, settings_json: JSON.stringify(settings), status: row.published_version_id ? 'published' : row.status }); }
      if (table === 'crank_flows') row.status = 'active';
      if (table === 'crank_connections' && row.status === 'needs_reconnect') row.status = 'active';
      const fence = table === 'crank_wf_runs' && row.error_json ? JSON.parse(row.error_json) : null;
      if (fence?.category === 'restore_fence') Object.assign(row, { status: fence.previous_status, error_json: fence.previous_error ? JSON.stringify(fence.previous_error) : null, continuation_authority: 1,
        ...(fence.previous_status === 'running' ? { lease_id: 'source-lease', lease_expires_at: '2099-01-01T00:00:00.000Z' } : {}) });
      if (table === 'crank_wf_steps' && row.status === 'uncertain') Object.assign(row, { status: 'running', error_json: null });
      const delivery = table === 'crank_runs' && row.outcome_json ? JSON.parse(row.outcome_json) : null;
      if (delivery?.code === 'restore_fence') row.outcome_json = delivery.previous ? JSON.stringify(delivery.previous) : null;
      if (table === 'crank_polls' || table === 'crank_schedules') row.next_due_at = due;
    });
    assert.ok(unsafe.includes('"status":"published"') && unsafe.includes('source-lease'), 'the older archive carries unsafe activation state');
    older = await harness(target, { edge: fake.edge });
    const olderBefore = fake.requests.length;
    const imported = await older.post('data/restore', { archive: unsafe, confirm: 'RESTORE' });
    const changed = new Set(imported.safetyChanges.map(c => `${c.table}.${c.column}=${c.value}`));
    for (const expected of ['crank_workflows.status=paused', 'crank_workflows.owner_id=restore:awaiting-adoption', 'crank_flows.status=draft', 'crank_connections.status=needs_reconnect',
      'crank_wf_runs.status=paused', 'crank_wf_runs.lease_id=null', 'crank_wf_runs.continuation_authority=0', 'crank_wf_steps.status=uncertain', 'crank_runs.replay_count=1'])
      assert.ok(changed.has(expected), `normalization reports ${expected}`);
    assert.ok(imported.safetyChanges.every(c => c.rows > 0 && !JSON.stringify(c).includes('Harbor')), 'the summary counts rows and carries no record values');
    await older.post('data/restore', { archive: unsafe, confirm: 'RESTORE' }, older.owner, 409);
    assert.ok((await older.get('workflows')).every(w => ['paused', 'draft'].includes(w.status)), 'workflows import inactive');
    assert.ok((await older.get()).flows.every(f => f.status === 'draft'), 'legacy flows import as drafts');
    const olderReview = (await older.get(`workflows/${workflow.id}`)).restore;
    assert.deepEqual(olderReview.runs.map(r => [r.id, r.previous_status]).sort(), [[cancel.id, 'waiting'], [resume.id, 'waiting']].sort(), 'unfinished runs are flagged for owner adoption');
    assert.equal(olderReview.connections[0].status, 'needs_reconnect');
    const olderRaw = await older.db.prepare('SELECT lease_id,lease_expires_at,continuation_authority FROM crank_wf_runs').all();
    assert.ok(olderRaw.results.every(r => r.lease_id === null && r.lease_expires_at === null && r.continuation_authority === 0), 'source leases and continuation rights are cleared');
    assert.equal((await older.get(`workflow-runs/${fixture.queuedRun.id}`)).status, 'paused');
    await older.restart();
    await older.tick(Date.now() + 86400000 * 2);
    assert.equal(fake.requests.length, olderBefore, 'due polls, schedules, waits and leases cause no network effect');
    assert.ok(Date.parse((await older.get(`workflows/${poll.id}/trigger`)).poll.next_due_at) > Date.now() + 86400000 * 2);
    assert.ok(Date.parse((await older.get(`workflows/${scheduled.id}/trigger`)).schedule.next_due_at) > Date.now() + 86400000 * 2);
    await older.post(`workflows/${workflow.id}/resume`, {}, older.owner, 409);
    await older.post(`workflow-runs/${resume.id}/resume`, {}, older.owner, 409);
    await older.post(`runs/${failedLegacy.id}/replay`, {}, older.owner, 409);
    assert.equal((await older.get()).runs.find(r => r.id === pendingLegacy.id).state, 'pending', 'a legacy pending delivery waits for fresh receiving-owner approval');
    await older.post(`connections/${bound.id}/rotate`, { secret: { token: fakeSecret('older-ledger') } });
    const adopt = (await older.get(`workflows/${workflow.id}`)).restore;
    const adopted = await older.post(`workflows/${workflow.id}/publish`, { restore_snapshot: adopt.snapshot, restore_decisions: { [resume.id]: 'resume', [cancel.id]: 'cancel' } }, older.owner, 201);
    assert.equal(adopted.workflow.restore, null, 'publish adopts the workflow under the receiving owner');
    assert.equal(fake.requests.length, olderBefore, 'adoption dispatches nothing by itself');
    await older.tick(Date.now() + 120000);
    assert.equal((await older.get(`workflow-runs/${resume.id}`)).status, 'succeeded');
    assert.equal((await older.get(`workflow-runs/${cancel.id}`)).status, 'cancelled');
    assert.equal(fake.requests.length, olderBefore + 1, 'only the explicitly resumed run dispatches once');
  } finally { fixture.releaseExecution(); await fixture.pendingExecution; await older?.close(); await corrupt?.close(); await restored?.close(); await source.close(); }
}


// A real current-level export crosses a future migration compiled only into
// this test Worker. The unchanged DATA-001 registration also runs its complete
// inventory, inactivity, adoption and erasure journeys above.
async function migrationRestoreJourney() {
  const additive = { name: '9999_synthetic_restore_additive.sql', sql: `
    ALTER TABLE crank_flows ADD COLUMN synthetic_restore_note TEXT NOT NULL DEFAULT 'awaiting review';
    CREATE TABLE synthetic_restore_records (id TEXT PRIMARY KEY, note TEXT NOT NULL DEFAULT 'new');
    INSERT INTO synthetic_restore_records(id) VALUES ('synthetic-crank-1');
  ` };
  const incompatible = { name: '9999_synthetic_restore_incompatible.sql', sql:
    'ALTER TABLE crank_flows RENAME COLUMN source_app TO synthetic_source_system;' };
  const source = await harness(target);
  let upgraded, older, changed, middle;
  try {
    const flow = await source.flow('Synthetic migration bridge');
    const run = await source.run(flow);
    const exported = await archive(source), original = inventory(exported);
    upgraded = await harness(target, { extraMigrations: [additive] });
    const restored = await upgraded.post('data/restore', { archive: exported, confirm: 'RESTORE' });
    assert.equal(restored.phase, 'complete');
    assert.ok(restored.bridged.migrations.includes(additive.name));
    assert.deepEqual(restored.bridged.columns.crank_flows, ['synthetic_restore_note']);
    assert.ok(restored.bridged.tables.includes('synthetic_restore_records'));
    const received = await upgraded.get();
    assert.equal(received.flows.find(row => row.id === flow.id).status, 'draft');
    assert.ok(received.runs.some(row => row.id === run.id));
    assert.equal((await upgraded.db.prepare('SELECT synthetic_restore_note FROM crank_flows WHERE id=?').bind(flow.id).first()).synthetic_restore_note, 'awaiting review');
    assert.deepEqual((await upgraded.db.prepare('SELECT id,note FROM synthetic_restore_records').all()).results, [{id:'synthetic-crank-1',note:'new'}], 'migration-seeded defaults survive the shared importer');
    const newer = await archive(upgraded);
    const carried = inventory(newer).filter(text => JSON.parse(text).table !== 'synthetic_restore_records').map(text => {
      const { table, row } = JSON.parse(text);
      if (table === 'crank_flows') delete row.synthetic_restore_note;
      return JSON.stringify({ table, row });
    });
    assert.deepEqual(carried.filter(text => !original.includes(text)).map(text => {
      const {table,row}=JSON.parse(text); return [table,row.action];
    }), [['crank_audit', 'data.restore']], 'the migration preserves every source record with only the receiving audit added');
    assert.ok(original.every(text => carried.includes(text)));

    const inserted = { ...additive, name: '0050_synthetic_restore_additive.sql' };
    middle = await harness(target, { extraMigrations: [inserted] });
    const middleRestore = await middle.post('data/restore', { archive: exported, confirm: 'RESTORE' });
    assert.deepEqual({
      phase: middleRestore.phase,
      migrations: middleRestore.bridged.migrations,
      flow: (await middle.get()).flows.find(row => row.id === flow.id).status,
      records: (await middle.db.prepare('SELECT id,note FROM synthetic_restore_records').all()).results,
    }, {
      phase: 'complete', migrations: [inserted.name], flow: 'draft',
      records: [{ id: 'synthetic-crank-1', note: 'new' }],
    }, 'an older ledger can lack an additive migration that sorts between its recorded files');

    older = await harness(target);
    changed = await harness(target, { extraMigrations: [incompatible] });
    // Snapshot every application row and schema, including authority, audit
    // and transfer bookkeeping (D1 prohibits reads of its _cf_ internals).
    // A refused import must leave this entire destination intact.
    const snapshot = async h => {
      const tables = (await h.db.prepare("SELECT name,sql FROM sqlite_master WHERE type='table' AND name NOT GLOB '_cf_*' ORDER BY name").all()).results;
      const inventory = [];
      for (const table of tables) {
        const {results: rows} = await h.db.prepare('SELECT * FROM "'+table.name.replaceAll('"','""')+'"').all();
        inventory.push({...table, rows});
      }
      return inventory;
    };
    for (const [destination, text, reason, status] of [[older, newer, 'newer migration level', 409], [changed, exported, 'non-additive column change', 400]]) {
      // Initialize ordinary portability bookkeeping before the comparison.
      await destination.get('data/transfers');
      const before = await snapshot(destination);
      const refused = await destination.send('/api/crank/data/restore', { archive: text, confirm: 'RESTORE' }, destination.owner);
      assert.equal(refused.status, status, reason+': '+refused.text);
      assert.equal(refused.value.error, 'schema_mismatch', reason);
      assert.deepEqual(await snapshot(destination), before, reason+' writes no rows or schema');
    }
  } finally {
    await middle?.close(); await changed?.close(); await older?.close(); await upgraded?.close(); await source.close();
  }
}
