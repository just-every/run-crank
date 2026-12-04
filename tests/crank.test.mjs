import {makeJourney} from './make-journey.mjs';
import {originalCodeJourney} from './n8n-code-journey.mjs';
import {n8nBindingJourney} from './n8n-binding-journey.mjs';
import {transformStreamJourney} from './n8n-stream-journey.mjs';
import {n8nConditionsJourney} from './n8n-conditions-journey.mjs';
import {n8nDateTimeJourney} from './n8n-datetime-journey.mjs';
import {batchLoopJourney} from './n8n-batch-journey.mjs';
import {doneLoopJourney} from './n8n-loop-journey.mjs';
import {streamLoopJourney} from './n8n-loop-stream-journey.mjs';
import {conversionJourney} from './n8n-conversion-journey.mjs';
import { graphExport, loopExport, switchExport, reusedFallbackSwitchExport, dateExport } from './n8n-graph-fixture.mjs';
import {before,after,test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {harness,freePort} from './harness.mjs';
import {publish,door,doorPlan,doorImport,checkDoor,deliver,settled,fakeEdge,fakeSecret,jsonResponse} from './kit.mjs';
import { businessArchiveJourney } from './business-archive-journey.mjs';
import { cliArchiveJourney } from './cli-archive-journey.mjs';
import {restoreJourney} from './restore-journey.mjs';
import {zapierImportJourney} from './zapier-import-journey.mjs';

// Fake only the external receiver/network edge. Workerd, D1, auth and imports
// run the application's real code, through HTTP requests.
let h, receiver, target, mode='ok'; const effects=new Map(),requests=[];
before(async()=>{
 const port=await freePort();target=`http://127.0.0.1:${port}`;
 receiver=createServer(async(req,res)=>{let text='';for await(const b of req)text+=b;const key=req.headers['idempotency-key'];requests.push({key,text});
  if(req.url==='/graph-events'){if(mode==='reject'){res.writeHead(400);res.end();return}res.writeHead(200,{'content-type':'application'+'/'+'json'});res.end(JSON.stringify({received:true}));return;}
  if(mode==='reject'){res.writeHead(503);res.end();return;}
  if(effects.has(key))assert.equal(effects.get(key),text);else effects.set(key,text);
  if(mode==='lost'){res.destroy();return;}
  res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({id:key,idempotencyKey:key}));
 });await new Promise(r=>receiver.listen(port,'127.0.0.1',r));h=await harness(target);
});
after(async()=>{await h?.close();if(receiver)await new Promise(r=>receiver.close(r));});

// The owner invites a person; they accept through the emailed link (the mail provider is the faked edge).
async function join(role,email=`${role}-${crypto.randomUUID().slice(0,8)}@example.test`){
 if(role==='owner') {
  assert.equal((await h.send('/auth/step-up',{action:'owner:transfer'},h.owner)).status,202);
  const proof=new URL(h.mail.at(-1).html.match(/href="([^"]*\/auth\/confirm\?token=[^"]+)"/)[1].replaceAll('&amp;','&'),h.origin).searchParams.get('token');
  assert.equal((await h.send('/auth/confirm',{token:proof},h.owner)).status,303);
 }
 const invited=await h.send('/auth/invite',{email,displayName:role,role},h.owner);assert.equal(invited.status,202,invited.text);
 const message=h.mail.findLast(message=>message.to.includes(email));
 const token=new URL(message.html.match(/href="([^"]*\/auth\/confirm\?token=[^"]+)"/)[1].replaceAll('&amp;','&'),h.origin).searchParams.get('token');
 assert.ok(token,'invitation delivered to mail provider');const joined=await h.send('/auth/confirm',{token});assert.equal(joined.status,303,joined.text);
 return {cookie:joined.cookie,id:(await h.get('state',joined.cookie)).actor.id};
}

test('native sign-in grants no implicit Base-role product access; owner doors stay protected',async()=>{
 await h.get('state','',401);
 for(const role of ['admin','member']) {
  const {cookie}=await join(role,role+'@example.test');
  assert.equal((await h.get('state',cookie)).actor.role,role);
  const f=await h.flow('Role boundary '+role),r=await h.run(f);
  for(const path of [`flows/${f.id}/activate`,`flows/${f.id}/pause`,`runs/${r.id}/approve`,`runs/${r.id}/reject`,`runs/${r.id}/replay`,'tokens','data/export','data/restore','data/erase']) await h.post(path,{},cookie,403);
  for(const action of ['uploads','plan','apply','undo']) assert.equal((await door(h,action,{},cookie)).status,401,`${role} cannot use the import door`);
  await h.post('flows',{name:'Prepared by '+role,source_app:'Support desk',destination_app:'Inbox',target_url:target+'/events'},cookie,403);
 }
 const csrf=await h.send('/api/crank/flows',{name:'CSRF'},h.owner,{origin:'https://foreign.example'});assert.equal(csrf.status,403);
 assert.equal((await h.send('/api/crank/data/export',{},h.owner,{origin:'https://foreign.example'})).status,403);assert.equal((await door(h,'plan',{},h.owner,{origin:'https://foreign.example'})).status,403);
});

