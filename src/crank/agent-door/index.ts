import { createAgentDoor, type AgentDoorOptions, type Trust } from '../../modules/agent-door/index.ts'
import { runtimeBindings, type Bindings } from '../../auth.server'
import { peopleAdapter, localCredentials } from './people'
import { currentScopes } from './scope-grants'
import { crankTools } from './tools'
import surface from '../../../agent-surface.json'
import { agentDocumentation, documentationResponse, describeAgentResponse } from './documentation'
import { crankPrompts } from './prompts'
import { crankResources } from './resources'
import { nativeEventVisibility } from './events'

export const capabilities = ['tools', 'policy', 'pause', 'audit', 'idempotency', 'resources', 'prompts', 'events'] as const

function installationTrust(env: Bindings): Trust | null {
  const issuer = env.RER_OWNER_CLAIM_ISSUER
  const installationId = env.RER_OWNER_CLAIM_INSTALLATION_ID
  const publicKeys = env.RER_OWNER_CLAIM_PUBLIC_KEYS
  if (![issuer, installationId, publicKeys].some(Boolean)) return null
  if (!issuer || !installationId || !publicKeys) throw new Error('Incomplete installation trust')
  return { issuer, installationId, appOrigin: env.AUTH_ORIGIN, publicKeys: JSON.parse(publicKeys) }
}

/** One registry and policy pipeline for Business, local preparation and person review. */
export function crankAgentDoor(bindings: Bindings) {
  const env = runtimeBindings(bindings)
  const tools = crankTools(env)
  const options: AgentDoorOptions = {
    seed: surface.seed, name: 'Crank', specialist: surface.specialist,
    db: env.DB, origin: env.AUTH_ORIGIN, trust: installationTrust(env),
    capabilities: [...capabilities], people: peopleAdapter(env),
    tools, prompts: crankPrompts(tools), resources: crankResources(env), currentScopes: principal => currentScopes(env, principal),
    eventVisibility: (events, principal) => nativeEventVisibility(env, events, principal),
    paths: ['/api/crank/v1/mcp'], limits: surface.documentation.limits,
    localCredentials: request => localCredentials(env, request),
    notTools: [
      { clauses: ['PLATFORM-002'], reason: 'connector' },
      { clauses: ['DATA-001'], reason: 'import-door' },
      { clauses: ['BASE-002'], reason: 'installation' },
    ],
  }
  const door = createAgentDoor(options)
  const documentation = agentDocumentation(options)
  return { ...door, async handle(request: Request) {
    if (new URL(request.url).pathname === surface.documentation.path) return documentationResponse(request, documentation)
    const response = await door.handle(request)
    return response && (new URL(request.url).pathname === '/mcp' || options.paths?.includes(new URL(request.url).pathname))
      ? describeAgentResponse(response, documentation) : response
  } }
}

/** Construct native adapters only for paths owned by the shared door. */
export async function crankAgentResponse(request: Request, env: Bindings): Promise<Response | null> {
  const path = new URL(request.url).pathname
  if (!['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp',
    surface.documentation.path, '/api/rer/agent-policy', '/api/rer/agent-decisions', '/mcp', '/api/crank/v1/mcp', '/agents'].includes(path)
    && !path.startsWith('/agents/api/') && !/^\/agents\/approvals\/[^/]+$/.test(path)) return null
  return crankAgentDoor(env).handle(request)
}
