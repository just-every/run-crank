import type { CrankEnv } from '../model.ts'
import { agentAccessTools } from './tool-agent-access'
import { documentTool, type DocumentedTool } from './documentation.ts'
import { metadataTools } from './tool-metadata.ts'
import { workflowTools } from './tool-workflows.ts'

/** Documentation metadata accompanies the admitted operations, never the proposed full surface. */
export function crankTools(env: CrankEnv): DocumentedTool[] {
  return [...workflowTools(env), ...metadataTools(env), ...agentAccessTools(env)].map(documentTool)
}
