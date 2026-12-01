import { IMPORT_MAX_BYTES } from '../import-door'
import { rawBody } from '../triggers/inbound'
import { DoorRefusal } from './move-in'

export const makeMoveInView = `<section class="panel"><h2>Move from Make</h2>
  <p class="muted">In the Make scenario editor, choose Export blueprint from the three-dot menu. Upload the downloaded JSON to review a draft of a Custom webhook followed by JSON POST requests.</p>
  <form method="post" action="/app/import/make/preview" enctype="multipart/form-data">
    <label>Make blueprint JSON<input type="file" name="blueprint" accept=".json,application/json" required></label>
    <button class="btn btn-primary">Upload and plan Make import</button>
  </form></section>`

export async function readMakeBlueprint(request: Request): Promise<Uint8Array> {
  const type = request.headers.get('content-type') ?? ''
  if (!type.startsWith('multipart/form-data;')) throw new DoorRefusal(400, { error: 'Choose a Make blueprint JSON file.' })
  const bytes = await rawBody(request, IMPORT_MAX_BYTES + 4096).catch(() => {
    throw new DoorRefusal(413, { error: 'The Make blueprint must be 128 KiB or smaller.' })
  })
  const form = await new Response(bytes, { headers: { 'content-type': type } }).formData().catch(() => null)
  const files = form?.getAll('blueprint') ?? []
  const file = files[0]
  if (files.length !== 1 || !file || typeof file === 'string' || !file.size) {
    throw new DoorRefusal(400, { error: 'Choose one Make blueprint JSON file.' })
  }
  if (file.size > IMPORT_MAX_BYTES) throw new DoorRefusal(413, { error: 'The Make blueprint must be 128 KiB or smaller.' })
  return new Uint8Array(await file.arrayBuffer())
}
