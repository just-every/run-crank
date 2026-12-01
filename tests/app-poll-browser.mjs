/** App polling journeys through the installed UI's public doors. */
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {readFile,mkdir} from 'node:fs/promises';
import {resolve,extname,join} from 'node:path';
import {chromium,expect} from '@playwright/test';
import {crmPollJourney,subscriptionPollJourney,comparisonPollJourney} from './app-poll-journey.mjs';
import {sheetPollJourney} from './sheet-poll-journey.mjs';
import {appHistoryJourney} from './app-history-journey.mjs';
import {appSubjectJourney,appSubjectConcurrencyJourney} from './app-subject-journey.mjs';
import {appRetentionJourney} from './app-retention-journey.mjs';
import {tablePollJourney} from './table-poll-journey.mjs';
import {commercePollJourney} from './commerce-poll-journey.mjs';
import {accountingPollJourney} from './accounting-poll-journey.mjs';
import {harness} from './harness.mjs';
import {archive} from './restore-journey.mjs';
import {connection,fakeEdge,fakeSecret,jsonResponse,publish,runs,settled,until} from './kit.mjs';
const evidence=process.env.CRANK_EVIDENCE;
assert.ok(evidence,'Set CRANK_EVIDENCE');await mkdir(evidence,{recursive:true});
const browser=await chromium.launch({headless:true,...(process.env.CRANK_CHROMIUM?{executablePath:process.env.CRANK_CHROMIUM}:{}),args:['--use-mock-keychain','--password-store=basic',...(process.env.CRANK_CHROMIUM?['--no-sandbox']:[])]});
let server,context,page,active;
const types={'.css':'text/css','.js':'text/javascript','.svg':'image/svg+xml','.woff2':'font/woff2','.png':'image/png'};
async function attach(h,width) {
 if(active===h)return;
 await context?.close();if(server){server.closeAllConnections();await new Promise(done=>server.close(done))}
 active=h;
 server=createServer(async(req,res)=>{try{
  const pathname=new URL(req.url,h.origin).pathname;
  if(types[extname(pathname)])for(const root of ['public','dist/client']){
   const dir=resolve(root),file=resolve(dir,'.'+decodeURIComponent(pathname));if(!file.startsWith(dir+'/'))continue;
   const bytes=await readFile(file).catch(()=>null);if(bytes){res.writeHead(200,{'content-type':types[extname(pathname)]});res.end(bytes);return}
  }
  const chunks=[];for await(const chunk of req)chunks.push(chunk);
  const headers={...req.headers};delete headers['content-length'];
  const response=await h.mf.dispatchFetch(h.origin+req.url,{method:req.method,headers,redirect:'manual',...(!['GET','HEAD'].includes(req.method)?{body:Buffer.concat(chunks)}:{})});
  res.writeHead(response.status,Object.fromEntries(response.headers));res.end(Buffer.from(await response.arrayBuffer()));
 }catch{res.writeHead(503);res.end('Browser transport failed')}});
 await new Promise(done=>server.listen(Number(new URL(h.origin).port),'127.0.0.1',done));
 context=await browser.newContext({viewport:{width,height:1000}});
 const [name,...value]=h.owner.split('=');await context.addCookies([{name,value:value.join('='),url:h.origin}]);page=await context.newPage();
 await page.goto(h.origin+'/setup');
 if(new URL(page.url()).pathname==='/setup'){await page.getByRole('checkbox').check();await page.getByRole('button',{name:'Finish setup',exact:true}).click()}
}
async function shot(width,state) {
 await page.screenshot({path:join(evidence,`${width}-${state}.png`),fullPage:true});
 assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),`${width} ${state} overflow`);
 const search=page.getByRole('link',{name:'Search runs',exact:true});await search.focus();await expect(page.locator('#search-tooltip')).toBeVisible();await page.locator('h1').click();await search.hover();await page.waitForTimeout(350);await expect(page.locator('#search-tooltip')).toBeVisible();
}

