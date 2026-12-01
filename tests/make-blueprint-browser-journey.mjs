import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const file = new URL('./fixtures/harbour-fulfilment.blueprint.json', import.meta.url);
const name = 'harbour-fulfilment.blueprint.json';

export async function makeBlueprintBrowserJourney({ page, origin, send, shot }) {
  const original = await readFile(file);
  const blueprint = JSON.parse(original);
  const blocked = structuredClone(blueprint);
  blocked.flow[1].mapper.data = '{{1.data}}';
  blocked.flow[4].filter = { name: 'Order filter', conditions: [] };

  const upload = async bytes => {
    await page.goto(origin + '/app/import');
    assert.equal(await page.getByRole('heading', { name: 'Move from n8n' }).count(), 1);
    await page.getByLabel('Make blueprint JSON').setInputFiles({ name, mimeType: 'application/json', buffer: bytes });
    await page.getByRole('button', { name: 'Upload and plan Make import' }).click();
    await page.getByRole('heading', { name: 'Review before importing' }).waitFor();
  };
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 1000 });
    await upload(Buffer.from(JSON.stringify(blocked)));
    assert.equal(await page.getByRole('button', { name: 'Approve this plan' }).count(), 0);
    assert.equal(await page.getByText(/uses a Make expression/).count(), 1);
    assert.equal(await page.getByText(/filter needs manual conversion/).count(), 1);
    await shot(width, 'make-manual-conversions');
    await page.getByRole('button', { name: 'Cancel plan' }).click();
    await page.waitForURL('**/app/import');

    await upload(original);
    assert.equal(await page.getByText(/Supported JSON POST to https:\/\/ops-receiver\.example\/orders\/intake/).count(), 1);
    await shot(width, 'make-review');
    await page.getByRole('button', { name: 'Approve this plan' }).click();
    await page.getByText(/1 native drafts verified/).waitFor();
    const workflow = (await send('workflows')).find(workflow => workflow.name === blueprint.name);
    assert.equal(workflow?.status, 'draft');
    const detail = await send('workflows/' + workflow.id);
    assert.deepEqual(detail.versions, []);
    assert.deepEqual(detail.hooks, []);

    await page.getByRole('link', { name: 'Back to move in' }).click();
    const history = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Make import history' }) });
    await history.getByRole('button', { name: 'Undo unused import' }).click();
    await page.waitForURL('**/app/import');
    assert.equal((await send('workflows')).some(workflow => workflow.id === detail.id), false);
  }
  console.log('MIG-003 Make blueprint: browser upload, manual conversion, inactive apply and undo passed at 1440 and 390');
}
