import assert from 'node:assert/strict';
import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {chromium, expect} from '@playwright/test';
import {customBrowserRuntime} from './custom-browser-runtime.mjs';

const evidence = process.env.CRANK_EVIDENCE;
assert.ok(evidence, 'Set CRANK_EVIDENCE');
await mkdir(evidence, {recursive: true});

const executablePath = process.env.CRANK_CHROMIUM_EXECUTABLE;
const browser = await chromium.launch({headless: true, executablePath, args: ['--no-sandbox']});
let runtime;
try {
  const outbound = [];
  runtime = await customBrowserRuntime(request => {
    outbound.push(new URL(request.url).hostname);
    return new Response(null, {status: 503});
  });
  const {h, origin} = runtime;
  const context = await browser.newContext();
  const [name, ...value] = h.owner.split('=');
  await context.addCookies([{name, value: value.join('='), url: origin}]);
  const page = await context.newPage();
  await page.goto(origin + '/setup');
  await page.getByRole('checkbox').check();
  await page.getByRole('button', {name: 'Finish setup'}).click();
  await page.waitForURL(url => url.pathname !== '/setup');

  const catalog = page.getByRole('region', {name: 'Connector catalog'});
  const searchbox = catalog.getByRole('searchbox', {name: 'Search by app or business action'});
  const search = async query => {
    await searchbox.fill(query);
    await searchbox.press('Enter');
    await page.waitForURL(url => url.searchParams.get('q') === query);
  };
  for (const width of [1440, 390]) {
    await page.setViewportSize({width, height: 1000});
    await page.goto(origin + '/app/connections');
    await expect(page.getByRole('heading', {name: 'No connections yet'})).toBeVisible();

    await search('sLaCk');
    await expect(catalog.getByText('New message posted to a channel', {exact: true})).toBeVisible();
    await expect(catalog.getByText('find user by email', {exact: true})).toBeVisible();
    await expect(catalog.getByText('Send channel message', {exact: true})).toBeVisible();
    await expect(catalog.getByText('Slack Web API', {exact: true})).toBeVisible();
    await expect(catalog.getByText('Slack tier rate limits; Retry-After honored')).toBeVisible();

    await search('post message to channel');
    await expect(catalog.getByText('Send channel message', {exact: true})).toBeVisible();
    await expect(catalog.getByText('chat:write', {exact: true})).toBeVisible();
    await expect(catalog.getByText('find user by email', {exact: true})).toHaveCount(0);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'Slack action details fit the viewport');
    await page.screenshot({path: join(evidence, `${width}-slack-action.png`)});

    const sheets = catalog.locator('details').filter({has: page.locator('summary').filter({hasText: /^Google Sheets$/})});
    const appendRow = sheets.getByRole('listitem').filter({hasText: 'Append row'});
    await search('Google Sheets');
    await expect(sheets.getByText('New row', {exact: true})).toBeVisible();
    await expect(sheets.getByText('Updated row', {exact: true})).toBeVisible();
    await expect(sheets.getByText('https://www.googleapis.com/auth/spreadsheets.readonly', {exact: true})).toBeVisible();
    await expect(sheets.getByText('One selected range, up to 1,000 data rows', {exact: true})).toBeVisible();
    await expect(appendRow.getByText('Unavailable', {exact: true})).toBeVisible();

    await search('Add row to Google Sheets');
    await expect(appendRow.getByText('Unavailable', {exact: true})).toBeVisible();
    await expect(sheets.getByText('New row', {exact: true})).toHaveCount(0);
    await expect(catalog.getByRole('link', {name: 'Review a custom connector'})).toHaveAttribute('href', '#custom-connectors');
    await expect(catalog.getByText('Send channel message', {exact: true})).toHaveCount(0);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'Connections fits the viewport');
    await page.screenshot({path: join(evidence, `${width}-sheets-unavailable.png`)});
  }
  await search('<script>unknown connector</script>');
  await expect(searchbox).toHaveValue('<script>unknown connector</script>');
  await expect(catalog.getByText('No connectors or operations match your search.')).toBeVisible();
  await catalog.getByRole('link', {name: 'Review a custom connector'}).click();
  await expect(page).toHaveURL(/#custom-connectors$/);
  await expect(page.locator('#custom-connectors').getByRole('heading', {name: 'Custom connectors'})).toBeVisible();
  await catalog.getByRole('link', {name: 'Clear search'}).click();
  await expect(searchbox).toHaveValue('');
  assert.deepEqual(await h.get('connections'), []);
  assert.deepEqual(outbound, [], 'Browsing the catalog sends no provider requests');
} finally {
  await browser.close();
  await runtime?.close();
}
console.log('Connector catalog search, scopes and limits, and unavailable Sheets row append passed at 1440 and 390');