async function jsonPollScreens(width, backfill) {
 const edge = fakeEdge();
 const host = 'supplier-records.example';
 const url = `https://${host}/orders`;
 const row = (ref, status) => ({data: {ref}, status});
 const existing = row('before-launch', 'open');
 let records = [existing], gate;
 edge.routes.set(host, async request => {
  assert.equal(request.method, 'GET');
  assert.equal(request.url.href, url);
  const pending = gate;
  gate = undefined;
  await pending;
  return jsonResponse({data: {records}});
 });
 const h = await harness('http://127.0.0.1:9', {edge: edge.edge});
 try {
  await attach(h, width);
  await page.goto(h.origin + '/app');
  const create = page.locator('form[action="/app/workflows/create"]');
  await create.getByLabel('Workflow name', {exact: true}).fill('Watch supplier orders');
  await create.getByRole('button', {name: 'Create manual workflow'}).click();
  await page.waitForURL(/\/app\/workflows\/[^/?]+\?step=trigger$/);
  const workflow = {id: new URL(page.url()).pathname.split('/').at(-1)};
  const path = `workflows/${workflow.id}`;
  const inspector = page.getByRole('region', {name: 'Selected step'});
  const label = name => inspector.getByLabel(name, {exact: true});
  const save = inspector.getByRole('button', {name: 'Save JSON polling'});
  await inspector.getByText('Set up JSON polling', {exact: true}).click();
  await expect(label('Deduplication field')).toHaveValue('id');
  await expect(label('Polling interval')).toHaveValue('15');
  await expect(label('Initial records')).toHaveValue('from_now');
  await label('Endpoint URL').fill('invalid endpoint');
  await label('Record list path').fill('data.records');
  await label('Deduplication field').fill('data.ref');
  await label('Polling interval').selectOption('2');
  await label('Initial records').selectOption(backfill);
  await save.click();
  await expect(label('Endpoint URL')).toHaveAttribute('aria-invalid', 'true');
  await expect(label('Endpoint URL')).toHaveAccessibleDescription('The URL is not valid');
  await expect(label('Record list path')).toHaveValue('data.records');
  assert.equal((await h.get(path)).draft.trigger.type, 'manual');

  await label('Endpoint URL').fill(url);
  await save.click();
  await expect(inspector.getByRole('heading', {name: 'URL poll', exact: true})).toBeVisible();
  await page.reload();
  for (const [name, value] of Object.entries({'Endpoint URL': url, 'Record list path': 'data.records', 'Deduplication field': 'data.ref', 'Polling interval': '2', 'Initial records': backfill})) {
   await expect(label(name)).toHaveValue(value);
  }
  await shot(width, 'json-poll-draft');

  const add = page.locator('.native-add');
  await add.locator('summary').click();
  await add.getByLabel('Step type').selectOption({label: 'Map fields'});
  await add.getByRole('button', {name: 'Add step', exact: true}).click();
  await inspector.getByText('Add a field', {exact: true}).click();
  await label('Field name').fill('record');
  await label('Value type').selectOption('field');
  await label('Named source field').selectOption('trigger');
  await inspector.getByRole('button', {name: 'Add field', exact: true}).click();
  await expect(inspector.getByText('record', {exact: true}).first()).toBeVisible();
  const draft = await h.get(path);
  assert.equal(draft.published_version_id, null);
  await h.tick();
  assert.equal(edge.to(host).length, 0, 'saving the draft does not start polling');

  const estimate = page.locator('details').filter({has: page.locator('input[name="path"][value$="/estimate"]')}).first();
  if (!await estimate.evaluate(node => node.open)) await estimate.locator('summary').click();
  for (const kind of ['orchestration', 'connectors', 'models', 'executors']) {
   await estimate.locator(`[name="estimate_${kind}_usd_per_run"]`).fill('0');
   await estimate.locator(`[name="estimate_${kind}_assumption"]`).fill('Synthetic endpoint and native mapping only');
  }
  await estimate.getByRole('button', {name: 'Save owner estimate', exact: true}).click();
  await page.waitForURL(h.origin + `/app/${path}`);
  await page.getByRole('button', {name: 'Publish', exact: true}).click();
  await expect(page.getByRole('button', {name: 'Published', exact: true})).toBeDisabled();
  const poll = async () => (await h.get(`${path}/trigger`)).poll;
  const firstDue = Date.parse((await poll()).next_due_at);
  await h.tick(firstDue);
  const initialRuns = backfill === 'existing' ? 1 : 0;
  assert.equal((await runs(h, workflow)).length, initialRuns);
  const nextDue = Date.parse((await poll()).next_due_at);
  assert.equal(nextDue, (Math.floor(firstDue / 120000) + 1) * 120000);

  const a = row('order-a', 'open'), b = row('order-b', 'open');
  records = [row('before-launch', 'closed'), a, b, row('order-a', 'revised')];
  let release;
  gate = new Promise(resolve => { release = resolve; });
  const firstTick = h.tick(nextDue);
  try {
   await until(() => edge.to(host).length === 2, 'the scheduled poll reaching the source');
   await h.tick(nextDue);
   assert.equal(edge.to(host).length, 2, 'the overlapping scheduler pass does not fetch again');
  } finally {
   release();
   await firstTick;
  }
  records = [row('order-b', 'closed'), a, row('before-launch', 'closed')];
  await h.tick(Date.parse((await poll()).next_due_at));
  assert.equal(edge.to(host).length, 3);
  const started = await runs(h, workflow);
  assert.equal(started.length, initialRuns + 2);
  const details = await Promise.all(started.map(run => settled(h, run.id)));
  assert.deepEqual(details.map(run => run.trigger.data.ref).sort(), [ ...(initialRuns ? ['before-launch'] : []), 'order-a', 'order-b' ]);
  for (const run of details) {
   assert.equal(run.status, 'succeeded');
   assert.deepEqual(run.steps[0].output, {record: run.trigger});
  }
  await page.goto(h.origin + `/app/${path}?step=trigger`);
  await expect(inspector.getByText('Last successful poll', {exact: true})).toBeVisible();
  await expect(inspector.getByText('Poll status', {exact: true}).locator('..')).toContainText('ok');
  await shot(width, 'json-poll-live');
  console.log(`TRIG-007 JSON polling browser passed at ${width}px with ${backfill}`);
 } finally { await h.close(); }
}

