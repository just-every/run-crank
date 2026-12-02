import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { harness } from './harness.mjs'
import { deliver, hookUrl, settled } from './kit.mjs'

const destination = 'https://receiving.example.test'
const fixture = new URL('./fixtures/zapier-workflows.json', import.meta.url)

async function form(installation, path, body, cookie = installation.owner) {
  const url = installation.origin + path
  const encoded = new Request(url, { method: 'POST', body: body instanceof FormData ? body : new URLSearchParams(body) })
  return installation.mf.dispatchFetch(url, {
    method: 'POST', redirect: 'manual',
    headers: { host: new URL(installation.origin).host, origin: installation.origin, cookie,
      'content-type': encoded.headers.get('content-type') },
    body: Buffer.from(await encoded.arrayBuffer()),
  })
}

function upload(installation, bytes, cookie) {
  const fields = new FormData()
  fields.set('export', new Blob([bytes], { type: 'application/json' }), 'zapier-export.json')
  return form(installation, '/app/import/preview', fields, cookie)
}

function planFields(html) {
  const fields = Object.fromEntries(['planId', 'reviewedFingerprint', 'importProvider'].map(name =>
    [name, html.match(new RegExp(`name="${name}" value="([^"]+)"`))?.[1]]))
  assert.ok(fields.planId && fields.reviewedFingerprint, 'preview contains the plan and fingerprint')
  assert.equal(fields.importProvider, 'zapier')
  return fields
}

async function review(installation, file) {
  const response = await upload(installation, file)
  const html = await response.text()
  assert.equal(response.status, 200, html.match(/<p class="notice">[^<]+/g)?.join(' '))
  return { html, fields: planFields(html) }
}

async function apply(installation, fields) {
  const response = await form(installation, '/app/import/apply', fields)
  const html = await response.text()
  assert.equal(response.status, 200, html.match(/<p class="notice">[^<]+/g)?.join(' '))
  assert.match(html, /Import applied/)
  return html
}

