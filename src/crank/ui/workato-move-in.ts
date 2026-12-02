import { readWorkatoPackage, workatoRefusal, workatoTimezone, WORKATO_MAX_BYTES } from '../workato'
import { DoorRefusal } from './move-in'

export const workatoMoveIn = `<section class="panel"><h2>Move from Workato</h2>
  <p class="muted">Upload a Recipe lifecycle management package. Preview the inactive drafts and recipes that need manual conversion.</p>
  <form method="post" action="/app/import/workato/preview" enctype="multipart/form-data">
    <label>Workato package (.zip)<input type="file" name="package" accept=".zip,application/zip" required></label>
    <label>Workato account timezone (optional)<input type="text" name="timezone" placeholder="America/New_York" maxlength="80"></label>
    <p class="muted">Supply the account’s IANA timezone if any daily triggers inherit it.</p>
    <button class="btn btn-primary">Plan Workato import</button>
  </form></section>`

/** Cap the multipart body before handing it to the runtime's form decoder. */
export async function workatoUpload(request: Request): Promise<string> {
  const contentType = request.headers.get('content-type')
  if (!contentType?.startsWith('multipart/form-data;') || !request.body) {
    throw new DoorRefusal(400, { error: 'Choose a Workato package ZIP.' })
  }
  const reader = request.body.getReader(), chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > WORKATO_MAX_BYTES + 16 * 1024)
        throw new DoorRefusal(413, { error: 'Choose a Workato ZIP of at most 128 KiB.' })
      chunks.push(value)
    }
  } finally {
    await reader.cancel()
    reader.releaseLock()
  }

  let form: FormData
  try { form = await new Response(new Blob(chunks.map(chunk => new Uint8Array(chunk))), {
    headers: { 'content-type': contentType },
  }).formData() } catch { throw new DoorRefusal(400, { error: 'The Workato upload form is invalid.' }) }
  const files = form.getAll('package')
  const file = files[0]
  if (files.length !== 1 || typeof file === 'string' || !/\.zip$/i.test(file.name) || !file.size) {
    throw new DoorRefusal(400, { error: 'Choose one Workato package ZIP.' })
  }
  if (file.size > WORKATO_MAX_BYTES) throw new DoorRefusal(413, { error: 'Choose a Workato ZIP of at most 128 KiB.' })
  const zones = form.getAll('timezone')
  let timezone: string | undefined
  try {
    if (zones.length > 1 || (zones.length && typeof zones[0] !== 'string')) throw new Error('Invalid timezone field')
    const input = (zones[0] as string | undefined)?.trim()
    if (input) timezone = workatoTimezone(input)
  } catch { throw new DoorRefusal(422, { error: 'Enter the Workato account’s IANA timezone, such as America/New_York.' }) }
  let source: string
  try { source = JSON.stringify(await readWorkatoPackage(new Uint8Array(await file.arrayBuffer()), timezone)) }
  catch (error) { throw new DoorRefusal(422, { error: workatoRefusal(error) }) }
  if (new TextEncoder().encode(source).byteLength > WORKATO_MAX_BYTES) {
    throw new DoorRefusal(413, { error: 'The extracted recipes are too large. Export a smaller Workato package.' })
  }
  return source
}