async function restoredJsonPollSettings() {
 const edge = fakeEdge(), target = 'http://127.0.0.1:9';
 const source = await harness(target, {edge: edge.edge});
 try {
  const account = await connection(source, {app: 'http', label: 'Supplier', auth_kind: 'bearer', domains: ['supplier.example'], secret: {token: fakeSecret('supplier')}});
  const graph = {
   trigger: {
    type: 'url_poll', name: 'New orders', url: 'https://supplier.example/orders',
    items_path: ' records ', dedup: 'order.id ', connection_id: account.id,
    headers: {'X-Version': '2'}, query: {since: '{{poll.since}}'},
    pagination: {kind: 'cursor', cursor_path: 'next'},
   },
   steps: [{id: 'order', type: 'map', input: {record: {$ref: 'trigger'}}}],
  };
  const workflow = await publish(source, 'Supplier archive', graph);
  const path = `workflows/${workflow.id}`;
  const receiving = await harness(target, {edge: edge.edge});
  try {
   await receiving.post('data/restore', {archive: await archive(source), confirm: 'RESTORE'});
   const restored = await receiving.get(path);
   assert.equal(restored.status, 'paused');
   assert.deepEqual(restored.draft, graph);
   await attach(receiving, 1440);
   await page.goto(receiving.origin + '/app/' + path + '?step=trigger');
   await page.getByLabel('Polling interval', {exact: true}).selectOption('1440');
   await page.getByRole('button', {name: 'Save JSON polling', exact: true}).click();
   await expect(page.getByLabel('Polling interval', {exact: true})).toHaveValue('1440');
   const saved = await receiving.get(path);
   assert.deepEqual(saved.draft, {...graph, trigger: {...graph.trigger, interval_minutes: 1440}});
   assert.equal(saved.status, 'paused');
   await receiving.tick();
   assert.equal(edge.requests.length, 0);
   assert.deepEqual((await source.get(path)).draft, graph);
  } finally { await receiving.close(); }
 } finally { await source.close(); }
}

