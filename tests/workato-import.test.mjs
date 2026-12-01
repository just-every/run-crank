import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { harness } from './harness.mjs'

const zip = await readFile(new URL('./fixtures/workato/operations.zip', import.meta.url))
const receiver = 'https://receiver.example'

async function submit(h, action, body, cookie = h.owner, origin = h.origin) {
  const encoded = new Response(body)
  const response = await h.mf.dispatchFetch(h.origin + '/app/import/workato/' + action, {
    method: 'POST', headers: { origin, cookie, 'content-type': encoded.headers.get('content-type') },
    body: await encoded.arrayBuffer(), redirect: 'manual',
  })
  return { status: response.status, body: await response.text() }
}
async function finishSetup(h) {
  const response = await h.mf.dispatchFetch(h.origin + '/setup', {
    method: 'POST', headers: { origin: h.origin, cookie: h.owner },
    body: new URLSearchParams({ confirm: 'yes' }), redirect: 'manual',
  })
  assert.equal(response.headers.get('location'), '/app')
}
function upload(bytes = zip) {
  const form = new FormData()
  form.set('package', new Blob([bytes], { type: 'application/zip' }), 'operations.zip')
  return form
}
function approval(html) {
  const form = new URLSearchParams()
  for (const field of ['planId', 'reviewedFingerprint']) {
    const match = html.match(new RegExp(`name="${field}" value="([^"]+)"`))
    assert.ok(match, `Review contains ${field}`)
    form.set(field, match[1])
  }
  return form
}

test('Workato packages plan, apply, deduplicate and undo within the owner’s installation', async t => {
  let sends = 0
  const h = await harness(receiver, { edge(request) {
    if (new URL(request.url).origin === receiver) {
      sends++
      return Response.json({ ok: true })
    }
  } })
  t.after(() => h.close())
  await finishSetup(h)

  const page = await h.send('/app/import', undefined, h.owner)
  assert.match(page.text, /Move from Workato/)
  assert.match(page.text, /enctype="multipart\/form-data"/)
  const broken = await submit(h, 'preview', upload(Buffer.from('not a zip')))
  assert.equal(broken.status, 422, broken.body.match(/<p class="notice">.*?<\/p>/)?.[0] ?? broken.body)
  assert.match(broken.body, /valid Workato Recipe lifecycle management ZIP/)
  const oversized = await submit(h, 'preview', upload(Buffer.alloc(128 * 1024 + 1)))
  assert.equal(oversized.status, 413)

  const preview = await submit(h, 'preview', upload())
  assert.equal(preview.status, 200, preview.body)
  assert.match(preview.body, /15 Workato assets in the upload: 6 new/)
  for (const reason of ['account timezone', 'start date', 'variable formula', 'unsupported connector',
    'Rebind the recipe connections', 'nonblank name', 'declared receiver origin', 'package asset', 'invalid JSON']) {
    assert.ok(preview.body.includes(reason), reason)
  }
  assert.equal((await h.get('workflows')).length, 0, 'review is inert')
  const form = approval(preview.body)
  const applied = await submit(h, 'apply', form)
  assert.equal(applied.status, 200, applied.body)
  assert.match(applied.body, /6 native drafts verified/)
  const workflows = await h.get('workflows')
  assert.equal(workflows.length, 6)
  for (const row of workflows) {
    const draft = await h.get('workflows/' + row.id)
    assert.equal(draft.status, 'draft')
    assert.deepEqual(draft.versions, [])
    assert.deepEqual(draft.hooks, [])
  }
  const draft = async name => (await h.get('workflows/' + workflows.find(row => row.name === name).id)).draft
  const paris = await draft('Paris, Île-de-France “matin”')
  assert.deepEqual(paris.trigger, { type: 'schedule', at: '12:30', timezone: 'Europe/Paris', missed: 'skip' })
  assert.deepEqual(paris.steps[0].input, { route_label: { $literal: 'Café, 東京' } })
  assert.deepEqual((await draft('Warehouse handoff')).steps[0].input, { route_label: { $literal: 'Night, "priority"' } })
  assert.deepEqual((await draft('Dispatch queue')).steps[0].input, { route_label: { $literal: '' } })
  assert.deepEqual((await draft('Stock check')).steps[0].input, { route_label: { $literal: null } })
  const post = await draft('Receiver post')
  assert.deepEqual(post.steps[0].input, {
    method: 'POST', url: { $literal: receiver + '/events' },
    body: { $literal: { region: '北, "1"', date: '2026-11-21', text: '' } },
  })

  const replay = await submit(h, 'apply', form)
  assert.equal(replay.status, 200, replay.body)
  const reimport = await submit(h, 'preview', upload())
  assert.equal(reimport.status, 200, reimport.body)
  assert.match(reimport.body, /0 new, 0 replaced, 15 unchanged/)
  const unchanged = approval(reimport.body)
  assert.equal((await submit(h, 'apply', unchanged)).status, 200)
  assert.deepEqual(await h.get('workflows'), workflows)
  assert.equal(sends, 0, 'approval never runs the draft')

  const other = await harness(receiver, { bindings: { OWNER_EMAIL: 'operations@other.example' } })
  t.after(() => other.close())
  await finishSetup(other)
  const foreignSession = await submit(other, 'preview', upload(), h.owner)
  assert.ok([302, 303, 401, 403].includes(foreignSession.status), foreignSession.body)
  const crossOrigin = await submit(h, 'preview', upload(), h.owner, 'https://other.example')
  assert.equal(crossOrigin.status, 403)
  const foreignPlan = await submit(other, 'apply', form)
  assert.equal(foreignPlan.status, 404, foreignPlan.body)
  assert.deepEqual(await other.get('workflows'), [])
  const otherPreview = await submit(other, 'preview', upload())
  assert.equal(otherPreview.status, 200, otherPreview.body)
  assert.match(otherPreview.body, /6 new/)
  assert.equal((await submit(other, 'apply', approval(otherPreview.body))).status, 200)
  assert.equal((await other.get('workflows')).length, workflows.length)
  assert.equal((await submit(other, 'undo', new URLSearchParams({ planId: form.get('planId') }))).status, 404)
  assert.deepEqual(await h.get('workflows'), workflows)

  const history = await h.send('/app/import', undefined, h.owner)
  assert.match(history.text, /action="\/app\/import\/workato\/undo"/)
  assert.equal((await submit(h, 'undo', new URLSearchParams({ planId: unchanged.get('planId') }))).status, 303)
  assert.equal((await submit(h, 'undo', new URLSearchParams({ planId: form.get('planId') }))).status, 303)
  assert.deepEqual(await h.get('workflows'), [])
})
