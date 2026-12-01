import assert from 'node:assert/strict';
import { chromium, expect } from '@playwright/test';
import { customBrowserRuntime } from './custom-browser-runtime.mjs';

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
  const getRuns = async () => (await h.get(`workflow-runs?workflow=${workflowId}`)).runs;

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
  await page.goto(ownerPage.url());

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
  await interval.getByLabel('Timezone').fill(zone);
  await submit(interval, 'Preview next run', 200);
  await expect(interval.getByRole('status')).toContainText('8:20 AM UTC-04:00 · America/New_York');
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
  await submit(weekdays, 'Save schedule', 303);
  await page.waitForURL(`${h.origin}${base}?step=trigger`);
  await expect(page.getByText('Add step', { exact: true }).first()).toBeVisible();
  assert.deepEqual((await h.get(workflow)).draft.trigger, {
    type: 'schedule', timezone: zone, at: '09:00', days: ['mon', 'tue', 'wed', 'thu', 'fri'],
  });
  assert.equal((await h.get(`workflows/${other.id}`)).draft.trigger.type, 'manual');
  await h.tick(Date.parse(friday));
  assert.deepEqual(await getRuns(), [], 'saving the draft does not arm Cron');

  await ownerPage.reload();
  const estimate = ownerPage.locator('details').filter({ has: ownerPage.locator('input[name="path"][value$="/estimate"]') }).first();
  await estimate.locator(':scope > summary').click();
  for (const kind of ['orchestration', 'connectors', 'models', 'executors']) {
    await estimate.locator(`[name="estimate_${kind}_usd_per_run"]`).fill('0');
    await estimate.locator(`[name="estimate_${kind}_assumption"]`).fill('Local run, no external work');
  }
  await estimate.getByRole('button', { name: 'Save owner estimate' }).click();
  await ownerPage.waitForURL(h.origin + base);
  await ownerPage.getByRole('button', { name: 'Publish', exact: true }).click();
  await expect(ownerPage.getByRole('button', { name: 'Published', exact: true })).toBeDisabled();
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
  for (const run of runs) localTimes.push((await h.get(`workflow-runs/${run.id}`)).trigger.local_time);
  assert.deepEqual(localTimes, ['2026-10-30T09:00:00-04:00', '2026-11-02T09:00:00-05:00', '2026-11-03T09:00:00-05:00']);
  console.log('Schedule editor PASS: scoped builder preview and save, explicit publish, one 9 a.m. run per weekday across DST and restart.');
} finally {
  await browser?.close();
  await runtime.close();
}