async function rateScreens(width) {
 const edge=fakeEdge();let limited=false;
 edge.routes.set('api.github.com',({url})=>url.pathname.startsWith('/repos/')?new Response(null,{status:301,headers:{location:'/repositories/123/issues'}}):limited?jsonResponse({error:'slow down'},429):jsonResponse([]));
 const h=await harness('http://127.0.0.1:9',{edge:edge.edge});
 try {
  const trigger={type:'url_poll',url:'https://api.github.com/repos/just-every/run-crank/issues',items_path:'',interval_minutes:1};
  const w=await h.post('workflows',{name:'Public repository changes',graph:{trigger,steps:[{id:'record',type:'map',input:{id:'{{trigger.id}}'}}]}},h.owner,201);
  await attach(h,width);await page.goto(h.origin+`/app/workflows/${w.id}?step=trigger`);
  if(width===1440) {
   await expect(page.getByRole('button',{name:'Publish',exact:true})).toBeVisible();
   await expect(page.getByRole('alert')).toContainText('60 requests per 3600 seconds');
   await expect(page.getByRole('alert')).toContainText('3 redirects per page');
   await expect(page.getByText('Poll request budget',{exact:true}).locator('..')).toContainText('4 requests');
   await expect(page.getByRole('alert')).toContainText('Slowest safe interval: 5 min');
   await expect(page.getByLabel('Polling interval',{exact:true})).toHaveValue('1');
   assert.equal((await h.get('workflows/'+w.id)).published_version_id,null);
   // Advice must remain visible when another step is selected before publishing.
   await page.goto(h.origin+`/app/workflows/${w.id}?step=record`);
   await expect(page.getByRole('alert')).toBeVisible();
   await page.goto(h.origin+`/app/workflows/${w.id}?step=trigger`);
  }
  await shot(width,'rate-warning-before-publish');
  await h.post(`workflows/${w.id}/draft`,{graph:{trigger:{...trigger,interval_minutes:5},steps:[]}});
  await page.reload();
  if(width===1440) {
   await expect(page.getByRole('alert')).toHaveCount(0);
   await expect(page.getByLabel('Polling interval',{exact:true})).toHaveValue('5');
   assert.equal((await h.get('workflows/'+w.id)).published_version_id,null);
  }
  await shot(width,'supported-interval-before-publish');
  await h.post(`workflows/${w.id}/publish`,{},h.owner,201);
  const time=Date.parse((await h.get(`workflows/${w.id}/trigger`)).poll.next_due_at);await h.tick(time);limited=true;await h.tick(time+300000);
  await page.reload();
  if(width===1440) {
   await expect(page.getByText('Poll status',{exact:true}).locator('..')).toContainText('429');
   const report=(await h.get('reports/latency?workflow='+w.id)).workflows[0];
   assert.ok(report.poll.late.some(p=>p.cause==='provider rate limit'&&p.http_status===429));
  }
  await shot(width,'provider-rate-limit');
 } finally {await h.close()}
}
try {
 await restoredJsonPollSettings();
 await jsonPollScreens(1440, 'from_now');
 await jsonPollScreens(390, 'existing');
 for(const width of [1440,390]) await rateScreens(width);
 for(const width of [1440,390]) for(const journey of [crmPollJourney,subscriptionPollJourney,comparisonPollJourney,sheetPollJourney,appHistoryJourney,appSubjectJourney,appSubjectConcurrencyJourney,appRetentionJourney,tablePollJourney,commercePollJourney,accountingPollJourney]) {
  await journey({inspect:async({h,w,state,run,provider,resource})=>{
   if(state==='commerce-change'&&provider!=='zendesk'||state==='accounting-change'&&(provider!=='xero'||resource!=='invoices'))return;
   await attach(h,width);await page.goto(h.origin+`/app/workflows/${w.id}?step=trigger`);
   if(state==='commerce-change'||state==='accounting-change') {
    const retained=(await runs(h,w))[0];await page.goto(h.origin+'/app/workflow-runs/'+retained.id);
    for(const value of ['previous','current','changed_fields','change_time_source'])await expect(page.locator('main')).toContainText(value);
    await shot(width,provider+'-payload');await page.goto(h.origin+'/app/connections');await expect(page.locator('main')).toContainText(provider==='xero'?'Xero tenant token':'Zendesk');await shot(width,provider+'-connections');return;
   }
   if(state==='table-payload') {
    await page.goto(h.origin+'/app/workflow-runs/'+run.id);
    for(const value of ['counter_98','previous','current','revision','change_time_source'])await expect(page.locator('main')).toContainText(value);
    await shot(width,state);return;
   }
   if(state==='snapshot-retention-preview') {
    await page.goto(h.origin+'/app/data');await page.getByLabel('Payload days',{exact:true}).fill('1');await page.getByRole('button',{name:'Preview what this removes',exact:true}).click();
    await expect(page.getByRole('heading',{name:'Retention dry run',exact:true,level:1})).toBeVisible();
    if(width===1440){await expect(page.locator('.retention-app-records .settings-row')).toHaveCount(1);await expect(page.locator('main')).toContainText('legal hold');await expect(page.locator('main')).toContainText('current published-version baseline')}
    await shot(width,state);return;
   }
   if(state==='held-subject-preview') {
    await page.goto(h.origin+'/app/data');await page.getByLabel('Identifier',{exact:true}).fill('synthetic-crank-82');await page.getByRole('button',{name:'Preview erasure',exact:true}).click();
    await expect(page.getByRole('heading',{name:'Erasure preview',exact:true,level:1})).toBeVisible();
    if(width===1440){await expect(page.locator('main')).toContainText('Includes 1 held trigger event.');await expect(page.getByRole('button',{name:'Erase matching data',exact:true})).toBeVisible()}
    await shot(width,state);return;
   }
   if(state==='unadmitted-subject-preview') {
    await page.goto(h.origin+'/app/data');await shot(width,'unadmitted-subject-data');await page.getByLabel('Identifier',{exact:true}).fill('Synthetic-Crank-21');await page.getByRole('button',{name:'Preview erasure',exact:true}).click();
    await expect(page.getByRole('heading',{name:'Erasure preview',exact:true,level:1})).toBeVisible();await expect(page.getByText('Retained comparison data',{exact:true})).toBeVisible();
    await expect(page.getByRole('button',{name:'Erase matching data',exact:true})).toBeVisible();await shot(width,state);return;
   }
   if(state==='watch-picker') {
    await page.getByText('Watched field settings',{exact:true}).click();await page.getByRole('link',{name:'Load field names',exact:true}).click();
    await expect(page.getByRole('checkbox',{name:'Status',exact:true})).toBeChecked();await expect(page.getByRole('checkbox',{name:'Customer',exact:true})).toBeChecked();
    await shot(width,state);
    await page.getByLabel('Update choice').selectOption('any');await page.getByRole('button',{name:'Save watched fields',exact:true}).click();
    await expect(page.getByRole('alert')).toContainText('every edit can start a run');
    const saved=await h.get('workflows/'+w.id);assert.equal(saved.draft.trigger.any_field,true);assert.equal(saved.status,'draft');assert.equal(saved.published_version_id,null);
    await shot(width,'watch-any-field');return;
   }
   if(state==='comparison-payload'||state==='row-released'||state==='history-payload') {
    await page.goto(h.origin+'/app/workflow-runs/'+run.id);
    if(width===1440)for(const value of state==='row-released'?['synthetic-crank-51','Filled buyer','450','change_time_source','poll']:[state==='history-payload'?'synthetic-crank-history':'synthetic-crank-record','changed_fields','previous','current','Pending','Approved','change_time_source','provider'])await expect(page.locator('main')).toContainText(value);
    await shot(width,state);return;
   }
   await expect(page.getByText('Last successful poll',{exact:true})).toBeVisible();
   await expect(page.getByText('Next poll',{exact:true})).toBeVisible();
   if(state==='expired') await expect(page.getByText('expired',{exact:true})).toBeVisible();
   if(state==='renewed') await expect(page.getByText('Subscription expiry',{exact:true})).toBeVisible();
   if(state==='changed') {
    const open=page.locator('.row-open').first();await open.focus();await expect(open.getByRole('tooltip')).toBeVisible();
    await page.locator('h1').click();await open.hover();await page.waitForTimeout(350);await expect(open.getByRole('tooltip')).toBeVisible();
   }
   await shot(width,state);
  }});
 }
 console.log('App poll screens passed at 1440 and 390');
} finally {await context?.close();await browser.close();if(server){server.closeAllConnections();await new Promise(done=>server.close(done))}}
