/** WORK-005 public workflow and real Linux executor dependency journey. */
import assert from 'node:assert/strict';
import {mkdir,symlink,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {linuxExecutor} from './executor-fixture.mjs';
import {harness} from './harness.mjs';
import {connection,publish,startRun,stepOf,until} from './kit.mjs';

const executor=await linuxExecutor({quota:false,async provisionPythonBundle(bundle){
 for(const [name,targetVersion,installedVersion] of [
  ['crank-fixture','1.2.3','1.2.3'],
  ['crank-fixture','2.0.0','2.0.0'],
  ['crank-fixture','4.0.0','2.0.0'],
  ['unselected-fixture','1.2.3','1.2.3'],
 ]){
  const moduleName=name.replaceAll('-','_');
  const pkg=join(bundle,name,targetVersion,moduleName);
  const info=join(bundle,name,targetVersion,`${moduleName}-${installedVersion}.dist-info`);
  await mkdir(pkg,{recursive:true});
  await mkdir(info);
  await writeFile(join(pkg,'__init__.py'),`VERSION = "${installedVersion}"\ndef normalize(value):\n    return value.strip()\n`);
  await writeFile(join(info,'METADATA'),`Metadata-Version: 2.1\nName: ${name}\nVersion: ${installedVersion}\n`);
 }
 await mkdir(join(bundle,'crank-fixture','5.0.0'));
 await symlink('1.2.3',join(bundle,'crank-fixture','3.0.0'));
}});
const submitted=[];
let h;
try{
 h=await harness('https://unused.example',{edge:async request=>{
  const url=new URL(request.url);
  if(url.hostname!=='executor.example')return undefined;
  const body=request.method==='POST'?await request.text():undefined;
  if(body!==undefined)submitted.push({path:url.pathname,job:JSON.parse(body)});
  return fetch(executor.origin+url.pathname,{method:request.method,headers:{authorization:request.headers.get('authorization'),'content-type':'application/json'},body});
 }});
 const setup=await h.mf.dispatchFetch(h.origin+'/setup',{method:'POST',redirect:'manual',headers:{origin:h.origin,cookie:h.owner,'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({confirm:'yes'})});
 assert.equal(setup.headers.get('location'),'/app');
 const account=await connection(h,{app:'http',label:'Harbour owned Linux code service',auth_kind:'bearer',domains:['executor.example'],secret:{token:executor.token}});
 const graph=(dependencies,source,language='python')=>({trigger:{type:'manual'},steps:[
  {id:'normalize',type:'code',connection_id:account.id,executor_url:'https://executor.example',language,source,input:{customer:'{{trigger.input.customer}}'},timeout_ms:5000,memory_mb:language==='python'?128:512,allowed_egress:[],dependencies},
  {id:'finish',type:'map',input:{version:'{{steps.normalize.output.version}}',customer:'{{steps.normalize.output.customer}}'}},
 ]});
 const source=`import os
from crank_fixture import VERSION, normalize

def main(input):
    return {'version': VERSION, 'customer': normalize(input['customer']),
            'mounted': os.listdir('/dependencies'),
            'readonly': bool(os.statvfs('/dependencies/crank-fixture').f_flag & os.ST_RDONLY)}`;
 const pins={Crank_Fixture:'1.2.3'};
 for(const [dependencies,language] of [
  [{'crank-fixture':'1.*'},'python'],
  [{'crank-fixture':'>=1.2.3'},'python'],
  [{'crank-fixture':'https://packages.example/a.whl'},'python'],
  [{'crank-fixture':'{{trigger.input.version}}'},'python'],
  [{'../crank-fixture':'1.2.3'},'python'],
  [{'crank-fixture':'1.2.3',Crank_Fixture:'2.0.0'},'python'],
  [pins,'javascript'],
 ]){
  const response=await h.send('/api/crank/workflows',{name:'Invalid package pins',graph:graph(dependencies,source,language)},h.owner);
  assert.equal(response.status,422,response.text);
 }
 const workflow=await publish(h,'Harbour Workshop — use the pinned Python package',graph(pins,source));
 assert.deepEqual((await h.get(`workflows/${workflow.id}/versions/1`)).graph.steps[0].dependencies,pins);
 const inspector=await h.send(`/app/workflows/${workflow.id}?step=normalize`,undefined,h.owner);
 assert.equal(inspector.status,200);
 assert.match(inspector.text,/<summary>Pinned Python dependencies<\/summary>.*Crank_Fixture.*1\.2\.3/);
 const inventory=await h.get('data/flows');
 assert.ok(inventory.flows.some(flow=>flow.kind==='code'&&flow.recipients.includes('https://executor.example')&&flow.fields.includes('Python dependency names and versions')));
 assert.ok(!JSON.stringify(inventory).includes('Crank_Fixture'));
 await h.post(`workflows/${workflow.id}/draft`,{graph:graph({'crank-fixture':'2.0.0'},source)});
 const input={customer:'  Harbour Workshop & Supply  '};
 const run=await startRun(h,workflow,input);
 assert.equal(run.status,'waiting',JSON.stringify(run.error));
 const id=run.executor_tasks[0].id,path='/tasks/'+id;
 const terminal=async path=>until(async()=>{
  const {value}=await executor.call(path);
  return ['succeeded','failed','cancelled','interrupted'].includes(value.status)&&value;
 },'dependency task terminal status',10000);
 const remote=await terminal(path);
 assert.equal(remote.status,'succeeded',JSON.stringify(remote));
 const {mounted,readonly,...result}=remote.output;
 assert.deepEqual(mounted,['crank-fixture']);
 assert.equal(readonly,true);
 assert.deepEqual(result,{version:'1.2.3',customer:'Harbour Workshop & Supply'});
 assert.equal(submitted.length,1);
 assert.deepEqual(submitted[0].job.dependencies,pins);
 await executor.restart(true);
 await h.restart();
 await h.tick(Date.now()+61000);
 const done=await h.get('workflow-runs/'+run.id);
 assert.equal(done.status,'succeeded',JSON.stringify(done.error));
 assert.equal(done.executor_tasks[0].id,id);
 assert.equal(stepOf(done,'normalize').output.task_id,id);
 assert.deepEqual(stepOf(done,'finish').output,result);
 assert.deepEqual(submitted.map(task=>task.path),[path],'restart polls the original task without submitting again');
 assert.deepEqual((await executor.call(path,submitted[0].job)).value,remote);
 assert.equal((await executor.call(path,{...submitted[0].job,dependencies:{'crank-fixture':'2.0.0'}})).status,409);
 for(const version of ['9.0.0','3.0.0','4.0.0','5.0.0']){
  const unavailable=await publish(h,'Harbour Workshop — unavailable Python version '+version,graph({'crank-fixture':version},'def main(input): return {"ran": True}'));
  const rejected=await startRun(h,unavailable,input);
  const rejectedPath='/tasks/'+rejected.executor_tasks[0].id;
  const failure=await terminal(rejectedPath);
  assert.equal(failure.status,'failed',`Python pin ${version} should be unavailable`);
  assert.equal(failure.error.category,'dependency_unavailable');
  assert.equal(Object.hasOwn(failure,'output'),false,'the source would return output if run');
  await h.tick(Date.now()+61000);
  const failed=await h.get('workflow-runs/'+rejected.id);
  assert.equal(failed.status,'failed');
  assert.equal(stepOf(failed,'normalize').error.executor_error_category,'dependency_unavailable');
  assert.equal(stepOf(failed,'finish'),undefined);
  const history=await h.send('/app/workflow-runs/'+failed.id,undefined,h.owner);
  assert.equal(history.status,200);
  assert.match(history.text,/dependency_unavailable/);
 }
 console.log('WORK-005 PASS: published exact package import, unavailable versions refused before execution, and task identity preserved across Worker and Linux service restarts.');
}finally{await h?.close();await executor.close()}
