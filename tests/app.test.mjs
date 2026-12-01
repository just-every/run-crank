import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { harness } from './harness.mjs';
import { fakeEdge, jsonResponse, publish, startRun } from './kit.mjs';
import { archive } from './restore-journey.mjs';

// The app's pages through their HTTP doors: the Flow editor reads a published
// workflow's steps and runs, and an approval decided from the Approvals form
// continues the run it holds.
const edge = fakeEdge();
let h;
before(async () => { edge.routes.set('history.example', ({ body }) => { const input = JSON.parse(body); return jsonResponse(input.fail ? { customer: input.customer, private_note: 'restricted-provider-detail' } : { id: 'invoice-123', url: 'https://history.example/invoices/123' }, input.fail ? 400 : 201) }); h = await harness('http://127.0.0.1:9', { edge: edge.edge }) });
after(async () => { await h?.close() });

const page = async path => { const r = await h.send(path, undefined, h.owner); assert.equal(r.status, 200, `${path}: ${r.text.slice(0, 200)}`); return r.text };
const form = async (fields, path = '/app/action', cookie = h.owner) => h.mf.dispatchFetch(h.origin + path, { method: 'POST', redirect: 'manual', headers: { host: new URL(h.origin).host, origin: h.origin, cookie, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields).toString() });

test('the flow editor shows the steps and runs; an approval decided from its form continues the run', async () => {
  assert.equal((await h.send('/app', undefined, h.owner)).headers.get('location'), '/setup', 'the owner finishes setup first');
  assert.equal((await form({ confirm: 'yes' }, '/setup')).headers.get('location'), '/app');
  const graph = { trigger: { type: 'manual', name: 'Started by hand' }, settings: { run_columns: [{ label: 'Customer', value: '{{trigger.input.customer}}' }] }, steps: [
    { id: 'paid', type: 'filter', name: 'Paid orders only', when: [[{ field: 'trigger.input.status', op: 'text.equals', value: 'paid' }]] },
    { id: 'check', type: 'approval', name: 'Ask an owner', instructions: 'Large orders wait for an owner.', input: { customer: '{{trigger.input.customer}}' } },
    { id: 'summary', type: 'map', name: 'Order summary', input: { customer: '{{trigger.input.customer}}' } },
  ] };
  const workflow = await publish(h, 'Paid orders to the team', graph);
  const run = await startRun(h, workflow, { customer: 'Harbor Workshop', status: 'paid' });
  assert.equal(run.status, 'awaiting_approval');

  const editor = await page(`/app/workflows/${workflow.id}`);
  for (const text of ['Paid orders to the team', 'Paid orders only', 'Ask an owner', 'Order summary', 'Runs today', 'Harbor Workshop', 'Waiting for approval']) assert.ok(editor.includes(text), `editor shows ${text}`);
  assert.ok((await page('/app/runs')).includes('Harbor Workshop'), 'the Runs page leads with the run’s own Customer column');
  const selected = await page(`/app/workflows/${workflow.id}?step=check`);
  assert.ok(selected.includes('Large orders wait for an owner.'), 'the inspector shows the selected step');

  const approvals = await page('/app/approvals');
  assert.ok(approvals.includes(run.id.slice(0, 8)), 'the waiting run is listed');
  const digest = approvals.match(/name="digest" value="([0-9a-f]{64})"/)[1];
  const decided = await form({ step_path: 'check', digest, return_to: '/app/approvals', reason: '', path: `/api/crank/workflow-runs/${run.id}/approve` });
  assert.equal(decided.status, 303); assert.equal(decided.headers.get('location'), '/app/approvals');
  assert.equal((await h.get('workflow-runs/' + run.id)).status, 'succeeded');
  assert.ok((await page('/app/approvals')).includes('Nothing needs you'), 'nothing waits after the decision');
  assert.ok((await page(`/app/workflow-runs/${run.id}`)).includes('Order summary'), 'the run page lists its steps');
});