test('SEC-001: private doors need a current session or scoped credential, access/data/import decisions stay the owner\'s, and revocation lands at commit',async()=>{
 for(const door of ['','state','flows','flows/x','flows/x/activate','flows/x/runs','flows/x/trigger','runs/x','runs/x/approve','runs/x/replay','tokens','tokens/x/revoke','imports','imports/x/undo','data/export','data/restore','data/erase',
  'historical','historical/x','workflows','workflows/x','workflows/x/publish','workflows/x/run','workflow-runs','workflow-runs/x','workflow-runs/x/resume','connections','connections/x','oauth/start','oauth/callback','oauth/apps/slack','hooks','holds/x','queues','catalog','coverage','settings','audit','notices','reports'])
  for(const input of [undefined,{}]) assert.equal((await h.send('/api/crank'+(door&&'/'+door),input)).status,401,`SEC-001 signed-out ${input?'POST':'GET'} /api/crank/${door}`);
 for(const action of ['uploads','plan','apply','status','reconcile','undo']) assert.equal((await h.send('/api/operator/import/'+action,{},'',{'X-Import-Source':'n8n'})).status,401,'SEC-001 signed-out import door '+action);
 assert.equal((await h.send('/api/rer/import/plan',{},h.owner)).status,404,'no grant mount without Business');
 for(const page of ['/app','/app/operations','/app/approvals','/app/runs','/app/runs/x','/app/connections','/app/access','/app/account','/app/data','/app/import','/app/workflows/x','/app/workflow-runs/x','/app/action']) {
  const r=await h.send(page,page==='/app/action'?{path:'/api/crank/data/erase'}:undefined);assert.equal(r.status,303,'SEC-001 signed-out '+page);assert.match(r.headers.get('location'),/^\/signin/);
 }
 assert.equal((await h.send('/auth/operators')).status,401);
 const people=async()=>JSON.stringify((await h.send('/auth/operators',undefined,h.owner)).value);
 const admin=await join('admin'),member=await join('member'),departing=await join('member');
 const agent=await h.post('tokens',{label:'SEC-001 agent',scope:'agent'},h.owner,201),f=await h.flow('SEC-001 trigger flow'),trigger=await h.post('tokens',{label:'SEC-001 trigger',scope:'trigger',flow_id:f.id},h.owner,201);
 const before=await people(),tokens=(await h.get()).tokens.length;
 for(const [who,cookie,headers] of [['admin',admin.cookie,{}],['member',member.cookie,{}],['agent','',{authorization:'Bearer '+agent.token}],['trigger','',{authorization:'Bearer '+trigger.token}]]) {
  for(const [path,input] of [['/auth/invite',{email:'uninvited@example.test',displayName:'Uninvited',role:'member'}],['/auth/operator/status',{operatorId:departing.id,status:'inactive'}],['/auth/operator/role',{operatorId:departing.id,role:'admin'}]]) {
   const r=await h.send(path,input,cookie,headers);assert.ok([401,403].includes(r.status),`SEC-001 ${who} ${path}: ${r.status} ${r.text}`);
  }
  for(const path of ['tokens','tokens/'+agent.id+'/revoke','data/export','data/restore','data/erase']) assert.equal((await h.send('/api/crank/'+path,{},cookie,headers)).status,403,`SEC-001 ${who} ${path}`);
  for(const action of ['uploads','plan','apply','undo']) assert.equal((await door(h,action,{},cookie,headers)).status,401,`SEC-001 ${who} import door ${action}`);
  assert.ok([401,403].includes((await h.send('/api/operator/import-settings',{enabled:true},cookie,headers)).status),`SEC-001 ${who} cannot open Business imports`);
 }
 assert.equal(await people(),before,'no lower role changed who may sign in');assert.equal((await h.get()).tokens.length,tokens);
 assert.ok(!h.mail.some(m=>m.to.includes('uninvited@example.test')),'no invitation was sent');
 const flows=(await h.get()).flows.length;
 for(const origin of ['https://foreign.example','null',h.origin.replace('127.0.0.1','localhost')]) for(const [path,input] of [['/api/crank/flows',{name:'SEC-001 cross-site',source_app:'Support desk',destination_app:'Inbox',target_url:target+'/events'}],['/api/crank/tokens',{label:'Cross-site',scope:'agent'}],['/api/crank/data/export',{}],['/api/operator/import/plan',{}]])
  assert.equal((await h.send(path,input,h.owner,{origin,'X-Import-Source':'n8n'})).status,403,`SEC-001 ${origin} ${path}`);
 assert.equal((await h.get()).flows.length,flows);assert.equal((await h.get()).tokens.length,tokens,'foreign-Origin owner mutations change nothing');
 await h.get('state',departing.cookie);
 const deactivated=await h.send('/auth/operator/status',{operatorId:departing.id,status:'inactive'},h.owner);assert.equal(deactivated.status,200,deactivated.text);
 await h.get('state',departing.cookie,401);
 // Admit a write, end its session or credential while the body is still arriving, then finish it:
 // the durable write predicate refuses at commit and nothing is created.
 const admitted=async(name,headers,revoke)=>{
  let release;const gate=new Promise(r=>release=r),encoder=new TextEncoder();
  const stream=new ReadableStream({async start(c){c.enqueue(encoder.encode(`{"name":${JSON.stringify(name)},`));await gate;c.enqueue(encoder.encode(JSON.stringify({source_app:'Support desk',destination_app:'Inbox',target_url:target+'/events'}).slice(1)));c.close()}});
  const pending=h.mf.dispatchFetch(h.origin+'/api/crank/flows',{method:'POST',body:stream,duplex:'half',redirect:'manual',headers:{host:new URL(h.origin).host,origin:h.origin,'content-type':'application/json',...headers}});
  await new Promise(r=>setTimeout(r,500));await revoke();release();
  const response=await pending,text=await response.text();
  assert.equal(response.status,403,text);assert.match(text,/Authority changed/);
  assert.ok(!(await h.get()).flows.some(flow=>flow.name===name),name+' created nothing');
 };
 const second=await join('owner');
 await admitted('SEC-001 admitted before sign-out',{cookie:second.cookie},async()=>assert.equal((await h.send('/auth/signout',{},second.cookie)).status,204));
 await admitted('SEC-001 admitted before token revocation',{authorization:'Bearer '+agent.token},()=>h.post('tokens/'+agent.id+'/revoke'));
});

test('preparation does not send; approval binds input, records person and dispatches exactly once',async()=>{
 mode='ok';const f=await h.flow(),before=requests.length; const r=await h.run(f,'ticket-1042',{customer:'Harbour Workshop',task:'Book a callback'});
 assert.equal(r.state,'pending');assert.equal(requests.length,before);
 const same=await h.post(`flows/${f.id}/runs`,{event_id:r.event_id,input:r.input},h.owner,201);assert.equal(same.id,r.id);
 await h.post(`flows/${f.id}/runs`,{event_id:r.event_id,input:{different:true}},h.owner,409);
 const results=await Promise.all([h.send(`/api/crank/runs/${r.id}/approve`,{},h.owner),h.send(`/api/crank/runs/${r.id}/approve`,{},h.owner)]);
 assert.equal(results.filter(x=>x.status===200).length,1);assert.equal(results.filter(x=>x.status===409).length,1);
 assert.equal(effects.get(r.id),r.input_json);assert.equal(requests.filter(x=>x.key===r.id).length,1);
 const state=await h.get();assert.equal(state.runs.find(x=>x.id===r.id).state,'succeeded');const decision=state.approvals.find(x=>x.run_id===r.id);assert.equal(decision.action_digest,r.action_digest);assert.equal(decision.actor_id,state.actor.id);
 await h.post(`runs/${r.id}/replay`,{},h.owner,409);
});

test('uncertain network delivery replays once with the same bytes/key and cannot repeat its effect',async()=>{
 mode='lost';const f=await h.flow('Lost acknowledgement'),r=await h.run(f);const failed=await h.post(`runs/${r.id}/approve`);assert.equal(failed.state,'failed');assert.ok(effects.has(r.id));
 mode='ok';const replayed=await h.post(`runs/${r.id}/replay`);assert.equal(replayed.state,'succeeded');assert.equal(replayed.replay_count,1);
 assert.equal(requests.filter(x=>x.key===r.id).length,2);assert.equal(effects.get(r.id),r.input_json);
 await h.post(`runs/${r.id}/replay`,{},h.owner,409);assert.equal((await h.get()).attempts.filter(x=>x.run_id===r.id).length,2);
});

test('TEAM-003: scoped trigger and agent commands prepare only, revoked credentials stop working',async()=>{
 const f=await h.flow('Machine input'),other=await h.flow('Other destination');const agent=await h.post('tokens',{label:'Operations assistant',scope:'agent'},h.owner,201),trigger=await h.post('tokens',{label:'Support webhook',scope:'trigger',flow_id:f.id},h.owner,201);
 const a={authorization:'Bearer '+agent.token},t={authorization:'Bearer '+trigger.token};
 const run=await h.post(`flows/${f.id}/trigger`,{event_id:'webhook-1',input:{subject:'New customer'}},'',201,t);
 await h.post(`flows/${other.id}/trigger`,{event_id:'webhook-1',input:{}},'',403,t);await h.get('state','',403,t);
 await h.post(`flows/${f.id}/runs`,{event_id:'agent-1',input:{subject:'Prepared'}},'',201,a);
 for(const path of [`runs/${run.id}/approve`,`runs/${run.id}/reject`,`runs/${run.id}/replay`,`flows/${f.id}/activate`,'tokens','data/export','data/erase'])await h.post(path,{},'',403,a);
 assert.equal((await door(h,'plan',{},'',a)).status,401,'an agent credential cannot import');
 const workflow=await publish(h,'Preparation cannot execute',{trigger:{type:'manual'},steps:[{id:'record',type:'map',input:{customer:'Harbour Workshop'}}]});
 await h.post('workflows',{name:'Agent-prepared draft',graph:{trigger:{type:'manual'},steps:[{id:'prepare',type:'map',input:{}}]}},'',201,a);
 await h.get('workflows/'+workflow.id,'',200,a);
 const runCount=(await h.get('workflow-runs')).runs.length;
 for(const path of [`workflows/${workflow.id}/run`,`workflows/${workflow.id}/publish`,`workflows/${workflow.id}/pause`,`workflows/${workflow.id}/resume`,`workflows/${workflow.id}/hooks`,'connections','settings','oauth/start',`workflow-runs/${run.id}/resume`,`workflow-runs/${run.id}/cancel`]) await h.post(path,{},'',403,a);
 await h.post(`workflows/${workflow.id}/run`,{},'',403,t);
 assert.equal((await h.get('workflow-runs')).runs.length,runCount,'preparation and trigger credentials cannot execute a published graph');
 const archive=await h.send('/api/crank/data/export',{},h.owner);assert.equal(archive.status,200,archive.text);
 assert.ok(!archive.text.includes(agent.token));assert.ok(!archive.text.includes(trigger.token));
 const stored=await h.db.prepare('SELECT token_hash FROM crank_tokens WHERE id=?').bind(agent.id).first();
 assert.equal(stored.token_hash,await crypto.subtle.digest('SHA-256',new TextEncoder().encode(agent.token)).then(b=>Buffer.from(b).toString('hex')));
 await h.post('tokens/'+agent.id+'/revoke');await h.get('state','',401,a);
 await h.post('flows',{name:'Revoked draft'},'',401,a);
 const changed=await h.post('tokens',{label:'Before owner identity change',scope:'agent'},h.owner,201);
 const ownerId=(await h.get()).actor.id;
 const owner=await h.db.prepare('SELECT id,version FROM oa_operators WHERE id=?').bind(ownerId).first();
 await h.db.prepare('UPDATE oa_operators SET version=version+1 WHERE id=?').bind(owner.id).run();
 await h.get('state','',401,{authorization:'Bearer '+changed.token});
 // Restore the fixture owner's version so subsequent independent HTTP journeys retain their session.
 await h.db.prepare('UPDATE oa_operators SET version=? WHERE id=?').bind(owner.version,owner.id).run();
 const state=await h.get();assert.ok(!JSON.stringify(state).includes(agent.token));assert.ok(!JSON.stringify(state).includes(trigger.token));
});

