import { retire } from './retired-refs.ts'
import type { AgentEvent, EventActor, Principal, Runtime, ToolDefinition } from './types.ts'
import { templateMatches } from './registry.ts'
import { businessRole, matchingRefs } from './people.ts'
import { ToolRefusal } from './errors.ts'

export async function appendEvents(rt: Runtime, drafts: Array<{ type: string; uri: string; actor: EventActor; data?: Record<string, unknown> }>, decisionId?: string) {
  const events: AgentEvent[] = drafts.map(event => ({ ...event.data, id: crypto.randomUUID(), type: event.type, uri: event.uri, actor: event.actor, at: new Date(rt.now()).toISOString() }))
  if (!events.length) return
  const rows = await rt.options.db.batch(await Promise.all(events.map(async event => {
    const stored = await retire(rt.options.db, event)
    return rt.options.db.prepare(`INSERT INTO agent_door_events(id,uri,event) SELECT ?,?,${stored.sql} WHERE NOT EXISTS(SELECT 1 FROM agent_door_audit WHERE id=? AND json_extract(row,'$.tombstone') IS NOT NULL)`).bind(event.id, event.uri, stored.value, decisionId ?? null)
  })))
  for (const [index, event] of events.entries()) if (rows[index]?.meta.changes) await rt.options.onEvent?.(event)
}
export async function eventVisible(rt: Runtime, principal: Principal, event: AgentEvent, visibility?: ReadonlyMap<string, boolean>): Promise<boolean> {
  if (event.tombstone) return false
  const native = (visibility ?? await rt.options.eventVisibility?.([event], principal))?.get(event.id)
  if (native !== undefined) return native
  const { person } = principal
  const resource = rt.options.resources?.find(resource => templateMatches(resource.uriTemplate, event.uri))
  if (resource) {
    if (resource.scope && !principal.scopes.includes(resource.scope)) return false
    try { return !!await resource.read(event.uri, { ...principal, db: rt.options.db }) } catch { return false }
  }
  if (event.uri.startsWith(`${rt.options.origin}/agents/approvals/`)) {
    const row = await rt.options.db.prepare('SELECT saved FROM agent_door_approvals WHERE id=?').bind(event.uri.split('/').pop()).first<{ saved: string }>()
    if (!row) return false
    const saved = JSON.parse(row.saved)
    return person.id === saved.principal.person.id || (await matchingRefs(rt, person, saved.principal.person.id, saved.approvers)).length > 0
  }
  if (event.uri.startsWith(`${rt.options.origin}/agents/reviews/`)) {
    const row = await rt.options.db.prepare('SELECT saved FROM agent_door_reviews WHERE id=?').bind(event.uri.split('/').pop()).first<{ saved: string }>()
    if (!row) return false
    const saved = JSON.parse(row.saved)
    return (await matchingRefs(rt, person, saved.principal.person.id, saved.reviewers)).length > 0
  }
  if (event.uri.startsWith(`${rt.options.origin}/agents/policy/`)) return !!businessRole(rt.options.people, person)
  return false
}
export async function listEvents(rt: Runtime, principal: Principal, after: string | undefined, limit: number) {
  const position = after ? await rt.options.db.prepare('SELECT sequence FROM agent_door_events WHERE id=?').bind(after).first<{ sequence: number }>() : null
  if (after && !position) throw new ToolRefusal('cursor_unavailable')
  const events: AgentEvent[] = []
  let sequence = position?.sequence ?? 0, cursor = after ?? null
  // Scan bounded pages, advancing over invisible records without exposing them.
  while (events.length < limit) {
    const rows = (await rt.options.db.prepare('SELECT sequence,id,event FROM agent_door_events WHERE sequence>? ORDER BY sequence LIMIT 200').bind(sequence).all<{ sequence: number; id: string; event: string }>()).results
    if (!rows.length) break
    const page: AgentEvent[] = rows.map(row => JSON.parse(row.event))
    const visibility = await rt.options.eventVisibility?.(page, principal)
    for (const [index, row] of rows.entries()) {
      sequence = row.sequence
      const event = page[index]
      if (await eventVisible(rt, principal, event, visibility)) { events.push(event); cursor = row.id }
      if (events.length === limit) break
    }
    if (rows.length < 200) break
  }
  return { events, cursor }
}
export const eventsTool = (rt: Runtime): ToolDefinition => ({
  name: `${rt.options.seed}.events.list`, title: 'List events', description: 'Read retained changes visible to the sponsoring person.', scope: 'events:read', readOnly: true, untrusted: true,
  inputSchema: { type: 'object', properties: { after: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 200 } }, additionalProperties: false },
  outputSchema: { type: 'object', properties: { events: { type: 'array', items: { type: 'object' } }, cursor: { type: ['string', 'null'] } }, required: ['events', 'cursor'], additionalProperties: false },
  classes: ['standard'], clauses: ['BASE-AGENT-010'], classify: () => [{ class: 'standard', facts: { measure: 1 } }],
  async run(args, ctx) { return { result: await listEvents(rt, { person: ctx.person, agent: ctx.agent, scopes: [...ctx.scopes], clientId: ctx.clientId }, args.after as string | undefined, Number(args.limit ?? 100)) } },
})