test('EXEC-005: older business-key history, date/error filters, mapping decisions, comparison and restricted payloads through API and app', async () => {
  const w = await publish(h, 'Wholesale invoices · Harbor Workshop', { trigger: { type: 'manual' }, steps: [
    { id: 'eligible', type: 'filter', when: [[{ field: 'trigger.input.amount', op: 'number.gt', value: 0 }]] },
    { id: 'invoice', type: 'http', input: { method: 'POST', url: 'https://history.example/invoices', body: { customer: '{{trigger.input.customer}}', fail: '{{trigger.input.fail}}' } } },
  ] });
  const failed = await h.post(`workflows/${w.id}/run`, { input: { customer: 'Harbor Workshop', amount: 100, fail: true }, business_key: 'customer-harbor' }, h.owner, 201);
  const passed = await h.post(`workflows/${w.id}/run`, { input: { customer: 'Harbor Workshop', amount: 100, fail: false }, business_key: 'customer-harbor' }, h.owner, 201);
  const stopped = await startRun(h, w, { customer: 'Harbor Workshop', amount: 0, fail: false });
  assert.equal(failed.status, 'failed'); assert.equal(passed.status, 'succeeded'); assert.equal(stopped.status, 'stopped_by_filter');
  const prefix = `workflow-runs?workflow=${w.id}`;
  const first = await h.get(prefix + '&limit=1');
  assert.ok(first.next);
  const second = await h.get(prefix + '&limit=1&before=' + encodeURIComponent(first.next));
  assert.notEqual(first.runs[0].id, second.runs[0].id);
  const day = new Date().toISOString().slice(0, 10);
  const found = await h.get(prefix + '&business_key=customer-harbor&status=failed&error=provider&from=' + day + '&to=' + day);
  assert.deepEqual(found.runs.map(r => r.id), [failed.id]);
  const detail = await h.get('workflow-runs/' + failed.id);
  assert.equal(detail.steps.find(s => s.path === 'invoice').input.body.customer, 'Harbor Workshop');
  assert.equal(detail.attempts[0].http_status, 400); assert.ok(detail.attempts[0].started_at); assert.ok(detail.attempts[0].finished_at);
  assert.equal(detail.attempts[0].destination_origin, 'https://history.example');
  assert.equal(detail.steps.find(s => s.path === 'eligible').trace.groups[0].rules[0].result, true);
  const history = await page('/app/runs?workflow=' + w.id + '&business_key=customer-harbor&status=failed&error=provider&from=' + day + '&to=' + day);
  assert.ok(history.includes(failed.id.slice(0, 8))); assert.ok(!history.includes(passed.id.slice(0, 8)));
  const compared = await page(`/app/workflow-runs/${failed.id}?compare=${passed.id}`);
  for (const value of ['Harbor Workshop', 'invoice-123', 'https://history.example/invoices/123', 'provider', passed.id.slice(0, 8)]) assert.ok(compared.includes(value), value);
  assert.ok((await page('/app/workflow-runs/' + passed.id)).includes('href="https://history.example/invoices/123"'));
  const email = ['history-reader','example.test'].join('@');
  assert.equal((await h.send('/auth/invite', { email, displayName: 'History reader', role: 'member' }, h.owner)).status, 202);
  const message = h.mail.findLast(m => m.to.includes(email));
  const token = new URL(message.html.match(/href="([^"]*\/auth\/confirm\?token=[^"]+)"/)[1].replaceAll('&amp;', '&'), h.origin).searchParams.get('token');
  const cookie = (await h.send('/auth/confirm', { token })).cookie;
  const reader=(await h.send('/auth/operators',undefined,h.owner)).value.find(person=>person.email===email);
  await h.post('team/'+reader.id,{role:'viewer',workflow_ids:[w.id],connection_ids:[]});
  const safe = await h.get('workflow-runs/' + failed.id, cookie);
  assert.equal(safe.status, 'failed'); assert.ok(safe.received_at); assert.equal(safe.payload, 'restricted');
  assert.equal(safe.steps.find(s => s.path === 'invoice').input, undefined);
  assert.ok(!JSON.stringify(safe).includes('restricted-provider-detail'));
  const restrictedPage = await h.send(`/app/workflow-runs/${failed.id}?compare=${passed.id}`, undefined, cookie);
  assert.equal(restrictedPage.status, 200); assert.ok(!restrictedPage.text.includes('restricted-provider-detail')); assert.ok(!restrictedPage.text.includes('invoice-123'));
  await h.get(prefix + '&limit=NaN', h.owner, 422);
});

