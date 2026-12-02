import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { harness } from './harness.mjs'

const prefix = '/api/operator/zapier/'
const source = new URL('./fixtures/zapier-northstar/', import.meta.url)
const workflowFile = await readFile(new URL('Zapfile.json', source))
const memberFile = await readFile(new URL('member-data.csv', source))
const sourceZaps = JSON.parse(workflowFile).zaps

function counts(input, carried, reported, ready = 0) {
  return { in: input, carried, ready, reported_not_carried: reported }
}

async function decoded(response, status = 200) {
  assert.equal(response.status, status, () => 'Unexpected response status for ' + response.url)
  return response.json()
}

// Uses the same raw bytes and HTTP requests in the test Worker and a local dev installation.
export async function moveCompany(request, { signedOutStatus = 401 } = {}) {
  const times = {}
  let at = performance.now()
  const planMembers = await decoded(await request(prefix + 'members/plan', memberFile, 'text/csv'))
  assert.deepEqual(planMembers.counts, { ...counts(36, 1, 4, 31), created: 0 })
  const plan = await decoded(await request(prefix + 'plan', workflowFile, 'application/json'))
  assert.deepEqual(plan.receipt.counts, {
    workflows: counts(31, 0, 4, 27), steps: counts(62, 0, 8, 54), connection_references: counts(1, 0, 1),
  })
  times.planMs = Math.round(performance.now() - at)
  const listed = async (path) => decoded(await request(path))
  assert.deepEqual(await listed('/api/crank/workflows'), [])
  assert.equal((await listed('/auth/operators')).length, 1, 'planning adds no members')
  at = performance.now()
  const approveMembers = () => request(prefix + 'members/apply', memberFile, 'text/csv', { 'X-Reviewed-Fingerprint': planMembers.fingerprint })
  const appliedMembers = await decoded(await approveMembers())
  assert.deepEqual(appliedMembers.counts, { ...counts(36, 32, 4), created: 31 })
  assert.equal(appliedMembers.records.filter(row => row.status === 'not_carried').length, 4)
  assert.match(appliedMembers.records[32].reason, /signed in/)
  assert.match(appliedMembers.records[33].reason, /Duplicate/)
  assert.match(appliedMembers.records[34].reason, /Conflicting/)
  assert.match(appliedMembers.records[35].reason, /Conflicting/)
  const approve = ({ planId, fingerprint }) => request(prefix + 'apply', JSON.stringify({ planId, reviewedFingerprint: fingerprint }), 'application/json')
  const applied = await decoded(await approve(plan))
  const expected = { workflows: counts(31, 27, 4), steps: counts(62, 54, 8), connection_references: counts(1, 0, 1) }
  assert.deepEqual(applied.receipt.counts, expected)
  assert.equal(applied.report.ok, true)
  assert.equal(applied.report.counts.nativeTargets, 27)
  const notCarried = applied.receipt.workflows.filter(row => row.status === 'not_carried')
  assert.equal(notCarried.length, 4)
  assert.match(notCarried[0].reason, /Only Webhooks/)
  assert.match(notCarried[1].reason, /attachments/)
  assert.match(notCarried[2].reason, /Only Webhooks/)
  assert.match(notCarried[3].reason, /Duplicate/)
  times.applyMs = Math.round(performance.now() - at)

  at = performance.now()
  const workflows = await listed('/api/crank/workflows')
  const people = await listed('/auth/operators')
  assert.equal(workflows.length, 27)
  assert.equal(people.length, 32)
  assert.ok(people.every(person => person.status === 'active'))
  assert.equal((await listed('/api/crank/connections')).length, 0)
  const spots = [0, 1, 2, 17, 26]
  for (const index of spots) {
    const zap = sourceZaps[index], receipt = applied.receipt.workflows[index]
    const [hook, post] = Object.values(zap.nodes)
    const detail = await listed('/api/crank/workflows/' + receipt.workflowId)
    assert.equal(receipt.sourceId, String(zap.id))
    assert.equal(detail.name, zap.title)
    assert.equal(detail.status, 'draft')
    assert.equal(detail.published_version_id, null)
    assert.deepEqual(detail.hooks, [])
    assert.deepEqual(detail.draft.trigger, { type: 'webhook', name: hook.title || 'Catch Hook', methods: ['POST'] })
    assert.deepEqual(detail.draft.steps, [{
      id: 'post', type: 'http', name: post.title, body_kind: 'json',
      input: {
        method: 'POST', url: { $literal: post.params.url },
        body: Object.fromEntries(Object.entries(post.params.data).map(([key, value]) =>
          [key, key === 'case_id' ? { $ref: 'trigger.body.case_id' } : { $literal: value }])),
      },
    }])
    const page = await request('/app/workflows/' + receipt.workflowId)
    assert.equal(page.status, 200)
    assert.ok((await page.text()).includes(zap.title))
    const signedOut = await request('/api/crank/workflows/' + receipt.workflowId, undefined, undefined, {}, '')
    assert.equal(signedOut.status, signedOutStatus)
  }
  const peoplePage = await request('/app/access')
  assert.equal(peoplePage.status, 200)
  const peopleHtml = await peoplePage.text()
  for (const [name, role] of [['Mira Vale', 'owner'], ['Nora “Nô” Silva', 'admin'], ['吴理昂', 'admin'], ['Claire, Dupré', 'member'], ['किरण राई', 'member']]) {
    assert.ok(peopleHtml.includes(name))
    const person = people.find(person => person.displayName === name)
    assert.equal(person?.role, role)
    assert.equal(person?.status, 'active')
  }
  times.readbackMs = Math.round(performance.now() - at)

  at = performance.now()
  const repeat = await decoded(await request(prefix + 'plan', workflowFile, 'application/json'))
  assert.equal(repeat.summary.created, 0)
  assert.equal(repeat.summary.updated, 0)
  assert.deepEqual((await decoded(await approve(repeat))).receipt.counts, expected)
  assert.deepEqual((await decoded(await approveMembers())).counts, { ...counts(36, 32, 4), created: 0 })
  assert.deepEqual(await listed('/api/crank/workflows'), workflows)
  assert.deepEqual(await listed('/auth/operators'), people)
  times.repeatMs = Math.round(performance.now() - at)
  return { times, counts: { ...expected, people: appliedMembers.counts }, workflowIds: spots.map(index => applied.receipt.workflows[index].sourceId) }
}