export async function zapierImportJourney() {
  const bytes = await readFile(fixture)
  const document = JSON.parse(bytes)
  const multiChunk = Buffer.concat([Buffer.alloc(65_536, ' '), bytes])
  const [first] = document.zaps
  const outbound = []
  const edge = async request => {
    outbound.push({ url: request.url, method: request.method, body: await request.json() })
    return Response.json({})
  }
  const a = await harness(destination, { edge })
  try {
    const b = await harness(destination, { edge, bindings: { OWNER_EMAIL: 'separate-company@example.test' } })
    try {
      for (const company of [a, b]) assert.equal((await form(company, '/setup', { confirm: 'yes' })).status, 303)
      const moveIn = await a.send('/app/import', undefined, a.owner)
      assert.match(moveIn.text, /Move from Zapier/)
      assert.match(moveIn.text, /Move from n8n/)
      assert.equal((await a.send('/api/operator/import/uploads', {}, '', { 'X-Import-Source': 'zapier' })).status, 401)
      assert.ok((await upload(b, bytes, a.owner)).status >= 300, 'the first installation session cannot upload to the second')

      const wrongShape = await upload(a, '{ "nodes": [] }')
      const wrongShapeHtml = await wrongShape.text()
      assert.equal(wrongShape.status, 422, wrongShapeHtml.match(/<p class="notice">[^<]+/g)?.join(' '))
      assert.match(wrongShapeHtml, /Choose a Zapier Team or Enterprise workflow export/)
      const tooLarge = await upload(a, Buffer.alloc(128 * 1024 + 1))
      assert.equal(tooLarge.status, 413)

      const conflict = { ...document, zaps: [first, { ...first, title: 'Conflicting content' }] }
      const rejected = await upload(a, JSON.stringify(conflict))
      assert.equal(rejected.status, 422)
      assert.match(await rejected.text(), /source_duplicate_source_conflict/)

      const sensitiveZap = structuredClone(first)
      Object.values(sensitiveZap.nodes)[1].params.basic_auth = 'fixture-user|fixture-private-value'
      const privateFile = await upload(a, JSON.stringify({ ...document, zaps: [sensitiveZap] }))
      assert.equal(privateFile.status, 422)
      const refusal = await privateFile.text()
      assert.match(refusal, /source_credential/)
      assert.doesNotMatch(refusal, /fixture-private-value/)
      const badMetadata = { ...document, metadata: { hook: 'https://hooks.zapier.com/hooks/catch/example/fixture-private-hook/' } }
      assert.equal((await upload(a, JSON.stringify(badMetadata))).status, 422, 'file-level data also receives the credential check')
      const raw = Buffer.from(JSON.stringify(sensitiveZap))
      const sha = createHash('sha256').update(raw).digest('hex')
      const bypass = await a.send('/api/operator/import/uploads', {
        name: 'zapier-workflows.json', bundleSha256: sha, totalBytes: raw.length, totalChunks: 1,
        index: 0, chunkSha256: sha, base64: raw.toString('base64'),
      }, a.owner, { 'X-Import-Source': 'zapier' })
      assert.equal(bypass.status, 415, 'the direct chunk endpoint cannot bypass full-file screening')
      assert.equal((await a.db.prepare('SELECT COUNT(*) AS n FROM ik_door_chunks').first()).n, 0, 'refused credential files never enter chunk custody')

      const extra = structuredClone(first)
      Object.values(extra.nodes)[1].retry_policy = 'always'
      const extraPreview = await review(a, JSON.stringify({ ...document, zaps: [extra] }))
      assert.match(extraPreview.html, /0 new/)
      assert.match(extraPreview.html, /Additional POST settings require manual review: retry_policy/)
      const canceled = await form(a, '/app/import/undo', extraPreview.fields)
      assert.equal(canceled.status, 303)

      const { html, fields } = await review(a, multiChunk)
      assert.match(html, /15 workflows in the upload: 12 new/)
      assert.match(html, /Mapped Zaps \(12\)/)
      assert.match(html, /DUPLICATE_SOURCE/)
      assert.match(html, /\/zaps\/12.*Only Webhooks by Zapier Catch Hook and POST are mapped/)
      assert.match(html, /\/zaps\/13.*wrapped arrays/)
      assert.match(html, /\/zaps\/14.*no valid ID/)
      assert.match(html, /Zapier account and owner IDs, timestamps, on\/off and pause states/)
      assert.deepEqual(await a.get('workflows'), [], 'review changes no workflows')
      assert.deepEqual(await b.get('workflows'), [], 'review changes no workflows in the other installation')
      assert.match(await apply(a, fields), /12 native drafts verified/)

      const drafts = await a.get('workflows')
      assert.deepEqual(drafts.map(row => row.name).sort(),
        document.zaps.slice(0, 12).map(zap => zap.title.trim() || `Zap ${zap.id}`).sort())
      assert.ok(drafts.every(row => row.status === 'draft' && row.published_version_id === null))
      const [created] = drafts.filter(row => row.name === first.title)
      const detail = await a.get(`workflows/${created.id}`)
      assert.deepEqual(detail.hooks, [])
      assert.deepEqual(detail.draft.trigger, { type: 'webhook', name: first.title, methods: ['POST'] })
      assert.deepEqual(detail.draft.steps[0].input, {
        method: 'POST', url: { $literal: destination + '/events/team-1' },
        body: {
          case_id: { $ref: 'trigger.body.case_id' }, source: { $literal: 'Returns desk, Montréal' },
          opened_at: { $literal: '2026-10-20T22:44:41+00:00' },
          note: { $literal: 'Client said "livrer mardi", then café.' }, optional: { $literal: '' },
        },
      })
      assert.deepEqual(outbound, [], 'importing an enabled Zap makes no outbound request')
      assert.deepEqual(await b.get('workflows'), [], 'applying the first plan affects one installation')
      const status = (company, source) => company.send('/api/operator/import/status',
        { planId: fields.planId }, company.owner, { 'X-Import-Source': source })
      assert.equal((await status(a, 'n8n')).status, 404, 'n8n cannot read a Zapier plan')
      assert.equal((await status(b, 'zapier')).status, 404, 'the second owner cannot read the first plan')

      const crossApply = await b.send('/api/operator/zapier/apply', {
        planId: fields.planId, reviewedFingerprint: fields.reviewedFingerprint,
      }, b.owner)
      assert.equal(crossApply.status, 404)
      const roster = 'Email,Name,Role,Last login\nshared@example.com,Shared,Admin,2025-10-01'
      const members = (company, action, fingerprint) => company.mf.dispatchFetch(
        company.origin + '/api/operator/zapier/members/' + action, {
          method: 'POST', body: roster, headers: { origin: company.origin, cookie: company.owner,
            'content-type': 'text/csv', ...(fingerprint && { 'X-Reviewed-Fingerprint': fingerprint }) },
        })
      const planA = await members(a, 'plan')
      assert.equal(planA.status, 200)
      const { fingerprint } = await planA.json()
      assert.equal((await members(b, 'apply', fingerprint)).status, 409)
      assert.equal((await members(a, 'apply', fingerprint)).status, 200)
      const accountCount = company => company.db.prepare("SELECT count(*) AS n FROM oa_operators WHERE email='shared@example.com'").first('n')
      assert.equal(await accountCount(a), 1)
      assert.equal(await accountCount(b), 0)

      const secondCompany = await review(b, JSON.stringify({ ...document, zaps: [
        { ...first, title: 'Other company’s Zap', folder_id: 23, description: 'Intake for the other company' },
      ] }))
      assert.match(secondCompany.html, /folders, descriptions/)
      await apply(b, secondCompany.fields)
      assert.equal((await b.get(`workflows/${created.id}`)).name, 'Other company’s Zap')
      assert.deepEqual(await a.get('workflows'), drafts, 'the same source ID can be used independently')

      const replay = await review(a, multiChunk)
      assert.match(replay.html, /0 new, 0 replaced, 15 unchanged/)
      await apply(a, replay.fields)
      assert.deepEqual(await a.get('workflows'), drafts, 'repeat import preserves draft identities and values')
      const history = await a.send('/app/import', undefined, a.owner)
      assert.match(history.text, /name="importProvider" value="zapier".*Undo unused import/)
      for (const plan of [replay.fields, fields]) {
        const undone = await form(a, '/app/import/undo', { planId: plan.planId, importProvider: 'zapier' })
        assert.equal(undone.status, 303)
      }
      assert.deepEqual(await a.get('workflows'), [])
      assert.equal((await b.get('workflows')).length, 1, 'undo changes no draft in another installation')

      await b.restart()
      assert.deepEqual((await b.get(`workflows/${created.id}`)).draft, detail.draft, 'restarting keeps the inactive draft and its exact mapping')
      await b.post(`workflows/${created.id}/publish`, {}, b.owner, 201)
      const hook = await hookUrl(b, created)
      const event = await deliver(b, hook, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ case_id: 'R-102', ignored: 'not part of the outgoing mapping' }) })
      assert.equal(event.status, 200, event.text)
      const run = await settled(b, event.value.run_id)
      assert.equal(run.status, 'succeeded', JSON.stringify(run.error))
      assert.deepEqual(outbound, [{
        url: destination + '/events/team-1', method: 'POST',
        body: { case_id: 'R-102', source: 'Returns desk, Montréal', opened_at: '2026-10-20T22:44:41+00:00',
          note: 'Client said "livrer mardi", then café.', optional: '' },
      }])
      const used = await form(b, '/app/import/undo', secondCompany.fields)
      assert.equal(used.status, 409, 'undo refuses a published and used draft')
      assert.equal((await b.get(`workflows/${created.id}`)).status, 'published')
    } finally { await b.close() }
  } finally { await a.close() }
}
