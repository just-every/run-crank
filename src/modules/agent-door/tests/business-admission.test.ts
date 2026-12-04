import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { runtime } from './runtime.mjs'
import { decide } from '../policy/decide.ts'

test('a Business token is refused before a policy envelope binds the Business, and a missing settings row stops Business authority', async t => {
 const local = await runtime({ paired: false })
 t.after(() => local.close())
 const token = { token: local.localToken }
 const read = () => local.tool('records.list', {}, token)
 const first = (await read()).result
 assert.equal(first.isError, false, first._meta?.['com.runeditrun/error']?.code)
 assert.equal((await read()).result.isError, false, 'no repeat approval')
 const write = (value: string) => local.tool('records.write', { id: 'standing-operation', value, idempotency_key: value }, token)
 for (const value of ['created', 'updated']) assert.equal((await write(value)).result.isError, false)
 assert.deepEqual(await local.db.prepare('SELECT value,version FROM test_records WHERE id=?').bind('standing-operation').first(), { value: 'updated', version: 2 })
 const policy = (await local.person('/agents/api/policy')).body.document
 for (const cls of ['money', 'gated'] as const) {
   const decision = decide({ document: policy, revision: 0, usageToday: () => 0, call: {
     seed: 'test', agent: 'local', specialist: null, classes: [{ class: cls, facts: { measure: 1 } }],
   } })
   assert.equal(decision.result, 'approval')
   assert.deepEqual(decision.approvers, ['role:owner'])
 }
 const blocked = { ...policy, rules: [{ id: 'company-block', class: '*', do: 'blocked' }], spend: { none: true } }
 const updated = await local.fetch('/agents/api/policy', { method: 'PUT', headers: { cookie: local.c.person.cookie, origin: local.c.origin, 'content-type': 'application/json' }, body: JSON.stringify({ document: blocked }) })
 assert.equal(updated.status, 200)
 assert.equal((await read()).result.isError, true, 'the company policy overrides the local default')
 assert.equal((await write('blocked')).result.isError, true)
 assert.equal((await local.db.prepare('SELECT version FROM test_records WHERE id=?').bind('standing-operation').first()).version, 2)

 const r = await runtime()
 t.after(() => r.close())
 const listed = () => r.mcp('tools/list')
 const pull = async () => {
  const iat = Math.floor(Date.now() / 1000), { issuer, installationId } = r.c.signer
  const signed = await r.sign('rer-agent-decisions+jwt', { v: 1, iss: issuer, aud: r.c.origin, sub: installationId, business: r.c.business, after: 0, limit: 200, iat, exp: iat + 60, jti: randomUUID() })
  const response = await r.post('/api/rer/agent-decisions', { pull: signed })
  await response.body?.cancel()
  return response.status
 }
 // Paired settings, signed token, but no envelope yet: nothing to compare the token's business claim with.
 const unbound = await listed()
 assert.equal(unbound.status, 401)
 assert.match(unbound.headers.get('www-authenticate') ?? '', /resource_metadata=/)
 assert.equal((await r.adopt(null)).status, 200)
 const bound = await listed()
 assert.equal(bound.status, 200)
 assert.deepEqual(bound.result.tools, [])
 assert.equal(await pull(), 200)
 // An install with no settings row was never paired: a missing row is a stopped Business, not a running one.
 // The token also loses its subject mapping (owner_id lives in that row); the signed relay pull proves the stop reader.
 await r.db.prepare('DELETE FROM bs_settings').run()
 const unpaired = await listed()
 assert.equal(unpaired.status, 401)
 assert.match(unpaired.headers.get('www-authenticate') ?? '', /resource_metadata=/)
 assert.equal(await pull(), 404)
})
