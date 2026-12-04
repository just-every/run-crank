import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPortability } from '@runeditrun/rer/internal/modules/portability/index.mjs';
import { exportArchive } from '@runeditrun/rer/internal/modules/portability/files.mjs';
import { signSettings, testDocument, testTrust } from '../src/modules/business-settings/testing/index.mjs';
import policy from '../src/crank/archive-policy.mjs';
import { harness } from './harness.mjs';
import { archive } from './restore-journey.mjs';

const admin = { id: 'business-admin', name: 'Archive admin', role: 'admin', email: 'archive-admin@example.test', invite: 1 };
const erased = { id: 'business-erased', name: 'Archive member', role: 'member', email: 'archive-member@example.test', invite: 3 };
const installation = site => harness('http://127.0.0.1:9', { bindings: origin => {
  const trust = testTrust({ audience: origin, subject: site });
  return { RER_BUSINESS_TRUST: JSON.stringify(trust), RER_OWNER_CLAIM_PUBLIC_KEYS: JSON.stringify(trust.keys),
    RER_OWNER_CLAIM_ISSUER: trust.issuer, RER_OWNER_CLAIM_INSTALLATION_ID: site };
} });
async function settings(h, site, rev, team) {
  const payload = testDocument({ aud: h.origin, sub: site, business: site, owner_id: site + '-owner', rev, team });
  const result = await h.send('/api/rer/business-settings', { settings: await signSettings(payload) });
  assert.equal(result.status, 200, result.text);
  return result.value;
}
async function accept(h, email) {
  const message = h.mail.findLast(m => m.to.includes(email));
  const href = message.html.match(/href="([^"]*\/auth\/confirm\?token=[^"]+)"/)[1].replaceAll('&amp;', '&');
  const result = await h.send('/auth/confirm', { token: new URL(href, h.origin).searchParams.get('token') });
  assert.equal(result.status, 303);
  return result.cookie;
}
const readRoles = async (h, cookie) => (await h.send('/agents/api/state', undefined, cookie)).status;
const retirement = async h => (await h.db.prepare('SELECT digest, invite, erasure_id FROM bs_retired ORDER BY digest').all()).results;

// Recreate the reviewed writer's table inventory with the native archive engine.
async function earlierArchive(h) {
  const priorPolicy = { ...policy, excludeTables: policy.excludeTables.filter(t => !['bs_settings', 'bs_team'].includes(t)) };
  const dir = await mkdtemp(join(tmpdir(), 'crank-business-archive-'));
  try {
    const path = join(dir, 'previous.rer');
    await exportArchive(await createPortability({ db: h.db, policy: priorPolicy }), path, []);
    return await readFile(path, 'utf8');
  } finally { await rm(dir, { recursive: true, force: true }); }
}

export async function businessArchiveFixture() {
  const source = await installation('source');
  try {
    await settings(source, 'source', 1, [admin, erased]);
    const adminSession = await accept(source, admin.email);
    await accept(source, erased.email);
    await settings(source, 'source', 2, [admin]);
    const operators = (await source.send('/auth/operators', undefined, source.owner)).value;
    await source.post('data/erase', { operator_id: operators.find(p => p.email === erased.email).id, confirm: 'ERASE' });
    assert.equal(await readRoles(source, source.owner), 200);
    assert.equal(await readRoles(source, adminSession), 200);
    const markers = await retirement(source);
    assert.equal(markers.length, 2);
    const legacy = await earlierArchive(source);
    const rows = legacy.trim().split('\n').flatMap(line => JSON.parse(line).items ?? []);
    assert.ok(rows.some(i => i.table === 'bs_settings' && i.row.owner_id === 'source-owner'));
    assert.ok(rows.some(i => i.table === 'bs_team' && i.row.business_role === 'admin' && i.row.state === 'active'));
    const current = await archive(source);
    const manifest = JSON.parse(current.split('\n', 1)[0]);
    for (const name of ['bs_settings', 'bs_team']) assert.ok(manifest.excludedTables.includes(name), name);
    return { current, legacy, markers };
  } finally { await source.close(); }
}

export async function businessArchiveJourney() {
  const { current, legacy, markers } = await businessArchiveFixture();
  for (const text of [current, legacy]) {
    const dest = await installation('destination');
    try {
      if (text === legacy) {
        const damaged = text.replaceAll('source-owner', 'other-owner');
        const refused = await dest.send('/api/crank/data/restore', { archive: damaged, confirm: 'RESTORE' }, dest.owner);
        assert.equal(refused.status, 400);
        assert.match(refused.text, /part_checksum/);
        assert.deepEqual(await retirement(dest), []);
      }
      await dest.post('data/restore', { archive: text, confirm: 'RESTORE' });
      assert.equal(await readRoles(dest, dest.owner), 403);
      assert.equal(await dest.db.prepare('SELECT owner_id FROM bs_settings').first(), null);
      assert.equal(await dest.db.prepare('SELECT business_id FROM bs_team').first(), null);
      assert.deepEqual(await retirement(dest), markers);
      const accepted = await settings(dest, 'destination', 1, [admin, erased]);
      assert.deepEqual(accepted.retired, [erased.email]);
      assert.equal(await readRoles(dest, dest.owner), 200);
      assert.equal(await readRoles(dest, await accept(dest, admin.email)), 200);
      assert.equal((await dest.db.prepare('SELECT owner_id FROM bs_settings').first()).owner_id, 'destination-owner');
    } finally { await dest.close(); }
  }
}
