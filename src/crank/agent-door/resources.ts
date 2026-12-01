import { ToolRefusal } from '../../modules/agent-door/errors.ts'
import type { ResourceContext, ResourceDefinition } from '../../modules/agent-door/types.ts'
import type { CrankEnv } from '../model.ts'
import { workflowView } from './native-recovery.ts'
import { recordLink, runTemplate, workflowTemplate } from './record-links.ts'
import { runView } from './tool-metadata.ts'
import { nativeRead, record, standard } from './tool-native.ts'

async function readRecord(env: CrankEnv, ctx: ResourceContext, uri: string, kind: 'workflow' | 'run') {
  const id = uri.slice(uri.lastIndexOf('/') + 1)
  // Native workflow and run IDs are UUIDs. Reject alternate encodings and
  // URL segments that could be normalized before reaching the native route.
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id) || uri !== recordLink(kind, id).uri) return null
  try {
    return record(await nativeRead(env, ctx, (kind === 'workflow' ? '/workflows/' : '/workflow-runs/') + id))
  } catch (error) {
    if (error instanceof ToolRefusal && ['native_authority_refused', 'resource_unavailable'].includes(error.code)) return null
    throw error
  }
}

export function crankResources(env: CrankEnv): ResourceDefinition[] {
  return [
    {
      uriTemplate: workflowTemplate, name: 'Workflow', description: 'Current workflow metadata and saved draft revision.', mimeType: 'application/json',
      scope: 'workflows:read', classes: ['standard'], classify: () => standard(),
      async read(uri, ctx) {
        const value = await readRecord(env, ctx, uri, 'workflow')
        return value && { json: await workflowView(value), untrusted: true }
      },
    },
    {
      uriTemplate: runTemplate, name: 'Workflow run', description: 'Run history metadata and permitted source identifiers.', mimeType: 'application/json',
      scope: 'runs:read', classes: ['standard', 'sensitive'],
      classify: ({ json }) => {
        const value = record(json)
        return value.business_key != null || value.source_id != null
          ? [{ class: 'sensitive', facts: { measure: 1, kind: 'run_source_identifiers' } }]
          : standard()
      },
      async read(uri, ctx) {
        const value = await readRecord(env, ctx, uri, 'run')
        if (!value) return null
        // The native detail route already redacts these fields under the
        // current workflow grant. Keep its restricted view free of both keys.
        const source = value.payload === 'restricted' ? {} : { business_key: value.business_key, source_id: value.source_id }
        return { json: { ...runView(value), ...source }, untrusted: true }
      },
    },
  ]
}
