import assert from 'node:assert/strict';
import { chromium, expect } from '@playwright/test';
import { customBrowserRuntime } from './custom-browser-runtime.mjs';
import { harness } from './harness.mjs';

const clock = '2026-10-30T12:00:00.000Z';
const friday = '2026-10-30T13:00:00.000Z';
const monday = '2026-11-02T14:00:00.000Z';
const tuesday = '2026-11-03T14:00:00.000Z';
const zone = 'America/New_York';
const runtime = await customBrowserRuntime(undefined, { clock });
const { h } = runtime;
let browser;
try {
  browser = await chromium.launch({ headless: true, ...(process.env.CRANK_CHROMIUM ? { executablePath: process.env.CRANK_CHROMIUM } : {}) });
  const ownerContext = await browser.newContext({ timezoneId: 'America/Los_Angeles' });
  const [name, value] = h.owner.split('=');
  await ownerContext.addCookies([{ name, value, url: h.origin }]);
  const ownerPage = await ownerContext.newPage();
  await ownerPage.goto(h.origin + '/setup');
  await ownerPage.getByRole('checkbox').check();
  await ownerPage.getByRole('button', { name: 'Finish setup', exact: true }).click();
  const create = ownerPage.locator('form[action="/app/workflows/create"]');
  await create.getByLabel('Workflow name', { exact: true }).fill('Weekday stock report');
  await create.getByRole('button', { name: 'Create manual workflow', exact: true }).click();
  await ownerPage.waitForURL(/\/app\/workflows\/[^/?]+\?step=trigger$/);
  const base = new URL(ownerPage.url()).pathname;
  const workflowId = base.split('/').at(-1);
  const workflow = `workflows/${workflowId}`;
  const getRuns = async () => {
    const response = await ownerContext.request.get(`${h.origin}/api/crank/workflow-runs?workflow=${workflowId}`);
    assert.equal(response.status(), 200);
    return (await response.json()).runs.filter(run => run.trigger_kind === 'schedule');
  };

  const estimate = ownerPage.locator('details').filter({ has: ownerPage.locator('input[name="path"][value$="/estimate"]') }).first();
  const publish = async () => {
    await estimate.locator(':scope > summary').click();
    for (const kind of ['orchestration', 'connectors', 'models', 'executors']) {
      await estimate.locator(`[name="estimate_${kind}_usd_per_run"]`).fill('0');
      await estimate.locator(`[name="estimate_${kind}_assumption"]`).fill('Local run, no external work');
    }
    await estimate.getByRole('button', { name: 'Save owner estimate' }).click();
    await ownerPage.waitForURL(h.origin + base);
    await ownerPage.getByRole('button', { name: 'Publish', exact: true }).click();
    await expect(ownerPage.getByRole('button', { name: 'Published', exact: true })).toBeDisabled();
  };
  await publish();
  const manualVersion = (await h.get(workflow)).published_version_id;

  const other = await h.post('workflows', { name: 'Other report', graph: { trigger: { type: 'manual' }, steps: [] } }, h.owner, 201);
  const email = 'synthetic-schedule-builder@example.test';
  assert.equal((await h.send('/auth/invite', { email, displayName: 'Schedule builder', role: 'member' }, h.owner)).status, 202);
  const operators = (await h.send('/auth/operators', undefined, h.owner)).value;
  const builder = operators.find(operator => operator.email === email);
  const grant = role => h.post(`team/${builder.id}`, { role, workflow_ids: [workflowId], connection_ids: [] });
  const builderContext = await browser.newContext({ viewport: { width: 390, height: 900 }, timezoneId: 'America/Los_Angeles' });
  const page = await builderContext.newPage();
  await page.goto(new URL(runtime.mailLink(), h.origin).href);
  await page.getByRole('button', { name: 'Confirm', exact: true }).click();
  await grant('builder');
  await page.goto(`${h.origin}${base}?step=trigger`);

  const directPreview = (context, id, draftDigest) => context.request.post(`${h.origin}/app/workflows/${id}/edit`, {
    form: { operation: 'schedule', intent: 'preview', schedule_mode: 'interval', every_minutes: '20', timezone: zone, draft_digest: draftDigest },
    headers: { origin: h.origin }, maxRedirects: 0,
  });
  assert.equal((await directPreview(builderContext, other.id, other.draft_digest)).status(), 403);
  const signedOut = await browser.newContext();
  try {
    const response = await directPreview(signedOut, workflowId, (await h.get(workflow)).draft_digest);
    assert.equal(response.status(), 303);
    assert.match(response.headers().location, /^\/signin\?/);
  } finally { await signedOut.close(); }

  const panel = page.locator('.inspector-block').filter({ has: page.getByRole('heading', { name: 'Schedule settings' }) });
  const details = caption => panel.locator('details').filter({ has: page.getByText(caption, { exact: true }) });
  const interval = details('Interval');
  const weekdays = details('Weekdays (Monday to Friday)');
  const submit = async (form, button, status) => {
    const response = page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === `${base}/edit`);
    await form.getByRole('button', { name: button, exact: true }).click();
    assert.equal((await response).status(), status);
  };
  await interval.getByText('Interval', { exact: true }).click();
  await interval.getByLabel('Minutes between runs').fill('20');
  await interval.getByLabel('Timezone').fill('Invalid/Timezone');
  await submit(interval, 'Preview next run', 422);
  await expect(interval.getByLabel('Timezone')).toHaveAttribute('aria-invalid', 'true');
  await expect(interval.getByLabel('Minutes between runs')).toHaveValue('20');
  await expect(page.getByRole('alert').getByRole('link', { name: 'Review schedule settings' })).toHaveAttribute('href', '#schedule-settings');
  await interval.getByLabel('Timezone').fill(zone);
  await submit(interval, 'Preview next run', 200);
  await expect(interval.getByRole('status')).toContainText('8:20 AM UTC-04:00 · America/New_York');
  await expect(page.getByRole('alert')).toHaveCount(0);
  assert.equal((await h.get(workflow)).draft.trigger.type, 'manual');
  await submit(interval, 'Save schedule', 303);
  await page.waitForURL(`${h.origin}${base}?step=trigger`);
  const savedInterval = await h.get(workflow);
  assert.deepEqual(savedInterval.draft.trigger, { type: 'schedule', timezone: zone, every_minutes: 20 });
  await expect(panel).toContainText('Next draft run');

  await weekdays.getByText('Weekdays (Monday to Friday)', { exact: true }).click();
  await weekdays.getByLabel('Local run time').fill('09:00');
  await weekdays.getByLabel('Timezone').fill(zone);
  await submit(weekdays, 'Preview next run', 200);
  await expect(weekdays.getByRole('status')).toContainText('Fri, Oct 30 2026 at 9:00 AM UTC-04:00 · America/New_York');
  assert.equal((await h.get(workflow)).draft_digest, savedInterval.draft_digest);
  assert.equal((await h.get(`${workflow}/trigger`)).schedule, null);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true);

  await grant('viewer');
  await submit(weekdays, 'Save schedule', 403);
  assert.equal((await h.get(workflow)).draft_digest, savedInterval.draft_digest);
  await grant('builder');
  await page.goto(`${h.origin}${base}?step=trigger`);
  await weekdays.getByText('Weekdays (Monday to Friday)', { exact: true }).click();
  await submit(weekdays, 'Preview next run', 200);
  const updated = await h.post(`${workflow}/draft`, { graph: {
    ...savedInterval.draft, trigger: { ...savedInterval.draft.trigger, missed: 'skip', overlap: 'skip' },
  } });
  await submit(weekdays, 'Save schedule', 409);
  assert.equal((await h.get(workflow)).draft_digest, updated.draft_digest);

  await page.goto(`${h.origin}${base}?step=trigger`);
  await weekdays.getByText('Weekdays (Monday to Friday)', { exact: true }).click();
  await submit(weekdays, 'Save schedule', 303);
  await page.waitForURL(`${h.origin}${base}?step=trigger`);
  assert.deepEqual((await h.get(workflow)).draft.trigger, {
    type: 'schedule', timezone: zone, at: '09:00', days: ['mon', 'tue', 'wed', 'thu', 'fri'], missed: 'skip', overlap: 'skip',
  });
  const addStep = page.locator('.native-add');
  await addStep.locator('summary').click();
  await submit(addStep, 'Add step', 303);
  await expect(page.getByRole('button', { name: 'Save step', exact: true })).toBeVisible();
  assert.deepEqual((await h.get(workflow)).draft.steps.map(step => step.type), ['map']);
  assert.equal((await h.get(`workflows/${other.id}`)).draft.trigger.type, 'manual');
  await h.tick(Date.parse(friday));
  assert.deepEqual(await getRuns(), [], 'saving the draft does not arm Cron');

  await ownerPage.reload();
  const manualRunMenu = ownerPage.locator('.run-menu > summary');
  await expect(manualRunMenu).toHaveText('Run now');
  await manualRunMenu.click();
  await ownerPage.getByRole('button', { name: 'Start run', exact: true }).click();
  await ownerPage.waitForURL(/\/app\/workflow-runs\/[^/]+$/);
  const manualRuns = (await h.get(`workflow-runs?workflow=${workflowId}`)).runs;
  assert.deepEqual(manualRuns.map(run => [run.trigger_kind, run.version_id, run.status]), [['manual', manualVersion, 'succeeded']]);
  await ownerPage.goto(`${h.origin}${base}?step=trigger`);
  await publish();
  await expect(manualRunMenu).toHaveCount(0);
  assert.equal((await h.get(`${workflow}/trigger`)).schedule.next_due_at, friday);

  const tick = instant => h.tick(Date.parse(instant));
  await tick('2026-10-30T12:59:00.000Z');
  assert.deepEqual(await getRuns(), []);
  await tick(friday);
  await tick('2026-10-31T13:00:00.000Z');
  await tick('2026-11-01T14:00:00.000Z');
  assert.equal((await getRuns()).length, 1, 'the weekend does not start runs');

  await h.restart({ clock: '2026-11-02T13:00:00.000Z' });
  await tick(friday);
  await tick('2026-11-02T13:00:00.000Z');
  assert.equal((await getRuns()).length, 1, 'the old UTC time is too early after DST');
  await Promise.all([tick(monday), tick(monday)]);
  await h.restart();
  await tick(monday);
  await tick(tuesday);
  const runs = (await getRuns()).sort((a, b) => a.source_time.localeCompare(b.source_time));
  assert.deepEqual(runs.map(run => run.source_time), [friday, monday, tuesday]);
  assert.ok(runs.every(run => run.status === 'succeeded' && run.trigger_kind === 'schedule'));
  assert.equal(new Set(runs.map(run => run.source_id)).size, 3);
  const occurrences = (await h.get(`${workflow}/trigger`)).occurrences;
  assert.deepEqual(occurrences.map(row => [row.planned_at, row.admitted_at, row.run_id]),
    runs.toReversed().map(run => [run.source_time, run.source_time, run.id]));
  const localTimes = [];
  for (const run of runs) {
    const detail = await h.get(`workflow-runs/${run.id}`);
    localTimes.push(detail.trigger.local_time);
    assert.deepEqual(detail.steps.map(step => step.status), ['succeeded']);
  }
  assert.deepEqual(localTimes, ['2026-10-30T09:00:00-04:00', '2026-11-02T09:00:00-05:00', '2026-11-03T09:00:00-05:00']);

  const archive = await h.send('/api/crank/data/export', {}, h.owner);
  assert.equal(archive.status, 200);
  const restored = await harness('http://127.0.0.1:9', { clock: '2026-11-04T13:00:00.000Z' });
  try {
    await restored.post('data/restore', { archive: archive.text, confirm: 'RESTORE' });
    const original = await h.get(workflow), received = await restored.get(workflow);
    assert.equal(received.status, 'paused');
    assert.deepEqual(received.draft, original.draft);
    assert.deepEqual((await restored.get(`${workflow}/versions/2`)).graph, (await h.get(`${workflow}/versions/2`)).graph);
    await restored.tick(Date.parse('2026-11-04T14:00:00.000Z'));
    assert.equal((await restored.get(`workflow-runs?workflow=${workflowId}`)).runs.length, runs.length + manualRuns.length);
  } finally { await restored.close(); }

  // Resume after a winter outage under the chosen skip policy and cross spring DST.
  const springFriday = '2027-03-12T14:00:00.000Z', springMonday = '2027-03-15T13:00:00.000Z';
  await h.restart({ clock: springFriday });
  await tick(springFriday);
  await tick('2027-03-13T14:00:00.000Z');
  await tick('2027-03-14T13:00:00.000Z');
  await h.restart({ clock: springMonday });
  await tick(springMonday);
  await tick('2027-03-15T14:00:00.000Z');
  assert.equal((await h.send('/auth/magic-link', { email: 'owner@example.test', returnTo: '/app' })).status, 202);
  await ownerPage.goto(new URL(runtime.mailLink(), h.origin).href);
  await ownerPage.getByRole('button', { name: 'Confirm', exact: true }).click();
  const springRuns = (await getRuns()).filter(run => run.source_time > tuesday).sort((a, b) => a.source_time.localeCompare(b.source_time));
  assert.deepEqual(springRuns.map(run => [run.source_time, run.status]), [[springFriday, 'succeeded'], [springMonday, 'succeeded']]);
  console.log('Schedule editor PASS: scoped preview and save, live manual run before publication, one 9 a.m. run per weekday across DST and restart, and inactive archive restore.');
} finally {
  await browser?.close();
  await runtime.close();
}
