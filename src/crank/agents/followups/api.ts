import { authorize, requireWriteOrigin } from '../../access'
import { body, CrankError, json, requireValue, type CrankEnv } from '../../model'
import { answerCollectRequest, collectRequestDetail } from '../../workflows/runs'
import { assignCollectRequest } from './collect-assignments'
import { createFollowup, readFollowups, readInbox, revokeFollowup, savePersonCalendar } from './store'

/** In-app follow-ups and the native member's assigned data requests. */
export async function followupApi(request:Request,env:CrankEnv):Promise<Response|null> {
 const path=new URL(request.url).pathname,root='/api/crank/followups'
 const dataRequest=/^\/api\/crank\/inbox\/data-requests\/([^/]+)$/.exec(path)
 if(path!==root && !path.startsWith(root+'/') && path!=='/api/crank/inbox' && !dataRequest)return null
 try {
  const actor=await authorize(request,env)
  if(request.method==='GET' && path===root)return json(await readFollowups(env,actor))
  if(request.method==='GET' && path==='/api/crank/inbox')return json(await readInbox(env,actor))
  if(request.method==='GET' && dataRequest)return json(await collectRequestDetail(env,actor,decodeURIComponent(dataRequest[1])))
  requireValue(request.method==='POST','Method not allowed',405)
  requireWriteOrigin(request,env,actor)
  if(dataRequest)return json(await answerCollectRequest(env,actor,decodeURIComponent(dataRequest[1]),await body(request)))
  if(path===root+'/collect-assignment')return json(await assignCollectRequest(env,actor,await body(request)))
  if(path===root)return json(await createFollowup(env,actor,await body(request)),201)
  const person=/^\/api\/crank\/followups\/people\/([^/]+)$/.exec(path)
  if(person)return json(await savePersonCalendar(env,actor,decodeURIComponent(person[1]),await body(request)))
  const revoke=/^\/api\/crank\/followups\/([^/]+)\/revoke$/.exec(path)
  if(revoke)return json(await revokeFollowup(env,actor,decodeURIComponent(revoke[1])))
  return json({error:'Follow-up door not found'},404)
 } catch(error) {
  if(error instanceof CrankError)return json({error:error.message},error.status)
  const status=(error as {status?:number}).status
  return json({error:'Follow-up operation could not be confirmed'},status && status>=400 && status<500?status:503)
 }
}