test('Native visual drafting builds named branches, fences stale and unauthorized saves, and preserves published execution', async () => {
  const created=await form({name:'Native routing',description:'A bounded native draft',folder:'Operations'},'/app/workflows/create');
  assert.equal(created.status,303);
  const url=created.headers.get('location'), workflowId=/workflows\/([^?]+)/.exec(url)[1];
  const read=()=>h.get('workflows/'+workflowId);
  const edit=async(fields,status=303)=>{
    const current=await read();
    const response=await form({draft_digest:current.draft_digest,...fields},'/app/workflows/'+workflowId+'/edit');
    assert.equal(response.status,status,await response.clone().text());
    return {response,current:await read()};
  };
  const added=async(type,after)=>{
    const {current}=await edit({operation:'add',type,after});
    const flat=graph=>graph.steps.flatMap(step=>[step,...(step.branches??[]).flatMap(b=>flat({steps:b.steps})),...flat({steps:step.fallback?.steps??[]})]);
    return flat(current.draft).findLast(step=>step.type===type);
  };
  const startRequests=edge.requests.length;
  const values=await added('map','start');
  await edit({operation:'save-step',step:values.id,name:'Lead details'});
  const untouched=await read();
  const invalid=await edit({operation:'field',step:values.id,key:'',field_name:'',value_kind:'number',value:'1200'},422);
  const invalidText=await invalid.response.text();
  assert.match(invalidText,/aria-invalid="true" aria-describedby="[^"]+-error"/);
  assert.deepEqual((await read()).draft,untouched.draft);
  for(const [field_name,value_kind,value] of [['amount','number','1200'],['company','text','synthetic-crank-1'],['active','boolean','true'],['blank','text',''],['nothing','null','']])
    await edit({operation:'field',step:values.id,key:'',field_name,value_kind,value});
  const filter=await added('filter','after:'+values.id);
  await edit({operation:'rule',step:filter.id,group:'0',rule:'0',source:'steps.'+values.id+'.amount',operator:'number.gte',value_kind:'number',value:'1000'});
  const paths=await added('paths','after:'+filter.id);
  const branch=paths.branches[0].id;
  await edit({operation:'rename-branch',step:paths.id,branch,branch_name:'Qualified leads'});
  await edit({operation:'rule',step:paths.id,branch,group:'0',rule:'0',source:'steps.'+values.id+'.active',operator:'boolean.is_true'});
  const qualified=await added('respond','branch:'+paths.id+':'+branch);
  await edit({operation:'save-step',step:qualified.id,name:'Qualified response',status:'201',value_kind:'field',reference:'steps.'+values.id+'.company'});
  const fallback=await added('respond','branch:'+paths.id+':fallback');
  await edit({operation:'save-step',step:fallback.id,name:'Fallback response',status:'202',value_kind:'text',value:'not qualified'});
  const wait=await added('delay','after:'+filter.id);
  await edit({operation:'save-step',step:wait.id,name:'Wait briefly',amount:'0',unit:'seconds'});
  // Reordering keeps stable identifiers and refuses a forward field reference.
  await edit({operation:'up',step:wait.id});
  await edit({operation:'down',step:wait.id});
  await edit({operation:'move',step:filter.id,after:'start'},422);
  const temporary=await added('map','after:'+wait.id);
  await edit({operation:'remove',step:temporary.id});
  const before=await read(), staleDigest=before.draft_digest;
  await edit({operation:'field',step:values.id,key:'company',field_name:'company',value_kind:'text',value:'synthetic-crank-2'});
  const stale=await form({operation:'remove',step:paths.id,draft_digest:staleDigest},'/app/workflows/'+workflowId+'/edit');
  assert.equal(stale.status,409);
  await h.post('workflows/'+workflowId+'/draft',{graph:before.draft,draft_digest:staleDigest},h.owner,409);
  const email=['synthetic-crank-editor-reader','example.test'].join('@');
  assert.equal((await h.send('/auth/invite',{email,displayName:'Read only editor',role:'member'},h.owner)).status,202);
  const message=h.mail.findLast(m=>m.to.includes(email)), token=new URL(message.html.match(/href="([^"]*\/auth\/confirm\?token=[^"]+)"/)[1].replaceAll('&amp;','&'),h.origin).searchParams.get('token');
  const viewer=(await h.send('/auth/confirm',{token})).cookie;
  const person=(await h.send('/auth/operators',undefined,h.owner)).value.find(p=>p.email===email);
  await h.post('team/'+person.id,{role:'viewer',workflow_ids:[workflowId],connection_ids:[]});
  const frozen=await read();
  await h.post('workflows/'+workflowId+'/draft',{graph:before.draft,draft_digest:frozen.draft_digest},viewer,403);
  const refused=await h.mf.dispatchFetch(h.origin+'/app/workflows/'+workflowId+'/edit',{method:'POST',headers:{origin:h.origin,cookie:viewer,'content-type':['application','x-www-form-urlencoded'].join('/')},body:new URLSearchParams({operation:'remove',step:paths.id,draft_digest:frozen.draft_digest}).toString()});
  assert.equal(refused.status,403);
  assert.deepEqual((await read()).draft,frozen.draft);
  assert.equal((await h.get('workflow-runs?workflow='+workflowId)).runs.length,0);
  assert.equal(edge.requests.length,startRequests,'draft editing sends no provider request');
  const reopened=await page('/app/workflows/'+workflowId+'?step='+paths.id);
  assert.ok(reopened.includes('Qualified leads'));
  const copy=await h.post('workflows/'+workflowId+'/duplicate',{},h.owner,201);
  assert.deepEqual(copy.draft,frozen.draft);
  const saved=await h.get('workflows/'+workflowId+'/drafts/'+frozen.draft_versions[0].id);
  assert.deepEqual(saved.graph,frozen.draft);
  const published=await h.post('workflows/'+workflowId+'/publish',{},h.owner,201);
  const version=await h.get('workflows/'+workflowId+'/versions/1');
  assert.deepEqual(version.graph,frozen.draft);
  await edit({operation:'field',step:values.id,key:'active',field_name:'active',value_kind:'boolean',value:'false'});
  assert.deepEqual((await h.get('workflows/'+workflowId+'/versions/1')).graph,version.graph);
  let run=await h.post('workflows/'+workflowId+'/run',{input:{}},h.owner,201);
  assert.equal(run.status,'waiting');await h.tick(Date.now()+2000);
  let detail=await h.get('workflow-runs/'+run.id);
  assert.equal(detail.status,'succeeded');
  assert.deepEqual(detail.steps.find(s=>s.step_id===values.id).output,{amount:1200,company:'synthetic-crank-2',active:true,blank:'',nothing:null});
  assert.equal(detail.steps.find(s=>s.step_id===qualified.id).output.body,'synthetic-crank-2');
  assert.ok(!detail.steps.some(s=>s.step_id===fallback.id));
  await h.post('workflows/'+workflowId+'/publish',{},viewer,403);
  await h.post('workflows/'+workflowId+'/publish',{},h.owner,201);
  run=await h.post('workflows/'+workflowId+'/run',{input:{}},h.owner,201);
  await h.tick(Date.now()+2000);detail=await h.get('workflow-runs/'+run.id);
  assert.equal(detail.steps.find(s=>s.step_id===fallback.id).output.body,'not qualified');
  assert.ok(!detail.steps.some(s=>s.step_id===qualified.id));
  assert.equal(version.number,published.version.number);
});

