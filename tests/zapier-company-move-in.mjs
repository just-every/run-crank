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
  assert.equal(response.status, status)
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

export async function zapierCompanyMoveInJourney(t) {
  const outbound = []
  let holdCommit
  const app = await harness('https://operations.example.com', {
    bindings: { OWNER_EMAIL: 'mira.vale@example.com' },
    memberImportBarrier: true,
    edge: async req => {
      if (req.url === 'https://member-commit.example/wait') {
        const pause = holdCommit
        holdCommit = undefined
        if (pause) await pause()
      } else outbound.push(req.url)
      return Response.json({})
    },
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
    for (const [email, name, role] of [
      ['claire.dupont@example.com', 'Claire, Dupré', 'member'], ['kiran.rai@example.com', 'किरण राई', 'member'],
      ['nora.silva@example.com', 'Nora “Nô” Silva', 'admin'], ['leon.wu@example.com', '吴理昂', 'admin'],
      ['mina.park@example.com', '박민아', 'member'],
    ]) {
      assert.equal((await app.send('/auth/magic-link', { email, returnTo: '/app/account' })).status, 202)
      const link = app.mail.at(-1).html.match(/href="([^"]*\/auth\/confirm\?token=[^"]+)"/)[1].replaceAll('&amp;', '&')
      const signed = await app.send('/auth/confirm', { token: new URL(link, app.origin).searchParams.get('token') })
      assert.equal(signed.status, 303)
      const { operator } = (await app.send('/auth/session', undefined, signed.cookie)).value
      assert.deepEqual([operator.displayName, operator.role, operator.status], [name, role, 'active'])
      assert.ok((await app.send('/app/account', undefined, signed.cookie)).text.includes(name))
      assert.deepEqual(await app.get('workflows', signed.cookie), [])
      for (const route of ['plan', 'apply', 'members/plan', 'members/apply']) {
        assert.equal((await request(prefix + route, '', 'text/csv', {}, signed.cookie)).status, 403)
      }
    }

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

    await t.test('preserves the custom step title from a version 2 editor export', async () => {
      const titled = structuredClone(zap)
      const step = titled.nodes[post.id]
      step.meta = { stepTitle: 'Collecteur – Montréal' }
      step.title = null
      const plan = await decoded(await request(prefix + 'plan', JSON.stringify({ metadata: { version: 2 }, zaps: [titled] }), 'application/json'))
      const applied = await decoded(await request(prefix + 'apply', JSON.stringify({ planId: plan.planId, reviewedFingerprint: plan.fingerprint }), 'application/json'))
      const readback = await app.get('workflows/' + applied.receipt.workflows[0].workflowId)
      assert.equal(readback.draft.steps[0].name, step.meta.stepTitle)
    })
    const rosterHeader = 'Email address,Full name,Role,Last login date,Status'
    const roster = (...rows) => [rosterHeader, ...rows].join('\n')
    const planRoster = csv => request(prefix + 'members/plan', csv, 'text/csv')
    const applyRoster = (csv, reviewed) => request(prefix + 'members/apply', csv, 'text/csv', { 'X-Reviewed-Fingerprint': reviewed })
    await t.test('explicit and conflicting source statuses keep uncertain accounts out', async () => {
      const csv = roster('blank@example.com,Blank,Admin,2026-11-01,',
        'mixed@example.com,Mixed,Member,2026-11-01,Active', 'MIXED@example.com,Mixed,Member,2026-11-01,Inactive')
      const plan = await decoded(await planRoster(csv))
      const applied = await decoded(await applyRoster(csv, plan.fingerprint))
      assert.deepEqual(applied.counts, { ...counts(3, 0, 3), created: 0 })
      assert.equal((await app.db.prepare("SELECT COUNT(*) AS n FROM oa_operators WHERE email IN ('blank@example.com','mixed@example.com')").first()).n, 0)
    })
    await t.test('a partial or future date does not establish a previous sign-in', async () => {
      const csv = ['Email,Name,Role,Last login', 'zero@example.com,Zero,Admin,0',
        'future@example.com,Future,Admin,2999-05-01T12:00:00Z',
        'invalid@example.com,Invalid,Admin,2026-02-30'].join('\n')
      const plan = await decoded(await planRoster(csv))
      const applied = await decoded(await applyRoster(csv, plan.fingerprint))
      assert.deepEqual(applied.counts, { ...counts(3, 0, 3), created: 0 })
      assert.equal((await app.db.prepare("SELECT COUNT(*) AS n FROM oa_operators WHERE email IN ('zero@example.com','future@example.com','invalid@example.com')").first()).n, 0)
    })
    await t.test('a reviewed existing account cannot become a new account on apply', async () => {
      const csv = roster('move@example.com,Account,Admin,,Active')
      const first = await decoded(await planRoster(csv))
      await decoded(await applyRoster(csv, first.fingerprint))
      const existing = await decoded(await planRoster(csv))
      assert.equal(existing.records[0].status, 'unchanged')
      await app.db.prepare("UPDATE oa_operators SET email='moved@example.com',version=version+1 WHERE email='move@example.com'").run()
      assert.equal((await applyRoster(csv, existing.fingerprint)).status, 409)
      assert.equal((await applyRoster(csv, first.fingerprint)).status, 409)
      assert.equal((await app.db.prepare("SELECT COUNT(*) AS n FROM oa_operators WHERE email='move@example.com'").first()).n, 0)
    })
    await t.test('overlapping approvals converge on the same account and audit once', async () => {
      const csv = roster('overlap@example.com,Overlap,Member,,Active')
      const plan = await decoded(await planRoster(csv))
      const before = await app.db.prepare("SELECT count(*) AS n FROM crank_audit WHERE action='import.zapier_members'").first('n')
      const paused = Promise.withResolvers(), release = Promise.withResolvers()
      holdCommit = async () => { paused.resolve(); await release.promise }
      const first = applyRoster(csv, plan.fingerprint)
      let second
      try {
        await Promise.race([paused.promise, first.then(() => { throw Error('First approval missed the commit boundary') })])
        second = await decoded(await applyRoster(csv, plan.fingerprint))
      } finally { release.resolve() }
      const receipts = [second, await decoded(await first)]
      assert.equal(receipts.reduce((sum, receipt) => sum + receipt.counts.created, 0), 1)
      assert.equal(new Set(receipts.map(receipt => receipt.records[0].operatorId)).size, 1)
      assert.equal(await app.db.prepare("SELECT count(*) AS n FROM crank_audit WHERE action='import.zapier_members'").first('n'), before + 1)
    })
    await t.test('a valid empty member export has a zero-row receipt', async () => {
      const csv = rosterHeader + '\r\n'
      const plan = await decoded(await planRoster(csv))
      assert.deepEqual((await decoded(await applyRoster(csv, plan.fingerprint))).counts, { ...counts(0, 0, 0), created: 0 })
    })

    const workflowPlan = input => request(prefix + 'plan', input, 'application/json')
    const cancel = plan => app.send('/api/operator/import/undo', { planId: plan.planId }, app.owner, { 'X-Import-Source': 'zapier' })
    const bundle = (...zaps) => JSON.stringify({metadata: {version:'gdpr_v1'}, zaps})
    await t.test('accounts for every step in the redacted published version 2 export', async () => {
      const file = await readFile(new URL('./fixtures/zapier-community-v2.json', import.meta.url))
      const plan = await decoded(await workflowPlan(file))
      try {
        assert.deepEqual(plan.receipt.counts, { workflows: counts(1, 0, 1), steps: counts(3, 0, 3), connection_references: counts(1, 0, 1) })
        const [trigger, delay, filter] = plan.receipt.steps
        assert.match(trigger.reason, /SlackCLIAPI\/read\/file/)
        assert.match(delay.reason, /DelayCLIAPI\/write\/delay_for/)
        assert.match(filter.reason, /Paused steps/)
        const before = await app.get('workflows')
        const response = await request(prefix + 'apply', JSON.stringify({planId: plan.planId, reviewedFingerprint: plan.fingerprint}), 'application/json')
        assert.equal(response.status, 422)
        assert.deepEqual(await app.get('workflows'), before)
      } finally { await cancel(plan) }
    })
    await t.test('a rejected replacement is accounted for even when the earlier draft still exists', async () => {
      const changed = structuredClone(sourceZaps[0])
      Object.values(changed.nodes)[1].params.file = 'attachment'
      const plan = await decoded(await workflowPlan(bundle(changed)))
      try {
        assert.equal(plan.rejected.length, 1)
        assert.deepEqual(plan.receipt.counts.workflows, counts(1, 0, 1))
        assert.deepEqual(plan.receipt.counts.steps, counts(2, 0, 2))
        assert.ok(plan.receipt.workflows[0].reason)
      } finally { await cancel(plan) }
    })
    await t.test('each use of a shared source connection has its own receipt entry', async () => {
      const shared = structuredClone(sourceZaps[27])
      const plan = await decoded(await workflowPlan(bundle(shared, { ...shared, id: shared.id + 1 })))
      try {
        assert.deepEqual(plan.receipt.counts.connection_references, counts(2, 0, 2))
        assert.equal(new Set(plan.receipt.connection_references.flatMap(row => row.references)).size, 2)
      } finally { await cancel(plan) }
    })
    await t.test('native readback keeps representable amounts and currency on retry', async () => {
      const invoice = structuredClone(sourceZaps[1])
      Object.values(invoice.nodes)[1].params.data = { amount: 'RAW_AMOUNT', currency: 'CAD', invoice_number: '000102' }
      const plan = await decoded(await workflowPlan(bundle(invoice).replace('"RAW_AMOUNT"', '2990e-2')))
      const approve = () => request(prefix + 'apply', JSON.stringify({ planId: plan.planId, reviewedFingerprint: plan.fingerprint }), 'application/json')
      const first = await decoded(await approve())
      const again = await decoded(await approve())
      assert.deepEqual(first.receipt.workflows, again.receipt.workflows)
      const native = await app.get('workflows/' + first.receipt.workflows[0].workflowId)
      assert.deepEqual(native.draft.steps[0].input.body, {
        amount: { $literal: 29.9 }, currency: { $literal: 'CAD' }, invoice_number: { $literal: '000102' },
      })
      assert.equal(native.status, 'draft')
      assert.deepEqual(native.hooks, [])
      assert.deepEqual(outbound, [])
    })
    await t.test('a draft cannot silently round an imported invoice amount', async () => {
      const invoice = structuredClone(sourceZaps[1])
      Object.values(invoice.nodes)[1].params.data = { amount: 'RAW_AMOUNT', currency: 'USD' }
      const file = bundle(invoice).replace('"RAW_AMOUNT"', '98765432109876.54')
      const response = await workflowPlan(file)
      const refusal = await decoded(response, 422)
      assert.equal(refusal.error, 'source_number_precision')
      assert.deepEqual(refusal.details.pointers, ['/zaps/0'])
      assert.equal(refusal.details.workflowsIn, 1)
      assert.equal(refusal.details.workflowsCarried, 0)
    })
  } finally { await app.close() }
}
