import assert from 'node:assert/strict';
import {createServer} from 'node:net';
import {mkdtemp,readFile,readdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {unstable_splitSqlQuery} from 'wrangler';
import {archiveMigrationSource,archiveSqliteSource} from '../scripts/archive-migrations.mjs';

export async function freePort() { const s=createServer();await new Promise(r=>s.listen(0,'127.0.0.1',r)); const port=s.address().port; await new Promise(r=>s.close(r));return port; }
let bundle;
const migrationSources=new Map();
function archiveMigrationPlugin(extraMigrations=[]) {
  return {name:'archive-migrations',setup(plugin){
    plugin.onLoad({filter:/sql-asm\.js$/},async()=>({contents:await archiveSqliteSource(),loader:'js'}));
    plugin.onLoad({filter:/archive-migration-history\.ts$/},async()=>{
      const key=JSON.stringify(extraMigrations);
      if(!migrationSources.has(key))migrationSources.set(key,archiveMigrationSource(extraMigrations));
      return {contents:await migrationSources.get(key),loader:'js'};
    });
  }};
}
const bundleOptions={entryPoints:['tests/worker.ts'],bundle:true,write:false,format:'esm',platform:'neutral',conditions:['workerd','worker','browser'],plugins:[archiveMigrationPlugin()],external:['node:*','cloudflare:*'],target:'es2023'};
async function companyBundle(company) {
  const fixtures = {
    name: 'company-installation',
    setup(plugin) {
      plugin.onLoad({ filter: /src[\\/]first-run\.json$/ }, () => ({ loader: 'json', contents: JSON.stringify({ content: company }) }));
      plugin.onLoad({ filter: /src[\\/]branding\.json$/ }, async ({ path }) => ({
        loader: 'json', contents: JSON.stringify({ ...JSON.parse(await readFile(path, 'utf8')), name: company.name }),
      }));
      // The installed Worker owns these routes. Only Start's Vite-generated
      // fallback entry is unavailable in the esbuild harness.
      plugin.onResolve({ filter: /^@tanstack\/react-start\/server-entry$/ }, () => ({ path: 'start', namespace: 'company-installation' }));
      plugin.onLoad({ filter: /^start$/, namespace: 'company-installation' }, () => ({
        contents: 'export default { fetch: () => new Response(null, { status: 404 }) }',
      }));
    },
  };
  return (await build({ ...bundleOptions, entryPoints: ['src/server.ts'], plugins: [archiveMigrationPlugin(), fixtures] })).outputFiles[0].text;
}
async function installedGustoBundle(version) {
  assert.match(version,/^\d+$/);
  return (await build({...bundleOptions,plugins:[archiveMigrationPlugin(),{name:'installed-provider-definition',setup(plugin){plugin.onLoad({filter:/gusto-version\.ts$/},async({path})=>({contents:(await readFile(path,'utf8')).replace(/GUSTO_CONNECTOR_VERSION = '\d+'/,`GUSTO_CONNECTOR_VERSION = '${version}'`),loader:'ts'}))}}]})).outputFiles[0].text;
}
// Pause only the scheduling boundary in a test-built Worker. Requests still use
// the native workflow, retention and erasure doors and the real D1 transaction.
async function digestBarrierBundle() {
  return (await build({...bundleOptions,plugins:[archiveMigrationPlugin(),{name:'digest-commit-barrier',setup(plugin){
    plugin.onLoad({filter:/engine[\/]steps[\/]digest\.ts$/},async({path})=>{
      const contents=await readFile(path,'utf8'),boundary='const changes=await ctx.env.DB.batch(jobs)';
      assert.ok(contents.includes(boundary),'the fixture must pause before the native commit');
      return {contents:contents.replace(boundary,"await fetch('https://digest-barrier.example/before-commit'); "+boundary),loader:'ts'};
    });
  }}]})).outputFiles[0].text;
}
// Pause a token's preparation immediately before the native authority transaction.
async function agentScopeBarrierBundle() {
  return (await build({...bundleOptions,plugins:[archiveMigrationPlugin(),{name:'agent-scope-commit-barrier',setup(plugin){
    plugin.onLoad({filter:/crank[\/]access\.ts$/},async({path})=>{
      const contents=await readFile(path,'utf8'),boundary='  const guard = id(), fence = authority(actor, mode)';
      assert.equal(contents.split(boundary).length,2);
      return {contents:contents.replace(boundary,"  if(actor.tokenId && mode==='prepare') await fetch('https://agent-scope-commit.example/before-commit');\n"+boundary),loader:'ts'};
    });
  }}]})).outputFiles[0].text;
}
async function pickerBarrierBundle() {
  return (await build({...bundleOptions,plugins:[archiveMigrationPlugin(),{name:'picker-selection-commit-barrier',setup(plugin){
    plugin.onLoad({filter:/workflows[\/]store\.ts$/},async({path})=>{
      const contents=await readFile(path,'utf8'),boundary='let results:D1Result[]';
      assert.equal(contents.split(boundary).length,2);
      return {contents:contents.replace(boundary,"if(extraAudit?.action==='custom.picker_select') await fetch('https://picker-commit.example/before-save'); "+boundary),loader:'ts'};
    });
  }}]})).outputFiles[0].text;
}
// Expose only scheduling boundaries; all decisions still use the native HTTP
// routes and the real D1 transaction, with provider fakes at the network edge.
async function appCustodyBarrierBundle() {
  const boundaries=new Map([
    ['app-poll.ts',["  return { events, snapshots, guard:",'poll']],
    ['app-subjects.ts',["  await guardedBatch(env, actor, 'owner', [",'erase']],
    ['app-retention.ts',["      await env.DB.batch([",'expire']],
  ]);
  return (await build({...bundleOptions,plugins:[archiveMigrationPlugin(),{name:'app-custody-commit-barrier',setup(plugin){
    plugin.onLoad({filter:/triggers[\/]app-(poll|subjects|retention)\.ts$/},async({path})=>{
      const name=path.split(/[\/]/).at(-1),[boundary,action]=boundaries.get(name),contents=await readFile(path,'utf8');
      assert.equal(contents.split(boundary).length,2,'one native app custody boundary');
      return {contents:contents.replace(boundary,`  await fetch('https://app-custody.example/${action}');\n`+boundary),loader:'ts'};
    });
  }}]})).outputFiles[0].text;
}
// A test-built persistence fault interrupts only the door outcome write. The
// native route and D1 transaction run unchanged and are observable beforehand.
async function agentRecoveryBundle() {
  return (await build({...bundleOptions,plugins:[archiveMigrationPlugin(),{name:'agent-outcome-persistence-fault',setup(plugin){
    plugin.onLoad({filter:/agent-door[\/]execution\.ts$/},async({path})=>{
      let contents=await readFile(path,'utf8');
      // Base 0.2.104 guards null before preparing the protected outcome write.
      // Interrupt the same persistence boundary after that guard; keep every recovery assertion.
      const save='  if (key === null) return';
      assert.equal(contents.split(save).length,2);
      contents=contents.replace(save,save+`\n  if (!(await fetch('https://agent-recovery.example/outcome', {method:'POST',body:key})).ok) throw new Error('Simulated door outcome persistence interruption');`);
      const run='    const value = await tool.run(args, context(rt, principal, door, effects, approvers))';
      assert.equal(contents.split(run).length,2);
      contents=contents.replace(run,`    if (principal.idempotencyKey && !(await fetch('https://agent-recovery.example/native', {method:'POST',body:principal.idempotencyKey})).ok) throw new Error('Simulated interruption before native mutation');\n`+run);
      return {contents,loader:'ts'};
    });
  }}]})).outputFiles[0].text;
}
// Pause a reviewed native preparation immediately before its real transaction.
async function nativePreparationBarrierBundle() {
  return (await build({...bundleOptions,plugins:[archiveMigrationPlugin(),{name:'native-preparation-commit-barrier',setup(plugin){
    plugin.onLoad({filter:/workflows[\/]store\.ts$/},async({path})=>{
      const contents=await readFile(path,'utf8'),boundary="  const results = await guardedBatch(env, actor, 'prepare', [";
      assert.equal(contents.split(boundary).length,2,'one native creation transaction');
      return {contents:contents.replace(boundary,"  if (actor.agentDoor && env.CRANK_AGENT_ATTRIBUTION?.approvers?.length) await fetch('https://native-preparation.example/before-commit');\n"+boundary),loader:'ts'};
    });
  }}]})).outputFiles[0].text;
}
/** `edge` fakes third-party APIs at the network edge: a function from Request to a Response, or undefined to use the real network. */
export async function harness(target,{emitted=false,edge,mailEdge,quoteCosts=true,bindings={},clock,digestCommitBarrier=false,appCustodyBarrier=false,nativePreparationBarrier=false,beforeTeamMigration=false,beforeMigration,emailTransport=false,agentRecoveryFault=false,agentScopeCommitBarrier=false,extraMigrations=[],company}={}) {
  bundle ??= (await build(bundleOptions)).outputFiles[0].text;
  const port=await freePort(),origin=`http://127.0.0.1:${port}`,directory=await mkdtemp(join(tmpdir(),'crank-tests-'));
  const mail=[];
  const emittedModules=emitted?[{type:'ESModule',path:resolve('dist/server/index.js')},...(await readdir('dist/server/assets')).filter(p=>p.endsWith('.js')).map(p=>({type:'ESModule',path:resolve('dist/server/assets',p)}))]:null;
  // Keep URL and Host on the stable public origin across restarts, while workerd
  // atomically allocates its private listener. Probing then rebinding races CI.
  bindings=typeof bindings==='function'?bindings(origin):bindings;
  const legacyOptions={unsafeTriggerHandlers:emailTransport,host:'127.0.0.1',port:0,upstream:origin,...(emitted?{modules:emittedModules,modulesRoot:resolve('dist/server')}:{modules:true,script:bundle}),outboundService:async request=>{if(new URL(request.url).hostname==='api.resend.com'){mail.push(await request.json());const reply=mailEdge&&await mailEdge(request,mail.at(-1));if(reply)return reply;return new Response(JSON.stringify({id:'test-mail-'+mail.length}),{headers:{'content-type':'application/json'}})}const faked=edge&&await edge(request);if(faked)return faked;// fetch derives Content-Length from the body; forwarding the Worker's copy duplicates it, which
  // the undici dispatcher miniflare installs process-wide rejects before the receiver sees the request.
  const {'content-length':_,...headers}=Object.fromEntries(request.headers);return fetch(request.url,{method:request.method,headers,body:['GET','HEAD'].includes(request.method)?undefined:await request.arrayBuffer(),redirect:'manual'})},compatibilityDate:'2026-09-08',compatibilityFlags:['nodejs_compat'],d1Databases:{DB:'crank'},bindings:{AUTH_ORIGIN:origin,AUTH_LOCAL:'true',OWNER_EMAIL:'owner@example.test',SESSION_SECRET:'test-session-secret-01234567890123456789',SETUP_TOKEN:'synthetic-test-owner-claim-01234567890123456789',MAIL_PROVIDER:'resend',MAIL_API_KEY:'example-resend-test-key',MAIL_FROM:'Crank <auth@example.test>',RER_DEV_KEY:'test-dev-gate-0123456789012345678901234567890123',CRANK_TARGET_ORIGIN:target,...bindings}};
  const optionsFor=script=>({...convertV4MiniflareOptions({...legacyOptions,...(!emitted?{script}:{})}),resourcePersistencePath:directory});
  const selectedBundle=company?await companyBundle(company):agentScopeCommitBarrier?await agentScopeBarrierBundle():extraMigrations.length?(await build({...bundleOptions,plugins:[archiveMigrationPlugin(extraMigrations)]})).outputFiles[0].text:nativePreparationBarrier?await nativePreparationBarrierBundle():agentRecoveryFault?await agentRecoveryBundle():appCustodyBarrier?await appCustodyBarrierBundle():digestCommitBarrier?await digestBarrierBundle():bundle;
  const atClock=(script,time)=>time ? `const RealDate=Date; globalThis.Date=class extends RealDate { constructor(...args) { super(...(args.length?args:[${Date.parse(time)}])); } static now(){return ${Date.parse(time)}} };\n`+script : script;
  let currentBundle=atClock(selectedBundle,clock);
  let mf=new Miniflare(optionsFor(currentBundle));
  try {
    let db=await mf.getD1Database('DB');
    await db.prepare('CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)').run();
    const migrations=await Promise.all((await readdir('migrations/core')).filter(x=>x.endsWith('.sql') && (!beforeTeamMigration || x!=='0080_team_grants.sql') && (!beforeMigration || x<beforeMigration)).sort().map(async name=>({name,sql:await readFile('migrations/core/'+name,'utf8')})));
    for(const {name,sql} of [...migrations,...extraMigrations].sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0)) {
      await db.batch([...unstable_splitSqlQuery(sql).map(sql=>db.prepare(sql)),db.prepare('INSERT INTO d1_migrations(name) VALUES (?)').bind(name)]);
    }
    const send=async(path,body,cookie='',headers={})=>{
      const response=await mf.dispatchFetch(origin+path,{method:body===undefined?'GET':'POST',redirect:'manual',headers:{host:new URL(origin).host,origin,'content-type':'application/json',cookie,...headers},...(body===undefined?{}:{body:JSON.stringify(body)})});
      // Name the public door if the Worker transport interrupts its response.
      let text;
      try { text=await response.text() } catch(error) { throw new Error(`${new URL(path,origin).pathname}: response body interrupted (${error.cause?.code ?? error.message}; length=${response.headers.get('content-length')}; encoding=${response.headers.get('content-encoding')}; transfer=${response.headers.get('transfer-encoding')})`,{cause:error}) }
      let value;try{value=JSON.parse(text)}catch{value=text}
      return {status:response.status,value,text,cookie:response.headers.get('set-cookie')?.split(';')[0],headers:response.headers};
    };
    const boot=await send('/auth/bootstrap',{token:'synthetic-test-owner-claim-01234567890123456789',displayName:'Harbour owner'});assert.equal(boot.status,303,boot.text);
    const owner=boot.cookie;
    let starter, starterSetup;
    const independentStarter=async()=>{
      if(starter)return starter;
      // Concurrent run starts share one native invitation and session setup.
      return starterSetup ??= (async()=>{
      // Use a separate native session for owner invitation so the fixture owner's sensitive-action proof stays untouched.
      assert.equal((await send('/auth/magic-link',{email:'owner@example.test',returnTo:'/app'})).status,202);
      const linkToken=()=>new URL(mail.at(-1).html.match(/href="([^"]*\/auth\/confirm\?token=[^"]+)"/)[1].replaceAll('&amp;','&'),origin).searchParams.get('token');
      const inviter=(await send('/auth/confirm',{token:linkToken()})).cookie;
      const step=await send('/auth/step-up',{action:'owner:transfer'},inviter);assert.equal(step.status,202,step.text);
      assert.equal((await send('/auth/confirm',{token:linkToken()},inviter)).status,303);
      const invited=await send('/auth/invite',{email:'synthetic-crank-starter@example.test',displayName:'Independent run starter',role:'owner'},inviter);
      assert.equal(invited.status,202,invited.text);
      const token=new URL(mail.at(-1).html.match(/href="([^"]*\/auth\/confirm\?token=[^"]+)"/)[1].replaceAll('&amp;','&'),origin).searchParams.get('token');
      const signed=await send('/auth/confirm',{token});assert.equal(signed.status,303,signed.text);starter=signed.cookie;assert.equal((await send('/auth/signout',{},inviter)).status,204);return starter;
      })();
    };
    // Ordinary fixture owners explicitly review zero-cost network test edges before publication.
    // Cost-gate journeys use send() (or quoteCosts:false) so this is never production behavior.
    const zeroCost={components:['orchestration','connectors','models','executors'].map(kind=>({kind,usd_per_run:'0',assumption:'Owner acceptance fixture: local/network test edges do not bill this installation'}))};
    const post=async(path,body={},cookie=owner,status=200,headers={})=>{
      const activation=/^(workflows|flows)\/([^/]+)\/(publish|activate)$/.exec(path);
      if(quoteCosts && activation && cookie===owner && [200,201].includes(status)) {
        const quoted=await send('/api/crank/'+activation[1]+'/'+activation[2]+'/estimate',{cost:zeroCost},owner);
        assert.equal(quoted.status,200,quoted.text);
      }
      if(cookie===owner && /^(workflows|flows)\/[^/]+\/(run|runs)$/.test(path))cookie=await independentStarter();
      // Successful decision fixtures use an independent native owner when the fixture owner started the work.
      const approval=/^(workflow-runs|runs)\/([^/]+)\/approve$/.exec(path);
      if(cookie===owner && ![401,403].includes(status) && approval) {
        const own=await db.prepare(`SELECT 1 FROM ${approval[1]==='runs'?'crank_runs':'crank_wf_runs'} r JOIN oa_operators o ON o.id=r.created_by WHERE r.id=? AND o.email='owner@example.test'`).bind(approval[2]).first();
        if(own)cookie=await independentStarter();
      }
      const r=await send('/api/crank/'+path,body,cookie,headers);assert.equal(r.status,status,`${path}: ${r.text}`);return r.value
    };
    const get=async(path='state',cookie=owner,status=200,headers={})=>{const r=await send('/api/crank/'+path,undefined,cookie,headers);assert.equal(r.status,status,`${path}: ${r.text}`);return r.value};
    const flow=async(name='Support follow-up')=>{const f=await post('flows',{name,source_app:'Support desk',destination_app:'Operations inbox',target_url:target+'/events'},owner,201);await post('flows/'+f.id+'/activate');return f};
    const run=async(f,event='ticket-'+crypto.randomUUID(),input={customer:'Harbour Workshop',task:'Book a callback'})=>post('flows/'+f.id+'/runs',{event_id:event,input},owner,201);
    // The Worker's per-minute Cron pass, at a chosen scheduled time.
    const tick=async(time=Date.now())=>{const worker=await mf.getWorker();await worker.scheduled({scheduledTime:new Date(time),cron:'* * * * *'})};
    return {get mf(){return mf},get db(){return db},mail,origin,owner,independentStarter,send,post,get,flow,run,tick,async migrateTeam(){await db.batch(unstable_splitSqlQuery(await readFile('migrations/core/0080_team_grants.sql','utf8')).map(sql=>db.prepare(sql)));await db.prepare('INSERT INTO d1_migrations(name) VALUES (?)').bind('0080_team_grants.sql').run()},async restart({gustoDefinitionVersion,clock:nextClock,pickerCommitBarrier=false}={}){if(pickerCommitBarrier){assert.equal(emitted,false);currentBundle=await pickerBarrierBundle()}if(nextClock!==undefined){assert.equal(emitted,false);assert.ok(Number.isFinite(Date.parse(nextClock)));currentBundle=atClock(selectedBundle,nextClock)}if(gustoDefinitionVersion!==undefined){assert.equal(emitted,false);currentBundle=await installedGustoBundle(gustoDefinitionVersion)}await mf.dispose();mf=new Miniflare(optionsFor(currentBundle));await mf.ready;db=await mf.getD1Database('DB')},async close(){await mf.dispose();await rm(directory,{recursive:true,force:true})}};
  } catch(error){await mf.dispose();await rm(directory,{recursive:true,force:true});throw error}
}