test('Saltmarsh example imports, reviews exceptions and restores history without team grants', async () => {
  await form({ confirm: 'yes' }, '/setup');
  const name = 'Warehouse return triage';
  const rawGraph = await readFile(new URL('../examples/saltmarsh/returns.graph.json', import.meta.url), 'utf8');
  const graph = JSON.parse(rawGraph);
  const created = await form({ path: '/api/crank/workflows', name, graph: rawGraph });
  assert.equal(created.status, 303);
  const workflowId = created.headers.get('location').split('/').at(-1);
  const workflowPath = `/api/crank/workflows/${workflowId}`;
  assert.deepEqual((await h.get('workflows/' + workflowId)).draft, graph);

  const estimate = { path: workflowPath + '/estimate' };
  for (const kind of ['orchestration', 'connectors', 'models', 'executors']) {
    estimate[`estimate_${kind}_usd_per_run`] = '0';
    estimate[`estimate_${kind}_assumption`] = 'Local warehouse review and mapping';
  }
  assert.equal((await form(estimate)).status, 303);
  assert.equal((await form({ path: workflowPath + '/publish' })).status, 303);
  const { published_version_id: versionId } = await h.get('workflows/' + workflowId);
  assert.ok(versionId);

  async function submit(returnId, category, amount) {
    const input = { return_id: returnId, return_category: category, amount_usd: amount };
    const response = await form({ path: workflowPath + '/run', input: JSON.stringify(input) });
    assert.equal(response.status, 303);
    return h.get('workflow-runs/' + response.headers.get('location').split('/').at(-1));
  }
  const ordinary = await submit('RET-4026', 'fit-exchange', 199.99);
  const damaged = await submit('RET-4027', 'damaged-on-arrival', 49);
  const valuable = await submit('RET-4028', 'warranty-inspection', 200);
  const invalid = await submit('RET-4029', 'fit-exchange', -1);
  const unknown = await submit('RET-4030', 'unknown', 20);
  const missingAmount = await submit('RET-4031', 'damaged-on-arrival', undefined);
  const invalidId = await submit('ORDER-4032', 'fit-exchange', 89);
  assert.deepEqual([ordinary.status, damaged.status, valuable.status], ['succeeded', 'awaiting_approval', 'awaiting_approval']);
  for (const run of [invalid, unknown, missingAmount, invalidId]) assert.equal(run.status, 'stopped_by_filter');
  assert.equal(ordinary.steps.find(step => step.path === 'restock').output.restock_cleared, true);

  const invite = async (displayName, email) => {
    assert.equal((await form({ path: '/auth/invite', role: 'member', displayName, email })).status, 303);
    const who = async () => (await h.send('/auth/operators', undefined, h.owner)).value.find(person => person.email === email);
    const person = await who();
    assert.equal(person.status, 'invited');
    assert.match(await page('/app/access'), /Waiting for this person to sign in and accept their invitation/);
    const mail = h.mail.findLast(message => message.to.includes(email));
    const link = mail.html.match(/href="([^"]*\/auth\/confirm\?token=[^"]+)"/)[1].replaceAll('&amp;', '&');
    const accepted = await h.send('/auth/confirm', { token: new URL(link, h.origin).searchParams.get('token') });
    assert.equal(accepted.status, 303);
    assert.equal((await who()).status, 'active');
    return { ...person, cookie: accepted.cookie };
  };
  const mara = await invite('Mara Wells', 'mara.wells@example.test');
  const lead = await invite('Warehouse lead', 'warehouse-lead@example.test');
  const legacy = await h.flow('Support follow-up for separate preparation');
  const grantPath = `/api/crank/team/${mara.id}`;
  const grant = (path, role, scope, grant_mode = 'replace') => form({ path, role, grant_mode, team_scope_form: 'true', [`workflow_${scope}`]: 'true' });
  assert.equal((await grant(grantPath, 'viewer', workflowId)).status, 303);
  const manageAccess = (await page('/app/access')).split('<summary>Manage access for Mara Wells</summary>')[1].split('</details>')[0];
  assert.ok(manageAccess.includes('Approval flow: ' + legacy.name));
  assert.match(manageAccess, /value="add" selected/);
  assert.doesNotMatch(manageAccess, /type="checkbox"[^>]*\bchecked\b/);
  assert.equal((await grant(grantPath, 'builder', legacy.id, 'add')).status, 303);
  assert.equal((await grant(`/api/crank/team/${lead.id}`, 'approver', workflowId)).status, 303);
  const unshared = await h.post('workflows', { name: 'Wholesale credits', graph }, h.owner, 201);
  await h.get('workflows/' + unshared.id, mara.cookie, 403);

  const prepare = await form({ path: `/api/crank/flows/${legacy.id}/runs`, event_id: 'separate-preparer', input: '{}' }, '/app/action', mara.cookie);
  assert.equal(prepare.status, 303);
  const legacyRunId = prepare.headers.get('location').split('/').at(-1);
  assert.equal((await h.get('runs/' + legacyRunId)).created_by, mara.id);
  const view = await h.get('workflow-runs/' + damaged.id, mara.cookie);
  assert.equal(view.status, 'awaiting_approval');
  assert.equal(view.payload, 'restricted');
  assert.equal(view.trigger, undefined);
  const findDamage = 'workflow-runs?q=damaged-on-arrival';
  assert.ok((await h.get(findDamage)).runs.some(run => run.id === damaged.id));
  assert.deepEqual((await h.get(findDamage, mara.cookie)).runs, []);
  assert.equal((await h.send(workflowPath + '/run', { input: {} }, mara.cookie)).status, 403);
  const approval = (run, decision, cookie) => form({ path: `/api/crank/workflow-runs/${run.id}/${decision}`, step_path: run.waits[0].path, digest: run.waits[0].proposal_digest }, '/app/action', cookie);
  assert.equal((await approval(damaged, 'approve', mara.cookie)).status, 403);
  assert.equal((await approval(damaged, 'approve', h.owner)).status, 403);
  assert.equal((await approval(damaged, 'approve', lead.cookie)).status, 303);
  assert.equal((await approval(valuable, 'reject', lead.cookie)).status, 303);
  const cleared = await h.get('workflow-runs/' + damaged.id);
  const rejected = await h.get('workflow-runs/' + valuable.id);
  assert.equal(cleared.version_id, versionId);
  assert.equal(cleared.steps.find(step => step.path === 'restock').output.restock_cleared, true);
  assert.equal(rejected.status, 'rejected');
  assert.ok(!rejected.steps.some(step => step.path === 'restock'));

  const restored = await harness('http://127.0.0.1:9', { edge: edge.edge });
  try {
    await restored.post('data/restore', { archive: await archive(h), confirm: 'RESTORE' });
    assert.equal((await restored.get('workflows/' + workflowId)).status, 'paused');
    assert.deepEqual((await restored.get('workflows/' + workflowId + '/versions/1')).graph, graph);
    const recovered = await restored.get('workflow-runs/' + damaged.id);
    assert.equal(recovered.status, 'succeeded');
    assert.equal(recovered.version_id, versionId);
    assert.deepEqual(recovered.trigger, cleared.trigger);
    assert.ok((await restored.get(findDamage)).runs.some(run => run.id === damaged.id));
    assert.deepEqual(await restored.get('team'), []);
  } finally { await restored.close(); }
});
