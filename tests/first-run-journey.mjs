import assert from 'node:assert/strict';
import { harness } from './harness.mjs';
import { archive, inventory, rewritten } from './restore-journey.mjs';

const target = 'http://127.0.0.1:9';
const company = {
  name: 'Alder Bench Repair',
  about: 'Furniture repair & restoration',
  email: 'repairs+inquiry@example.test',
  phone: '+1 (503) 555-0100',
  website: 'https://alder.example.test/services',
  offers: [{ name: 'Chair repair' }, { name: 'Table refinishing' }],
  timeZone: 'America/Los_Angeles',
  locale: 'en-CA',
};
const expectedName = 'Chair repair inquiry triage';

export async function firstRunJourney() {
  const installed = await harness(target, { company });
  try {
    // Customers get service contact links and the owner gets one inert draft.
    {
      const home = await installed.send('/');
      assert.equal(home.status, 200);
      assert.match(home.text, /<h1>Alder Bench Repair<\/h1>/);
      assert.match(home.text, /Furniture repair &amp; restoration/);
      assert.match(home.text, /href="mailto:repairs%2Binquiry@example\.test\?subject=Inquiry%20about%20Table%20refinishing"/);
      assert.match(home.text, /href="tel:\+15035550100"/);
      assert.match(home.text, /href="https:\/\/alder\.example\.test\/services"/);
      assert.equal((await installed.send('/api/crank/workflows')).status, 401);
      const [{ id, name, status, published_version_id, owner_id }] = await installed.get('workflows');
      assert.equal(name, expectedName);
      assert.equal(status, 'draft');
      assert.equal(published_version_id, null);
      const owner = await installed.db.prepare('SELECT claim_id FROM oa_bootstrap').first();
      assert.equal(owner_id, owner.claim_id);
      assert.equal((await installed.get('workflows/' + id)).draft_versions.length, 1);
      assert.equal((await installed.get('audit')).filter(row => row.subject_id === id && row.action === 'workflow.create').length, 1);
    }

    // Inquiry previews preserve the requested service and default an omitted service.
    {
      const [{ id }] = await installed.get('workflows');
      const sample = { reference: 'REQ-015', summary: 'Loose joint', reply_to: 'customer@example.test' };
      for (const service of [undefined, 'Table refinishing']) {
        const result = await installed.post(`workflows/${id}/preview`, { sample: { input: { ...sample, service } } });
        const record = result.steps.find(step => step.path === 'follow_up');
        assert.deepEqual(record.output, { ...sample, service: service ?? 'Chair repair' });
      }
    }

    // Installation first-run bookkeeping stays out of a portable backup.
    {
      const saved = await archive(installed);
      assert.ok(!JSON.parse(saved.split('\n')[0]).tables.some(table => ['rer_first_run', 'rer_first_run_rows'].includes(table.name)));
      assert.ok(inventory(saved).some(row => JSON.parse(row).row.name === expectedName));
      const receiving = await harness(target);
      try {
        await receiving.post('data/restore', { archive: saved, confirm: 'RESTORE' });
        assert.deepEqual((await receiving.get('workflows')).map(row => row.name), [expectedName]);
      } finally { await receiving.close(); }
    }

    // Company initialization preserves the health probe during a database outage.
    {
      const { offers: _offers, ...companyWithoutServices } = company;
      const starting = await harness(target, { company: companyWithoutServices });
      try {
        const home = await starting.send('/');
        assert.match(home.text, /Furniture repair &amp; restoration/);
        assert.doesNotMatch(home.text, /<h2>Services<\/h2>/);
        assert.deepEqual((await starting.get('workflows')).map(workflow => workflow.name), ['Customer inquiry triage']);
        await starting.db.batch([
          starting.db.prepare('DROP TABLE oa_bootstrap'),
          starting.db.prepare('DROP TABLE crank_executor_tasks'),
        ]);
        const health = await starting.send('/health');
        assert.equal(health.status, 503);
        assert.deepEqual(health.value.dependencies, { DB: 'unavailable', executor_storage: 'unavailable' });
      } finally { await starting.close(); }
    }

    // The first company page declares the installed company locale.
    {
      const home = await installed.send('/');
      assert.match(home.text, /<html lang="en-CA"/);
    }

    // The hosted company page prevents proxy rewriting of its email links.
    {
      const home = await installed.send('/');
      assert.ok(home.headers.get('cache-control')?.split(/,\s*/).includes('no-transform'));
    }

    // First-run retries preserve the owner edit and the original draft history.
    {
      const [{ id }] = await installed.get('workflows');
      const edited = await installed.post(`workflows/${id}/draft`, { name: 'Custom inquiry triage' });
      const audit = await installed.get('audit');
      await installed.restart();
      const [workflow] = await installed.get('workflows');
      assert.equal(workflow.id, id);
      assert.equal(workflow.name, edited.name);
      assert.equal((await installed.get('workflows/' + id)).draft_versions.length, 2);
      assert.deepEqual(await installed.get('audit'), audit);
      assert.equal((await installed.get('workflows')).length, 1);
    }

    // A fresh configured installation can restore company data through the browser door.
    {
      const source = await harness(target);
      try {
        await source.post('workflows', { name: 'Existing dispatch', graph: { trigger: { type: 'manual' }, steps: [] } }, source.owner, 201);
        const saved = await archive(source);
        const receiving = await harness(target, { company });
        try {
          const [starter] = await receiving.get('workflows');
          const before = await receiving.get('workflows/' + starter.id);
          const audit = await receiving.get('audit');
          const invalid = await rewritten(saved, (table, row) => {
            if (table === 'crank_workflow_drafts') row.graph_digest = 'invalid';
          });
          const refused = await receiving.send('/api/crank/data/restore', { archive: invalid, confirm: 'RESTORE' }, receiving.owner);
          assert.equal(refused.status, 400);
          assert.match(refused.value.error, /staged_validation/);
          assert.deepEqual(await receiving.get('workflows/' + starter.id), before);
          assert.deepEqual(await receiving.get('audit'), audit);

          const restored = await receiving.send('/api/crank/data/restore', { archive: saved, confirm: 'RESTORE' }, receiving.owner);
          assert.equal(restored.status, 200, JSON.stringify(restored.value));
          await receiving.restart();
          assert.deepEqual((await receiving.get('workflows')).map(row => row.name), ['Existing dispatch']);
          assert.equal(await receiving.db.prepare('SELECT id FROM crank_workflow_drafts WHERE workflow_id=?').bind(starter.id).first(), null);
          assert.ok(!(await receiving.get('audit')).some(row => row.subject_id === starter.id));
        } finally { await receiving.close(); }
      } finally { await source.close(); }
    }

    // Browser restore preserves an edited starter even if the three row counts still match.
    {
      const source = await harness(target);
      try {
        const saved = await archive(source);
        const receiving = await harness(target, { company });
        try {
          const [starter] = await receiving.get('workflows');
          await receiving.db.prepare('UPDATE crank_workflows SET name=? WHERE id=?').bind('Owner routing rules', starter.id).run();
          const before = await receiving.get('workflows/' + starter.id);
          const audit = await receiving.get('audit');
          const refused = await receiving.send('/api/crank/data/restore', { archive: saved, confirm: 'RESTORE' }, receiving.owner);
          assert.equal(refused.status, 409);
          assert.equal(refused.value.error, 'target_not_empty:crank_workflows');
          assert.deepEqual(await receiving.get('workflows/' + starter.id), before);
          assert.deepEqual(await receiving.get('audit'), audit);
        } finally { await receiving.close(); }
      } finally { await source.close(); }
    }
  } finally { await installed.close(); }
}