test('rejection has an audit decision and no delivery; destinations cannot escape deployment origin',async()=>{
 const f=await h.flow('Reject callback'),r=await h.run(f),before=requests.length;assert.equal((await h.post(`runs/${r.id}/reject`)).state,'rejected');assert.equal(requests.length,before);await h.post(`runs/${r.id}/approve`,{},h.owner,409);
 for(const url of ['https://different.example/events',target+'/events?token=example-secret',target.replace('127.0.0.1','user@127.0.0.1')+'/events']) await h.post('flows',{name:'Bad destination',source_app:'A',destination_app:'B',target_url:url},h.owner,400);
});

const source=async()=> (await readFile('public/fixtures/n8n-workflow.json','utf8')).replace('http://127.0.0.1:9051',target);
test('MIG-001 move-in door: owner upload, plan without writes, reviewed apply, reconcile, undo and history',async()=>{
 const nativeSnapshot=async()=>(await h.get()).flows.map(f=>({id:f.id,name:f.name,status:f.status,target_url:f.target_url})).sort((x,y)=>x.id.localeCompare(y.id));
 await checkDoor({request:async(action,body)=>{const r=await door(h,action,body);return new Response(r.text,{status:r.status})},bytes:Buffer.from(await source()),name:'n8n-workflows.json',nativeSnapshot,
  assertApplied:async(before,after,report)=>{assert.deepEqual(after.filter(f=>!before.some(x=>x.id===f.id)).map(f=>[f.name,f.status,f.target_url]),[['Receive an event and forward its JSON body','draft',target+'/events']]);assert.equal(report.counts.present,1)},
  assertUndone:async(before,after)=>assert.deepEqual(after,before)});
 const [entry]=await h.get('imports');assert.equal(entry.authority,'door');assert.equal(entry.state,'undone');assert.match(entry.caption,/approved by/i);
 const audit=await h.get('audit');assert.ok(audit.some(a=>a.action==='import.apply'&&a.subject_id===entry.planId)&&audit.some(a=>a.action==='import.undo'&&a.subject_id===entry.planId),'apply and undo are audited');
 // The signed-in move-in screen drives the same door: review, approve the exact plan, reconcile, undo.
 const screen=async(path,fields)=>{const r=await h.mf.dispatchFetch(h.origin+path,{method:'POST',redirect:'manual',headers:{host:new URL(h.origin).host,origin:h.origin,cookie:h.owner,'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams(fields).toString()});return {status:r.status,location:r.headers.get('location'),text:await r.text()}};
 await screen('/setup',{confirm:'yes'});
 const legacy = JSON.parse(await source());
 legacy.versionId = 'synthetic-version-for-review';
 legacy.nodes[0].webhookId = 'synthetic-address-for-review';
 const before=(await h.get()).flows.length,review=await screen('/app/import/preview',{source:JSON.stringify(legacy)});
 for (const path of ['workflow.active', 'workflow.versionId', 'nodes.0.webhookId', 'nodes.0.parameters.path', 'nodes.1.position'])
   assert.ok(review.text.includes(legacy.id + ' · ' + path + ': Omitted '), path);
 assert.ok(review.text.includes('nodes.1.parameters.url: Supported '));
 assert.ok(!review.text.includes(legacy.versionId) && !review.text.includes(legacy.nodes[0].webhookId));
 assert.equal(review.status,200,review.text.slice(0,300));assert.match(review.text,/1 workflows in the upload: 1 new/);assert.equal((await h.get()).flows.length,before,'review writes nothing');
 const field=name=>review.text.match(new RegExp(`name="${name}" value="([^"]+)"`))[1];
 const applied=await screen('/app/import/apply',{planId:field('planId'),reviewedFingerprint:field('reviewedFingerprint')});
 assert.equal(applied.status,200);assert.equal((await h.get()).flows.length,before+1);
 const reconciled=await door(h,'reconcile',{planId:field('planId')});assert.equal(reconciled.value.ok,true);assert.equal(reconciled.value.counts.sourceRecords,1);assert.equal(reconciled.value.counts.nativeTargets,1);
 assert.match((await h.send('/app/import',undefined,h.owner)).text,/Undo unused import/);
 assert.equal((await screen('/app/import/undo',{planId:field('planId')})).location,'/app/import');assert.equal((await h.get()).flows.length,before);
 const bad=JSON.parse(await source());bad.nodes[1].parameters.jsonBody='={{ $json.body.customer }}';
 const settings=async body=>{const r=await h.send('/api/operator/import-settings',body,h.owner);assert.equal(r.status,200,r.text);return r.value};
 assert.deepEqual(await settings(),{enabled:false,revokedKids:[],businessKeys:false},'Business grants start off; the owner door works regardless');
 assert.equal((await settings({enabled:true,revokedKids:['retired-test-key']})).enabled,true);await settings({enabled:false});
 assert.deepEqual((await settings({enabled:true})).revokedKids,['retired-test-key'],'turning Business on again never unrevokes a signing key');
 assert.equal((await screen('/app/import/settings',{enabled:'false'})).location,'/app/import');assert.match((await h.send('/app/import',undefined,h.owner)).text,/Turn on Business imports/);
 assert.equal((await h.send('/api/rer/import/plan',{},h.owner)).status,404,'no grant reaches the door without RER\'s key ring');
 assert.equal((await h.send('/api/operator/import-settings',{enabled:true},h.owner,{origin:'https://foreign.example'})).status,403);
 const refusal=await screen('/app/import/preview',{source:JSON.stringify(bad)});assert.equal(refusal.status,422);assert.match(refusal.text,/parser refused a source value\. \(record 1\)/);
});

test('MIG-002 Move in previews Zapier filter outcomes, blocks unsupported steps, and undoes the inactive draft',async()=>{
 const fixture=await readFile('public/fixtures/zapier-zap.json','utf8');
 const source=fixture.replace('http://127.0.0.1:9051',target);
 const screen=async(path,fields,cookie=h.owner)=>{
  if(fields===undefined)return h.send(path,undefined,cookie);
  const response=await h.mf.dispatchFetch(h.origin+path,{method:'POST',redirect:'manual',headers:{host:new URL(h.origin).host,origin:h.origin,cookie,'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams(fields).toString()});
  return {status:response.status,location:response.headers.get('location'),text:await response.text()};
 };
 await screen('/setup',{confirm:'yes'});
 const page=await screen('/app/import');
 assert.equal(page.status,200);assert.match(page.text,/Move from Zapier/);assert.match(page.text,/\/fixtures\/zapier-zap\.json/);
 const before=await h.get('workflows'),requestCount=requests.length;
 const matching={lead:{status:'QUALIFIED'}},nonmatching={lead:{status:'pending'}};
 const preview=(body,sample)=>screen('/app/import/preview',{source:body,importSource:'zapier',sample:JSON.stringify(sample)});
 const field=(review,name)=>review.text.match(new RegExp(`name="${name}" value="([^"]+)"`))[1];
 const undo=review=>screen('/app/import/undo',{planId:field(review,'planId'),importSource:field(review,'importSource')});
 const directApply=(planId,reviewedFingerprint,instance=h)=>instance.send('/api/operator/import/apply',{planId,reviewedFingerprint},instance.owner,{'X-Import-Source':'zapier'});
 const signedOut=await screen('/app/import/preview',{source,importSource:'zapier'},'');
 assert.equal(signedOut.status,303);
 assert.equal((await h.send('/api/operator/import/plan',{},'',{'X-Import-Source':'zapier'})).status,401);
 const {cookie}=await join('member');
 assert.equal((await screen('/app/import/preview',{source,importSource:'zapier'},cookie)).status,403);
 assert.equal((await preview(source,[])).status,422);

 const bad=JSON.parse(source);
 const valid=structuredClone(bad.zaps[0]);valid.id++;
 bad.zaps[0].nodes[4]={id:4,parent_id:3,root_id:1,type_of:'write',selected_api:'DelayCLIAPI@1.0.4',action:'delay_for',params:{}};
 bad.zaps.push(valid);
 const unsupported=await preview(JSON.stringify(bad),matching);
 assert.equal(unsupported.status,200,unsupported.text.slice(0,300));
 assert.match(unsupported.text,/Manual conversions/);assert.match(unsupported.text,/Step 4.*DelayCLIAPI\/write\/delay_for/);
 assert.doesNotMatch(unsupported.text,/Approve this plan/);
 const rejectedPlan=await h.send('/api/operator/import/status',{planId:field(unsupported,'planId')},h.owner,{'X-Import-Source':'zapier'});
 const refused=await directApply(field(unsupported,'planId'),rejectedPlan.value.fingerprint);
 assert.equal(refused.status,422,refused.text);
 assert.equal(refused.value.error,'manual_conversion_required');
 assert.equal((await undo(unsupported)).location,'/app/import');
 const badRule=JSON.parse(source);
 badRule.zaps[0].nodes[2].params.filter_criteria[0].match='unmapped_operator';
 const needsRule=await preview(JSON.stringify(badRule),matching);
 assert.match(needsRule.text,/Filter rule 1/);assert.doesNotMatch(needsRule.text,/Approve this plan/);
 assert.equal((await undo(needsRule)).location,'/app/import');
 const unknown=JSON.parse(source);
 unknown.folders=[];
 unknown.metadata.execution_mode='parallel';
 unknown.zaps[0].folder_id=21;
 unknown.zaps[0].nodes[1].meta={schedule:'daily'};
 unknown.zaps[0].nodes[2].paused=true;
 const needsSettings=await preview(JSON.stringify(unknown),matching);
 for(const setting of [/folders.*Unsupported export setting/, /metadata\.execution_mode/, /folder_id.*Unsupported Zap setting/, /Step 1\.meta/, /Paused steps/])
  assert.match(needsSettings.text,setting);
 assert.doesNotMatch(needsSettings.text,/Approve this plan/);
 assert.equal((await undo(needsSettings)).location,'/app/import');
 const largeInteger=source.replace('"source": "zapier"','"source": 9007199254740993');
 const needsExactValue=await preview(largeInteger,matching);
 assert.match(needsExactValue.text,/preserve their digits: source/);
 assert.doesNotMatch(needsExactValue.text,/Approve this plan/);
 assert.equal((await undo(needsExactValue)).location,'/app/import');

 const authenticated=JSON.parse(source);
 const syntheticCredential=fakeSecret('zapier-post');
 authenticated.zaps[0].nodes[3].params.url=target.replace('://',`://fixture:${syntheticCredential}@`)+'/events';
 const needsConnection=await preview(JSON.stringify(authenticated),matching);
 assert.match(needsConnection.text,/Source credentials were removed/);
 assert.ok(!needsConnection.text.includes(syntheticCredential),'the credential stays out of the preview');
 assert.doesNotMatch(needsConnection.text,/Approve this plan/);
 assert.equal((await undo(needsConnection)).location,'/app/import');
 authenticated.zaps[0].nodes[3].params.url=target.replace('://','://removed@')+'/events';
 const needsRebinding=await preview(JSON.stringify(authenticated),matching);
 assert.match(needsRebinding.text,/Source credentials were removed/);
 assert.doesNotMatch(needsRebinding.text,/Approve this plan/);
 assert.equal((await undo(needsRebinding)).location,'/app/import');

 const configured=JSON.parse(source);
 configured.metadata.timestamp='2026-10-01T00:00:00Z';
 configured.zaps[0].paused=false;
 configured.zaps[0].nodes[2].params.filter_criteria.push(
  {id:11,group:20,key:'1__lead__status',value:'qualif',match:'icontains',action:'continue'},
  {id:12,group:21,key:'1__lead__status',value:'vip',match:'icontains',action:'continue'});
 configured.zaps[0].nodes[3].title='Send qualified lead';
 configured.zaps[0].nodes[3].params.data.optional='{{1__lead__email}}';
 const configuredSource=JSON.stringify(configured);
 const review=await preview(configuredSource,matching);
 assert.equal(review.status,200,review.text.slice(0,300));
 assert.match(review.text,/Mapped Zapier steps/);
 assert.match(review.text,/metadata\.timestamp.*source provenance/);
 assert.match(review.text,/Source activation state is left behind/);
 assert.match(review.text,/Filter passed\. Reached JSON POST\./);
 assert.ok(review.text.includes(target+'/events'));
 assert.match(review.text,/Sample JSON POST body.*&quot;status&quot;: &quot;QUALIFIED&quot;/s);
 assert.match(review.text,/Fields missing from this sample: optional\./);
 const stopped=await preview(configuredSource,nonmatching);
 assert.match(stopped.text,/Stopped by filter\./);assert.doesNotMatch(stopped.text,/Reached JSON POST/);
 assert.doesNotMatch(stopped.text,/Sample JSON POST body/);
 assert.match((await preview(configuredSource,{lead:{status:'prequalified'}})).text,/Stopped by filter\./,'a partial match must satisfy every rule in its group');
 assert.match((await preview(configuredSource,{lead:{status:'VIP referral'}})).text,/Reached JSON POST/,'a separate passing group is sufficient');
 assert.match((await preview(configuredSource,{lead:{status:['qualified']}})).text,/Filter type mismatch/);
 const approval={planId:field(review,'planId'),reviewedFingerprint:field(review,'reviewedFingerprint'),importSource:field(review,'importSource')};
 assert.equal(field(stopped,'reviewedFingerprint'),approval.reviewedFingerprint,'samples are outside the retained import plan');
 assert.deepEqual(await h.get('workflows'),before);
 const wrongSource=await screen('/app/import/apply',{...approval,importSource:'n8n'});
 assert.ok(wrongSource.status>=400,wrongSource.text.slice(0,300));
 const other=await harness(target);
 try {
  const foreign=await directApply(approval.planId,approval.reviewedFingerprint,other);
  assert.equal(foreign.status,404,foreign.text);
  assert.ok(!(await other.get('workflows')).some(workflow=>workflow.name==='Forward qualified leads'));
 } finally { await other.close(); }
 assert.equal((await screen('/app/import/apply',{...approval,reviewedFingerprint:'0'.repeat(64)})).status,403);
 const applied=await screen('/app/import/apply',approval);
 assert.equal(applied.status,200,applied.text.slice(0,300));assert.match(applied.text,/1 native drafts verified/);
 const drafts=(await h.get('workflows')).filter(workflow=>!before.some(previous=>previous.id===workflow.id));
 assert.equal(drafts.length,1);
 const draft=await h.get('workflows/'+drafts[0].id);
 assert.equal(draft.name,'Forward qualified leads');assert.equal(draft.status,'draft');
 assert.deepEqual(draft.versions,[]);assert.deepEqual(draft.hooks,[]);
 assert.deepEqual(draft.draft.trigger,{name:'Catch Hook',type:'webhook',methods:['POST']});
 assert.equal(draft.draft.steps[1].name,'Send qualified lead');
 assert.deepEqual(draft.draft.steps[1].input,{method:'POST',url:{$literal:target+'/events'},body:{status:{$ref:'trigger.body.lead.status'},source:{$literal:'zapier'},optional:{$ref:'trigger.body.lead.email'}}});
 const draftPreview=sample=>h.post(`workflows/${draft.id}/preview`,{sample:{body:sample}});
 assert.deepEqual((await draftPreview(matching)).steps.map(s=>[s.type,s.outcome]),[['filter','passed'],['http','not run in preview']]);
 assert.deepEqual((await draftPreview(nonmatching)).steps.map(s=>[s.type,s.outcome]),[['filter','stopped by filter']]);
 assert.equal(requests.length,requestCount,'preview and approval never send the POST');

 const history=await screen('/app/import');
 assert.match(history.text,/Zapier.*Undo unused import/s);
 const undone=await undo(review);
 assert.equal(undone.status,303);assert.equal(undone.location,'/app/import');
 assert.deepEqual(await h.get('workflows'),before);
 assert.ok((await h.get('imports')).some(j=>j.planId===approval.planId&&j.namespace==='zapier'&&j.state==='undone'));
});

test('MIG-001 door refuses expressions and credential exports without echoing them, and keeps used drafts on undo',async()=>{
 const text=await source(),flows=(await h.get()).flows.length;
 const expression=JSON.parse(text);expression.nodes[1].parameters.jsonBody='={{ $json.body.customer }}';
 const refused=await doorPlan(h,JSON.stringify(expression));assert.equal(refused.status,422,refused.text);assert.equal(refused.value.error,'source_parser_failed');assert.ok(refused.value.details.reason);
 const credential=JSON.parse(text);credential.nodes[1].credentials={httpHeaderAuth:{id:'example-reference'}};
 const withheld=await doorPlan(h,JSON.stringify(credential));assert.equal(withheld.status,422,withheld.text);assert.equal(withheld.value.error,'source_parser_failed');assert.ok(!withheld.text.includes('example-reference'),'a credential export is refused and never echoed');
 assert.equal((await h.get()).flows.length,flows,'planning writes no flow');
 await doorImport(h,text);const renamed=JSON.parse(text);renamed.name='Receive an event and forward it (renamed)';
 assert.equal((await doorPlan(h,JSON.stringify(renamed))).value.error,'catchup_required');const catchup=await doorPlan(h,JSON.stringify(renamed),true);assert.equal(catchup.status,200,catchup.text);assert.equal(catchup.value.summary.updated,1,'a changed source workflow is a reviewed replacement');
 assert.equal((await door(h,'apply',{planId:catchup.value.planId,reviewedFingerprint:catchup.value.fingerprint})).value.job.state,'completed');
 const plan=catchup.value,flow=(await h.get()).flows.find(x=>x.name==='Receive an event and forward it (renamed)');assert.ok(flow,'catch-up replaced the unused draft in place');assert.equal(flow.status,'draft');
 await h.post(`flows/${flow.id}/activate`);await h.run(flow,'imported-event');
 const undone=await door(h,'undo',{planId:plan.planId});assert.ok(undone.status>=400 || undone.value.job?.state!=='undone',undone.text);assert.ok((await h.get()).flows.some(x=>x.id===flow.id),'a used import is never removed');
});

test('MIG-002 Zapier workflow export becomes reviewed, isolated and reproducible drafts', zapierImportJourney);
test('MIG-003 Move in imports Make route filters and fallback and blocks unsupported modules', makeJourney);
test('MIG-006 Move in compares captured writes by event ID and gates cutover without receiver traffic', async () => {
 const declared = 'https://receiver.example', network = fakeEdge();
 network.routes.set('receiver.example', () => jsonResponse({received:true}));
 const local = await harness(declared, {edge:network.edge});
 try {
  const form = (url, fields) => local.mf.dispatchFetch(local.origin + url, {method:'POST',redirect:'manual',
   headers:{origin:local.origin,cookie:local.owner,'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams(fields).toString()});
  const applyPlan = async html => {
   const field = name => html.match(new RegExp(`name="${name}" value="([^"]+)"`))[1];
   assert.equal((await form('/app/import/apply', {planId:field('planId'),reviewedFingerprint:field('reviewedFingerprint')})).status, 200);
  };
  await form('/setup', {confirm:'yes'});
  const source = graphExport(declared, 'synthetic-crank-side-by-side');
  source.name = 'Captured leads';
  source.versionId = 'synthetic-source-version';
  source.nodes = [source.nodes[0], source.nodes[1], source.nodes[4]];
  source.connections = {n0:source.connections.n0, n1:{main:[[{node:'n4',type:'main',index:0}]]}};
  source.nodes[1].parameters.assignments.assignments[1].value = '={{ $json.body.legacyMessage }}';
  const write = source.nodes[2].parameters;
  Object.assign(write, {sendQuery:true, queryParameters:{parameters:[{name:'team',value:'ops'}]}});
  const planPage = await form('/app/import/preview', {source:JSON.stringify(source)});
  assert.equal(planPage.status, 200);
  const planHtml = await planPage.text();
  assert.match(planHtml, /Omitted source fields/);
  assert.match(planHtml, /workflow.versionId: Omitted source version ID/);
  assert.match(planHtml, /nodes.0.parameters.path: Omitted source webhook address/);
  assert.ok(!planHtml.includes(source.versionId), 'omission diagnostics do not echo export values');
  await applyPlan(planHtml);
  const [listed] = await local.get('workflows');
  const path = `workflows/${listed.id}`;
  const original = await local.get(path);
  const events = Array.from({length:21}, (_, i) => {
   const message = `Lead ${i + 1}`;
   return {event_id:`lead-${i + 1}`, trigger:{body:{amount:i + 1, message, legacyMessage:i === 0 ? '<old value>' : message}}};
  });
  const capture = rows => ({events:rows, source_results:rows.map(({event_id, trigger:{body:{amount,message}}}) => ({
   event_id, write:{method:'POST',url:write.url + '?team=ops',body:{message,amount}}
  })).reverse()});
  const replay = (batch, draft = original, status = 200) => local.post(`${path}/side-by-side`, {...batch,draft_digest:draft.draft_digest}, local.owner, status);
  const pageReplay = (batch, draft, matches) => form('/app/import/replay', {
   workflow_id:listed.id,draft_digest:draft.draft_digest,capture:JSON.stringify(batch),
   ...(matches === undefined ? {} : {required_consecutive_matches:String(matches)})
  });

  const batch = capture(events);
  const blocked = await replay(batch);
  assert.deepEqual(blocked.counts, {matched:20,mismatched:1,unpaired:0});
  assert.equal(blocked.consecutive_matches, 20);
  assert.equal(blocked.cutover_eligible, false, 'a mismatch anywhere in the reviewed batch blocks cutover');
  assert.equal((await replay({...batch,required_consecutive_matches:1})).cutover_eligible, false, 'a lower target cannot waive a mismatch');
  assert.deepEqual(blocked.events[0], {event_id:'lead-1',status:'mismatched',differences:[{field:'/body/message',source:'Lead 1',draft:'<old value>'}]});
  assert.equal((await local.send(`/api/crank/${path}/side-by-side`, {...batch,draft_digest:original.draft_digest})).status, 401);
  assert.equal((await local.send(`/api/crank/${path}/side-by-side`, {...batch,draft_digest:original.draft_digest}, local.owner, {origin:'https://other.example'})).status, 403);
  assert.equal((await h.send(`/api/crank/${path}/side-by-side`, {...batch,draft_digest:original.draft_digest}, h.owner)).status, 404, 'another installation cannot read the draft');

  const incomplete = capture(events.slice(0, 2));
  incomplete.source_results[0].event_id = 'source-only';
  incomplete.source_results[1].write.body['a/b~c'] = null;
  const unpaired = await replay(incomplete);
  assert.deepEqual(unpaired.counts, {matched:0,mismatched:1,unpaired:2});
  assert.deepEqual(unpaired.events[0].differences[0], {field:'/body/a~1b~0c',source:null});
  assert.deepEqual(unpaired.events.slice(1), [
   {event_id:'lead-2',status:'unpaired',reason:'No captured source result'},
   {event_id:'source-only',status:'unpaired',reason:'No captured trigger event'}
  ]);
  assert.equal(unpaired.cutover_eligible, false);
  assert.match((await replay({...batch,events:[events[0],events[0]]}, original, 422)).error, /Duplicate event_id/);

  const moveIn = await local.send(`/app/import?replay=${listed.id}`, undefined, local.owner);
  assert.equal(moveIn.status, 200);
  assert.match(moveIn.text, /Review Captured leads in the workflow editor/);
  assert.match(moveIn.text, new RegExp(`name="draft_digest" value="${original.draft_digest}"`));
  assert.match(moveIn.text, /name="required_consecutive_matches" min="1" max="100" step="1" value="20"/);
  const blockedPage = await pageReplay(incomplete, original);
  assert.equal(blockedPage.status, 200);
  const blockedHtml = await blockedPage.text();
  for (const content of ['Cutover blocked','/body/message','Lead 1','&lt;old value&gt;','No captured source result','No captured trigger event','Missing']) assert.ok(blockedHtml.includes(content), content);
  assert.ok(!blockedHtml.includes('<old value>'));

  source.nodes[1].parameters.assignments.assignments[1].value = '={{ $json.body.message }}';
  const replacement = await form('/app/import/preview', {source:JSON.stringify(source)});
  assert.equal(replacement.status, 200);
  const replacementHtml = await replacement.text();
  assert.match(replacementHtml, /1 replaced/);
  await applyPlan(replacementHtml);
  const corrected = await local.get(path);
  const graph = structuredClone(corrected.draft);
  assert.notEqual(corrected.draft_digest, original.draft_digest);
  assert.match((await replay(batch, original, 409)).error, /draft needs review/);
  assert.equal((await replay(capture(events.slice(0,19)), corrected)).cutover_eligible, false);

  const readyBatch = capture(events.slice(0,20));
  const ready = await replay(readyBatch, corrected);
  assert.deepEqual(ready.counts, {matched:20,mismatched:0,unpaired:0});
  assert.equal(ready.consecutive_matches, 20);
  assert.equal(ready.required_consecutive_matches, 20);
  assert.equal(ready.cutover_eligible, true);
  assert.equal(ready.draft_digest, corrected.draft_digest);
  const readyPage = await pageReplay(readyBatch, corrected);
  assert.equal(readyPage.status, 200);
  assert.match(await readyPage.text(), /Draft eligible for cutover review/);
  assert.equal((await replay({...readyBatch,source_results:[...readyBatch.source_results, incomplete.source_results[0]]}, corrected)).cutover_eligible, false);

  const higherTarget = await replay({...readyBatch,required_consecutive_matches:21}, corrected);
  assert.equal(higherTarget.required_consecutive_matches, 21);
  assert.equal(higherTarget.cutover_eligible, false, '20 matches do not pass a higher target');
  assert.equal((await replay({...batch,required_consecutive_matches:21}, corrected)).cutover_eligible, true);
  for (const invalid of [0, 1.5, 101, '20', null]) {
   assert.match((await replay({...readyBatch,required_consecutive_matches:invalid}, corrected, 422)).error, /whole number from 1 to 100/);
  }
  const customPage = await pageReplay(readyBatch, corrected, 21);
  assert.equal(customPage.status, 200);
  const customHtml = await customPage.text();
  assert.match(customHtml, /Cutover blocked/);
  assert.match(customHtml, /20 of 21 required consecutive matches/);
  assert.match(customHtml, /&amp;matches=21#side-by-side/);
  const revisePage = await local.send(`/app/import?replay=${listed.id}&matches=21`, undefined, local.owner);
  assert.match(revisePage.text, /name="required_consecutive_matches" min="1" max="100" step="1" value="21"/);
  assert.equal((await pageReplay(readyBatch, corrected, 'invalid')).status, 422);

  const limited = await local.post(`${path}/draft`, {graph:{...graph,settings:{...graph.settings,max_steps:1}},draft_digest:corrected.draft_digest});
  assert.match((await replay(readyBatch, limited, 422)).error, /per-run step limit/);
  const limitedPage = await local.send(`/app/import?replay=${listed.id}`, undefined, local.owner);
  assert.match(limitedPage.text, /per-run step limit/);
  assert.doesNotMatch(limitedPage.text, /name="capture"/);

  const http = graph.steps.at(-1);
  http.input.headers = {'x-replay-note':{$ref:'trigger.body.header'}};
  http.input.url.$literal += '#local-anchor';
  const headerDraft = await local.post(`${path}/draft`, {graph,draft_digest:limited.draft_digest});
  assert.equal((await replay(readyBatch, headerDraft)).cutover_eligible, true, 'URL fragments never reach the receiver');
  const invalidHeader = structuredClone(readyBatch);
  invalidHeader.events[0].trigger.body.header = 'broken\nline';
  const invalidWrite = await replay(invalidHeader, headerDraft);
  assert.equal(invalidWrite.cutover_eligible, false);
  assert.deepEqual(invalidWrite.events[0], {event_id:'lead-1',status:'unpaired',reason:'Draft produced no comparable write (A mapped HTTP header name or value is invalid)'});

  const example = await form('/app/import/replay-example', {});
  assert.equal(example.status, 303);
  const exampleLocation = new URL(example.headers.get('location'), local.origin);
  const exampleDraft = await local.get(`workflows/${exampleLocation.searchParams.get('replay')}`);
  const examplePage = await local.send(exampleLocation.pathname + exampleLocation.search, undefined, local.owner);
  const exampleCapture = examplePage.text.match(/Capture JSON example<\/summary><pre>([^<]+)<\/pre>/)[1].replaceAll('&quot;', '"');
  const sampleReport = await form('/app/import/replay', {workflow_id:exampleDraft.id,draft_digest:exampleDraft.draft_digest,capture:exampleCapture,required_consecutive_matches:'1'});
  assert.equal(sampleReport.status, 200);
  assert.match(await sampleReport.text(), /Draft eligible for cutover review/);
  assert.equal(exampleDraft.status, 'draft');
  assert.equal(exampleDraft.versions.length, 0);
  assert.equal(exampleDraft.hooks.length, 0);

  const current = await local.get(path);
  assert.equal(current.status, 'draft');
  assert.equal(current.versions.length, 0);
  assert.equal(current.hooks.length, 0);
  assert.deepEqual((await local.get(`workflow-runs?workflow=${listed.id}`)).runs, []);
  assert.equal(network.requests.length, 0, 'replay must never reach the receiver or any other network destination');
 } finally { await local.close(); }
});

test('Native n8n code and account binding preserve reviewed authority through restart, refusal and revocation', async () => {
  await originalCodeJourney();
  await n8nBindingJourney();
});

test('Native n8n streams, conditions, dates and batches preserve source semantics and receiver boundaries', async () => {
  await transformStreamJourney();
  await n8nConditionsJourney();
  await n8nDateTimeJourney();
  await batchLoopJourney();
});

test('MIG-001 native graph review, exact apply, restart, branch outcomes and protected undo',async()=>{
 await conversionJourney();
 const local=await harness(target);try{
  const input=graphExport(target),unsupported=structuredClone(input);
  unsupported.nodes.push({id:'child',name:'child',type:'n8n-nodes-base.executeWorkflow',typeVersion:1,position:[100,200],parameters:{workflowId:'synthetic-crank-child'}});
  unsupported.nodes.push({id:'custom',name:'custom',type:'synthetic-crank-custom',typeVersion:1,position:[100,300],parameters:{code:'={{ globalThis.crankInjected = 1 }}'}});
  unsupported.nodes[1].parameters.unhandledSetting=true;
  const rejected=await doorPlan(local,JSON.stringify(unsupported));assert.equal(rejected.status,200,rejected.text);assert.equal(rejected.value.rejected.length,1);
  assert.ok(rejected.value.diagnostics.some(d=>d.field==='nodes.1.parameters.unhandledSetting'));
  assert.ok(rejected.value.diagnostics.some(d=>d.field==='nodes.6'));assert.ok(rejected.value.diagnostics.some(d=>d.field==='nodes.7'));
  assert.equal((await local.get('workflows')).length,0);
  assert.equal((await door(local,'undo',{planId:rejected.value.planId})).value.state,'cancelled');
  const plan=await doorPlan(local,JSON.stringify(input));assert.equal(plan.status,200,plan.text);assert.equal(plan.value.rejected.length,0);
  assert.equal((await local.get('workflows')).length,0,'review creates no draft');
  assert.ok((await door(local,'apply',{planId:plan.value.planId,reviewedFingerprint:'0'.repeat(64)})).status>=400);
  const body={planId:plan.value.planId,reviewedFingerprint:plan.value.fingerprint};
  for(let i=0;i<2;i++)assert.equal((await door(local,'apply',body)).value.job.state,'completed');
  const [listed]=await local.get('workflows'),workflow=await local.get('workflows/'+listed.id);
  assert.equal(workflow.status,'draft');assert.equal(workflow.published_version_id,null);assert.equal(workflow.versions.length,0);assert.equal(workflow.hooks.length,0);
  assert.deepEqual(workflow.draft.settings.n8n_layout.map(n=>n.position),input.nodes.map(n=>n.position));assert.deepEqual(workflow.draft.settings.n8n_connections,input.connections);
  await local.restart();assert.deepEqual((await local.get('workflows/'+listed.id)).draft,workflow.draft);
  assert.ok((await local.get('imports')).some(e=>e.planId===plan.value.planId));const report=await door(local,'reconcile',{planId:plan.value.planId});assert.equal(report.value.ok,true,report.text);
  assert.equal((await door(local,'undo',{planId:plan.value.planId})).value.job.state,'undone');assert.equal((await local.get('workflows')).length,0);
  const driftPlan=await doorImport(local,JSON.stringify(input));const [drift]=await local.get('workflows');await local.post('workflows/'+drift.id+'/draft',{name:'Owner changed draft'});
  const driftUndo=await door(local,'undo',{planId:driftPlan.planId});assert.ok(driftUndo.status>=400||driftUndo.value.job?.state!=='undone');assert.equal((await local.get('workflows/'+drift.id)).name,'Owner changed draft');
 }finally{await local.close()}
 const declared='https://receiver.example';
 const execution=await harness(declared,{edge:async request=>{if(new URL(request.url).origin!==declared)return undefined;const headers=new Headers(request.headers);headers.delete('content-length');return fetch(target+new URL(request.url).pathname,{method:request.method,headers,body:await request.arrayBuffer()})}});try{
  const good=graphExport(declared,'synthetic-crank-5'),badType=graphExport(declared,'synthetic-crank-6');badType.name='Synthetic strict condition refusal';Object.assign(badType.nodes[1].parameters.assignments.assignments[0],{type:'string',value:'8'});
  const loop=loopExport(declared),filtered=graphExport(declared,'synthetic-crank-filter');filtered.name='Synthetic native filter';filtered.nodes[2].type='n8n-nodes-base.filter';filtered.connections.n2.main.splice(1,1);filtered.nodes.splice(5,1);
  const p=await doorImport(execution,JSON.stringify([good,badType,loop,filtered,dateExport(declared),switchExport(declared),{...reusedFallbackSwitchExport(declared,'synthetic-crank-parallel'),name:'Synthetic parallel Switch'}])),w=(await execution.get('workflows')).find(w=>w.name===good.name);
  await execution.post('workflows/'+w.id+'/publish',{},execution.owner,201);const hook=await execution.post('workflows/'+w.id+'/hooks',{},execution.owner,201);
  for(const amount of [8,2]){
   const before=requests.length,message='synthetic-crank-'+amount;
   const sent=await deliver(execution,hook.url,{method:'POST',headers:{'content-type':'application'+'/'+'json','x-event-id':message},body:JSON.stringify({amount,message})});assert.equal(sent.status,200,sent.text);
   const list=(await execution.get('workflow-runs?workflow='+w.id)).runs;let run=await execution.get('workflow-runs/'+list[0].id);
   run=await settled(execution,run.id);if(run.status==='waiting'){await execution.tick();run=await settled(execution,run.id)}
   assert.equal(run.status,'succeeded',JSON.stringify(run));assert.equal(requests.length,before+1);assert.deepEqual(JSON.parse(requests.at(-1).text),{amount,message});
   assert.ok(run.steps.some(s=>s.step_id===(amount>5?'n4':'n5')));
  }
  const strict=(await execution.get('workflows')).find(w=>w.name===badType.name);await execution.post('workflows/'+strict.id+'/publish',{},execution.owner,201);const strictHook=await execution.post('workflows/'+strict.id+'/hooks',{},execution.owner,201),count=requests.length;
  await deliver(execution,strictHook.url,{method:'POST',headers:{'content-type':'application'+'/'+'json'},body:JSON.stringify({message:'synthetic-crank-7'})});
  const strictRun=await settled(execution,(await execution.get('workflow-runs?workflow='+strict.id)).runs[0].id);assert.equal(strictRun.status,'failed');assert.equal(strictRun.error.category,'type_mismatch');assert.equal(requests.length,count,'strict source types never silently coerce into an outbound branch');
  // Native loops and immutable embedded children run against the same actual receiver.
  const lw=(await execution.get('workflows')).find(w=>w.name===loop.name),ld=await execution.get('workflows/'+lw.id);
  assert.equal(ld.draft.settings.n8n_subflow_pins.length,1);assert.match(ld.draft.settings.n8n_subflow_pins[0].digest,/^[a-f0-9]{64}$/);
  await execution.restart();assert.deepEqual((await execution.get('workflows/'+lw.id)).draft,ld.draft);
  await execution.post('workflows/'+lw.id+'/publish',{},execution.owner,201);const lh=await execution.post('workflows/'+lw.id+'/hooks',{},execution.owner,201);
  for(const messages of [['synthetic-crank-10','synthetic-crank-11'],[]]){
   const before=requests.length;
   await deliver(execution,lh.url,{method:'POST',headers:{'content-type':'application'+'/'+'json'},body:JSON.stringify({messages})});
   const run=await settled(execution,(await execution.get('workflow-runs?workflow='+lw.id)).runs[0].id);
   assert.equal(run.status,'succeeded',JSON.stringify(run));assert.deepEqual(requests.slice(before).map(r=>JSON.parse(r.text)),messages.map(message=>({message})));
  }
  const beforeFailure=requests.length;mode='reject';
  try{await deliver(execution,lh.url,{method:'POST',headers:{'content-type':'application'+'/'+'json'},body:JSON.stringify({messages:['synthetic-crank-17','synthetic-crank-18']})});assert.equal((await settled(execution,(await execution.get('workflow-runs?workflow='+lw.id)).runs[0].id)).status,'failed');assert.equal(requests.length,beforeFailure+1,'serial source loop stops before the second item after failure')}finally{mode='ok'}
  const beforeTypeFailure=requests.length;await deliver(execution,lh.url,{method:'POST',headers:{'content-type':'application'+'/'+'json'},body:JSON.stringify({messages:[{value:'synthetic-crank-20'}]})});const typedRun=await settled(execution,(await execution.get('workflow-runs?workflow='+lw.id)).runs[0].id);assert.equal(typedRun.status,'failed');assert.equal(typedRun.error.category,'type_mismatch');assert.equal(requests.length,beforeTypeFailure);
  const countBefore=requests.length;
  await deliver(execution,lh.url,{method:'POST',headers:{'content-type':'application'+'/'+'json'},body:JSON.stringify({messages:Array(1001).fill('synthetic-crank-12')})});
  assert.equal((await settled(execution,(await execution.get('workflow-runs?workflow='+lw.id)).runs[0].id)).status,'failed');assert.equal(requests.length,countBefore);
  await doneLoopJourney(declared);
  await streamLoopJourney(declared);
  for(const mutate of [
   v=>v.nodes[3].parameters.batchSize=2,
   v=>v.nodes[3].parameters.options.reset=true,
   v=>v.connections.n3.main[0]=[{node:'n5',type:'main',index:0}],
   v=>v.nodes[4].parameters={source:'database',workflowId:'synthetic-crank-13'},
   v=>{v.nodes[4].type='n8n-nodes-base.code';v.nodes[4].parameters={jsCode:'globalThis.crankInjected = 1'}},
   v=>v.nodes[5].credentials={httpHeaderAuth:{id:'synthetic-crank-14',name:'Reference only'}},
  ]){
   const bad=loopExport(declared,'synthetic-crank-'+crypto.randomUUID());mutate(bad);
   const isolated=await harness(declared);try{const rejected=await doorPlan(isolated,JSON.stringify(bad));assert.equal(rejected.status,200,rejected.text);assert.equal(rejected.value.rejected.length,1);
   assert.ok(rejected.value.diagnostics.some(d=>d.message?.includes('Manual conversion')));await door(isolated,'undo',{planId:rejected.value.planId});}finally{await isolated.close()}
  }
  // Filter preserves its input on a passing condition and stops all downstream work otherwise.
  const fw=(await execution.get('workflows')).find(w=>w.name===filtered.name);
  await execution.post('workflows/'+fw.id+'/publish',{},execution.owner,201);const fh=await execution.post('workflows/'+fw.id+'/hooks',{},execution.owner,201);
  for(const amount of [9,1]){const before=requests.length;await deliver(execution,fh.url,{method:'POST',headers:{'content-type':'application'+'/'+'json'},body:JSON.stringify({amount,message:'synthetic-crank-15'})});let run=await settled(execution,(await execution.get('workflow-runs?workflow='+fw.id)).runs[0].id);if(run.status==='waiting'){await execution.tick();run=await settled(execution,run.id)}assert.equal(run.status,amount>5?'succeeded':'stopped_by_filter');assert.equal(requests.length,before+(amount>5?1:0))}
  for(const parallel of [false,true]){
   const sw=(await execution.get('workflows')).find(w=>w.name===(parallel?'Synthetic parallel Switch':'Synthetic native Switch'));
   await execution.post('workflows/'+sw.id+'/publish',{},execution.owner,201);const sh=await execution.post('workflows/'+sw.id+'/hooks',{},execution.owner,201);
   for(const amount of [9,1]){const before=requests.length;await deliver(execution,sh.url,{method:'POST',headers:{'content-type':'application'+'/'+'json'},body:JSON.stringify({amount,message:'synthetic-crank-19'})});const run=await settled(execution,(await execution.get('workflow-runs?workflow='+sw.id)).runs[0].id);assert.equal(run.status,'succeeded',JSON.stringify(run));assert.equal(requests.length,before+(parallel&&amount>5?2:1));assert.ok(run.steps.some(s=>s.step_id===(amount>5||parallel?'n3':'n5')));for(const request of requests.slice(before))assert.deepEqual(JSON.parse(request.text),{amount,message:'synthetic-crank-19'})}
  }
  const invalidSwitch=await harness(declared);try{
   for(const change of [v=>v.nodes[2].parameters.mode='expression',v=>v.nodes[2].parameters.options.looseTypeValidation=true,v=>v.nodes[2].parameters.options.fallbackOutput=99]){const bad=switchExport(declared);change(bad);const rejected=await doorPlan(invalidSwitch,JSON.stringify(bad));assert.equal(rejected.status,200,rejected.text);assert.equal(rejected.value.rejected.length,1);await door(invalidSwitch,'undo',{planId:rejected.value.planId})}
  }finally{await invalidSwitch.close()}
  const dw=(await execution.get('workflows')).find(w=>w.name==='Synthetic native date formatting');
  await execution.post('workflows/'+dw.id+'/publish',{},execution.owner,201);const dh=await execution.post('workflows/'+dw.id+'/hooks',{},execution.owner,201);
  for(const [date,expected] of [['2026-07-01T01:30:00Z','2026-06-30'],[null,null],['invalid',undefined]]){const before=requests.length;await deliver(execution,dh.url,{method:'POST',headers:{'content-type':'application'+'/'+'json'},body:JSON.stringify({date})});const run=await settled(execution,(await execution.get('workflow-runs?workflow='+dw.id)).runs[0].id);assert.equal(run.status,expected===undefined?'failed':'succeeded',JSON.stringify(run));assert.equal(requests.length,before+(expected===undefined?0:1));if(expected!==undefined)assert.deepEqual(JSON.parse(requests.at(-1).text),{date:expected})}
  const undo=await door(execution,'undo',{planId:p.planId});assert.ok(undo.status>=400||undo.value.job?.state!=='undone');assert.ok(await execution.get('workflows/'+w.id));
 }finally{await execution.close()}
});

test('CLI archive compatibility and destination custody', cliArchiveJourney);

test('Business archive restore requires fresh role bindings and honors roster retirement', businessArchiveJourney);

test('BASE-003 DATA-001: complete portable inventory, inactive restore, explicit per-run adoption and atomic refusal',async()=>{
 await restoreJourney();
 const archiveFlow=await h.flow('Archive fixture independent of test order');await h.run(archiveFlow);
 const exported=await h.send('/api/crank/data/export',{},h.owner);assert.equal(exported.status,200,exported.text);
 const lines=exported.text.trim().split('\n').map(JSON.parse),manifest=lines[0];assert.ok(!manifest.tables.some(x=>x.name==='crank_tokens'));assert.ok(!manifest.tables.some(x=>x.name==='oa_sessions'));
 const other=await harness(target);try{
  await other.post('data/restore',{archive:exported.text,confirm:'RESTORE'});
  const restored=await other.get(),original=await h.get();assert.equal(restored.runs.length,original.runs.length);assert.equal(restored.flows.length,original.flows.length);assert.ok(restored.flows.every(f=>f.status==='draft'));assert.equal(restored.tokens.length,0);assert.equal((await other.get('imports')).length,(await h.get('imports')).length);
  await other.post('data/restore',{archive:exported.text,confirm:'RESTORE'},other.owner,409);
 }finally{await other.close()}
 const empty=await harness(target);try {await empty.post('data/restore',{archive:exported.text.replace('Harbour Workshop','Tampered Workshop'),confirm:'RESTORE'},empty.owner,400);assert.equal((await empty.get()).runs.length,0)}finally{await empty.close()}
});

test('erasure deletes input and decisions, blocks redelivery, and fences an older archive',async()=>{
 const isolated=await harness(target);try{
  const f=await isolated.flow('Erase customer callback'),r=await isolated.run(f,'erase-event',{customer:'Erase me'});await isolated.post(`runs/${r.id}/reject`);
  const exported=await isolated.send('/api/crank/data/export',{},isolated.owner);assert.equal(exported.status,200,exported.text);
  await isolated.post('data/erase',{run_id:r.id,confirm:'ERASE'},isolated.owner,409);await isolated.post(`flows/${f.id}/pause`);
  const erased=await isolated.post('data/erase',{run_id:r.id,confirm:'ERASE'});assert.equal(erased.phase,'complete');const state=await isolated.get();assert.equal(state.runs.length,0);assert.equal(state.approvals.length,0);assert.ok(!JSON.stringify(erased).includes('Erase me'));
  await isolated.post(`flows/${f.id}/activate`);await isolated.post(`flows/${f.id}/runs`,{event_id:'erase-event',input:{}},isolated.owner,409);
  const later=await isolated.send('/api/crank/data/export',{},isolated.owner);assert.equal(later.status,200,later.text);assert.ok(!later.text.includes('Erase me'));assert.ok(JSON.parse(later.text.split('\n')[0]).journal.length>0);
  const empty=await harness(target);try {
   const restored=await empty.send('/api/crank/data/restore',{archive:exported.text,journal:later.text,confirm:'RESTORE'},empty.owner);assert.equal(restored.status,409);assert.match(restored.text,/erasure_epoch|erased_row/);assert.equal((await empty.get()).runs.length,0);
  }finally{await empty.close()}
 }finally{await isolated.close()}
});

test('Reviewed n8n Sheets triggers retain named columns and explicit fresh comparison bindings', async()=>{const {n8nSheetsTriggerJourney}=await import('./n8n-sheets-trigger-journey.mjs');await n8nSheetsTriggerJourney()});