export async function zapierCompanyMoveInJourney() {
  const outbound = []
  const app = await harness('https://operations.example.com', {
    bindings: { OWNER_EMAIL: 'mira.vale@example.com' },
    edge: async req => { outbound.push(req.url); return Response.json({}) },
  })
  const request = (path, data, type, headers = {}, cookie = app.owner) => app.mf.dispatchFetch(app.origin + path, {
    method: data === undefined ? 'GET' : 'POST', redirect: 'manual',
    headers: { host: new URL(app.origin).host, origin: app.origin, cookie, ...(type ? {'content-type': type} : {}), ...headers },
    ...(data === undefined ? {} : { body: data }),
  })
  try {
    assert.equal((await request('/setup', 'confirm=yes', 'application/x-www-form-urlencoded')).status, 303)
    assert.equal((await app.send('/auth/display-name', { displayName: 'Mira Vale' }, app.owner)).status, 200)
    assert.equal((await request(prefix + 'plan', workflowFile, 'application/json', {}, '')).status, 401)
    assert.equal((await request(prefix + 'members/plan', memberFile, 'text/csv', { origin: 'https://other.example.com' })).status, 403)
    assert.equal((await request(prefix + 'members/apply', memberFile, 'text/csv')).status, 409)
    assert.equal((await request(prefix + 'members/plan', 'Foo,Bar\nAlice,Bob', 'text/csv')).status, 422)
    assert.equal((await request(prefix + 'members/plan', Buffer.from([0xff]), 'text/csv')).status, 422)
    const receipt = await moveCompany(request)
    assert.deepEqual(outbound, [])
    assert.deepEqual(app.mail, [], 'neither the import nor the repeat sends mail')
    assert.equal((await app.db.prepare("SELECT count(*) AS n FROM oa_tokens WHERE kind='invite'").first()).n, 0)
    assert.equal((await app.db.prepare("SELECT count(*) AS n FROM crank_audit WHERE action='import.zapier_members'").first()).n, 1)
    assert.equal((await app.db.prepare("SELECT count(*) AS n FROM crank_wf_runs").first()).n, 0)
    console.log('Zapier rehearsal ' + JSON.stringify(receipt))

    // The imported member can start an ordinary sign-in in the test mail sink.
    // No invitation or membership confirmation is needed.
    assert.equal((await app.send('/auth/magic-link', { email: 'claire.dupont@example.com', returnTo: '/app/account' })).status, 202)
    const link = app.mail.at(-1).html.match(/href="([^"]*\/auth\/confirm\?token=[^"]+)"/)[1].replaceAll('&amp;', '&')
    const signed = await app.send('/auth/confirm', { token: new URL(link, app.origin).searchParams.get('token') })
    assert.equal(signed.status, 303)
    const member = await app.send('/auth/session', undefined, signed.cookie)
    assert.equal(member.value.operator.displayName, 'Claire, Dupré')
    assert.equal(member.value.operator.role, 'member')
    assert.equal(member.value.operator.status, 'active')
    assert.match((await app.send('/app/account', undefined, signed.cookie)).text, /Claire, Dupré/)
    assert.deepEqual(await app.get('workflows', signed.cookie), [], 'source CSV conveys no workflow authorization')
    assert.equal((await request(prefix + 'members/plan', memberFile, 'text/csv', {}, signed.cookie)).status, 403)

    // Zapier’s v2 editor includes metadata and defaults even on a two-step Zap.
    const zap = JSON.parse(await readFile(new URL('../public/fixtures/zapier-zap.json', import.meta.url))).zaps[0]
    const [hook, , post] = Object.values(zap.nodes)
    hook.meta = { $editor: { has_automatic_issues: false }, timezone: 'Asia/Kathmandu', parammap: {} }
    hook.triple_stores = { copied_from: null, created_by: null, polling_interval_override: 0, block_and_release_limit_override: 0, spread_tasks: 1 }
    post.parent_id = hook.id
    post.params.url = 'https://operations.example.com/intake/v2'
    post.params.file = ''
    zap.nodes = { [hook.id]: hook, [post.id]: post }
    const v2Plan = await decoded(await request(prefix + 'plan', JSON.stringify({ metadata: { version: 2 }, zaps: [zap] }), 'application/json'))
    assert.deepEqual(v2Plan.receipt.counts.workflows, counts(1, 0, 0, 1))
    assert.ok(v2Plan.diagnostics.some(note => note.message.includes('timezone remain source evidence')))
    const v2Applied = await decoded(await request(prefix + 'apply',
      JSON.stringify({ planId: v2Plan.planId, reviewedFingerprint: v2Plan.fingerprint }), 'application/json'))
    assert.deepEqual(v2Applied.receipt.counts.workflows, counts(1, 1, 0))
  } finally { await app.close() }
}
