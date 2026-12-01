import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium, expect } from '@playwright/test';
import { customBrowserRuntime } from './custom-browser-runtime.mjs';
import { harness } from './harness.mjs';
import { archive, inventory } from './restore-journey.mjs';

const evidence = process.env.CRANK_EVIDENCE;
assert.ok(evidence, 'Set CRANK_EVIDENCE');
await mkdir(evidence, { recursive: true });
let outbound = 0;
const runtime = await customBrowserRuntime(() => { outbound++; return new Response(null, { status: 503 }); });
const { h, origin } = runtime;
let browser, receiving;
try {
  const executablePath = process.env.CRANK_CHROMIUM;
  browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}), args: ['--no-sandbox', '--use-mock-keychain', '--password-store=basic'] });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const [name, ...value] = h.owner.split('=');
  await context.addCookies([{ name, value: value.join('='), url: origin }]);
  const page = await context.newPage();
  await page.goto(origin + '/setup');
  await page.getByRole('checkbox').check();
  await page.getByRole('button', { name: 'Finish setup', exact: true }).click();

  await page.goto(origin + '/app');
  await page.getByRole('link', { name: 'Browse starter recipes' }).click();
  await expect(page.getByRole('heading', { name: 'Starter recipes' })).toBeVisible();
  await page.getByRole('link', { name: 'Release 1.0.0', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Release 1.0.0 preview' })).toBeVisible();
  const sample = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Synthetic sample', exact: true }) });
  const olderOutput = { reference_code: 'ORDER KY 1042' };
  assert.deepEqual(JSON.parse(await sample.locator('pre').last().innerText()), olderOutput);
  const olderDigest = await sample.locator('input[name=digest]').inputValue();
  const olderSelection = { release: '1.0.0', digest: olderDigest };

  await page.getByRole('link', { name: 'Release 1.1.0', exact: true }).click();
  const preview = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Release 1.1.0 preview' }) });
  await expect(preview).toContainText('No connections required.');
  await expect(preview.locator('li')).toHaveText(['Trim extra spaces', 'Convert to uppercase', 'Replace spaces with hyphens', 'Return the normalized code']);
  const input = { reference: '  order  ky  1042  ' }, output = { reference_code: 'ORDER-KY-1042' };
  assert.deepEqual(JSON.parse(await sample.locator('pre').first().innerText()), input);
  assert.deepEqual(JSON.parse(await sample.locator('pre').last().innerText()), output);
  assert.deepEqual(await h.get('workflows'), [], 'browsing releases creates no workflows');
  const stale = await page.request.post(origin + '/app/workflow-recipes', { headers: { origin }, form: { release: '1.1.0', digest: olderDigest } });
  assert.equal(stale.status(), 409, 'installation requires the digest for the chosen release');
  await h.post('workflows', { starter_recipe: { release: '1.1.0', digest: await sample.locator('input[name=digest]').inputValue() } }, '', 401);
  await h.post('workflows', { starter_recipe: olderSelection, environment: 'Invalid environment' }, h.owner, 400);
  assert.deepEqual(await h.get('workflows'), [], 'refused installs create no workflows');

  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 1000 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), `recipe preview fits at ${width}`);
    await page.screenshot({ path: join(evidence, `${width}-recipe-preview.png`), fullPage: true });
  }
  await page.getByRole('button', { name: 'Create draft from recipe' }).click();
  await expect(page).toHaveURL(/\/app\/workflows\/[^/?]+\?step=trigger&tab=test$/);
  const workflowId = new URL(page.url()).pathname.split('/').at(-1);
  await expect(page.getByRole('heading', { name: 'Normalize a reference code', exact: true })).toBeVisible();
  await expect(page.getByText('Starter recipe release 1.1.0.', { exact: true })).toBeVisible();
  await expect(page.getByText('Selected: synthetic recipe sample', { exact: true })).toBeVisible();
  const samples = await h.get(`workflows/${workflowId}/samples`);
  assert.deepEqual(samples.samples.map(s => [s.selected, s.payload]), [[true, { input }]]);
  assert.equal((await h.get(`workflows/${workflowId}`)).status, 'draft');
  await h.post(`workflows/${workflowId}/test`, { sample_id: samples.samples[0].id, draft_digest: '0'.repeat(64) }, h.owner, 409);
  assert.deepEqual((await h.get('workflow-runs')).runs, [], 'a stale draft preview starts no test');

  await page.getByRole('button', { name: 'Run recipe sample' }).click();
  await expect(page).toHaveURL(/\/app\/workflow-runs\/[^/?]+$/);
  await expect(page.getByText('Test · Success', { exact: true })).toBeVisible();
  const result = page.locator('.timeline-item').filter({ hasText: 'Return the normalized code' });
  await result.getByText('Input and output', { exact: true }).click();
  assert.deepEqual(JSON.parse(await result.locator('pre').last().innerText()), output);
  await page.screenshot({ path: join(evidence, '390-recipe-test.png'), fullPage: true });

  const runId = new URL(page.url()).pathname.split('/').at(-1);
  const run = await h.get(`workflow-runs/${runId}`);
  assert.equal(run.mode, 'test');
  assert.equal(run.status, 'succeeded');
  assert.deepEqual(Object.fromEntries(run.steps.map(step => [step.step_id, step.status])), {
    trim: 'succeeded', uppercase: 'succeeded', hyphenate: 'succeeded', output: 'succeeded',
  });
  assert.deepEqual(run.steps.find(step => step.step_id === 'output').output, output);
  const workflow = await h.get(`workflows/${workflowId}`);
  assert.equal(workflow.status, 'draft');
  assert.equal(workflow.published_version_id, null);
  assert.deepEqual(workflow.versions, []);
  assert.deepEqual(workflow.hooks, []);
  await page.goto(origin + '/app');
  await expect(page.locator('.list-row').filter({ hasText: 'Normalize a reference code' })).toContainText('Draft');

  await page.getByRole('link', { name: 'Browse starter recipes' }).click();
  await page.getByRole('link', { name: 'Release 1.0.0', exact: true }).click();
  await page.getByRole('button', { name: 'Create draft from recipe' }).click();
  await expect(page.getByText('Starter recipe release 1.0.0.', { exact: true })).toBeVisible();
  const olderId = new URL(page.url()).pathname.split('/').at(-1);
  assert.notEqual(olderId, workflowId);
  await page.getByRole('button', { name: 'Run recipe sample' }).click();
  await expect(page.getByText('Test · Success', { exact: true })).toBeVisible();
  const olderRun = await h.get(`workflow-runs/${new URL(page.url()).pathname.split('/').at(-1)}`);
  assert.deepEqual(olderRun.steps.map(step => step.step_id).sort(), ['output', 'trim', 'uppercase']);
  assert.deepEqual(olderRun.steps.find(step => step.step_id === 'output').output, olderOutput);
  assert.equal((await h.get(`workflows/${olderId}`)).published_version_id, null);
  const sandbox = await h.post('workflows', { starter_recipe: olderSelection, environment: 'sandbox' }, h.owner, 201);
  assert.equal((await h.get(`workflows/${sandbox.id}`)).environment, 'sandbox');

  const exported = await archive(h);
  const original = inventory(exported);
  const creation = original.map(JSON.parse).find(({ table, row }) => table === 'crank_audit' && row.action === 'workflow.create' && row.subject_id === workflowId);
  const recipeAudit = JSON.parse(creation.row.detail_json);
  assert.equal(recipeAudit.recipe_release, 'starter-recipe:normalize-reference-code@1.1.0');
  assert.match(recipeAudit.recipe_digest, /^[a-f0-9]{64}$/);
  receiving = await harness('http://127.0.0.1:9');
  await receiving.get(`workflows/${workflowId}`, receiving.owner, 404);
  await receiving.post('data/restore', { archive: exported, confirm: 'RESTORE' });
  await receiving.get(`workflows/${workflowId}`, h.owner, 401);
  const reexported = inventory(await archive(receiving));
  const added = reexported.filter(row => !original.includes(row));
  assert.deepEqual(added.map(row => [JSON.parse(row).table, JSON.parse(row).row.action]), [['crank_audit', 'data.restore']]);
  assert.deepEqual(reexported.filter(row => row !== added[0]), original, 'every exported recipe-draft record and field survives restore');
  await receiving.tick();
  const restored = await receiving.get(`workflows/${workflowId}`);
  assert.equal(restored.description, workflow.description);
  assert.deepEqual(restored.draft, workflow.draft);
  assert.equal(restored.status, 'draft');
  assert.equal(restored.published_version_id, null);
  const restoredSamples = await receiving.get(`workflows/${workflowId}/samples`);
  assert.deepEqual(restoredSamples.samples.find(s => s.id === samples.samples[0].id), { ...samples.samples[0], selected: false });
  assert.equal((await receiving.get(`workflow-runs/${runId}`)).mode, 'test');
  await receiving.post(`workflows/${workflowId}/test`, { sample_id: samples.samples[0].id }, receiving.owner, 409);
  assert.equal(outbound, 0, 'starter installation and testing require no external requests');
  console.log('Starter recipe releases, synthetic draft test and inactive restore passed');
} finally {
  await browser?.close();
  await receiving?.close();
  await runtime.close();
}
