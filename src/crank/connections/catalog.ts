import { HTTP_REQUEST_LIMIT } from '../connectors/rate-limit'
import { RETRY_POLICY } from '../connectors/retry'
import { LIMITS, OPERATORS } from '../engine/conditions'
import { PATH_LIMITS } from '../engine/graph'
import { TRANSFORMS } from '../engine/transforms'
import { POLL_INTERVALS } from '../triggers/definition'
import { SIGNATURE_PRESETS } from '../triggers/signatures'
import { PROVIDERS } from './oauth'

const SEARCH_OUTCOMES = { outcomes: ['found', 'not found', 'multiple matches', 'truncated'], no_match: ['halt', 'continue'], multi_match: ['first', 'stop', 'all'] }
type CatalogOperation = { id: string; name: string; aliases?: string[] } & Record<string, unknown>
const op = (id: string, name: string, extra: Record<string, unknown> = {}): CatalogOperation => ({ id, name, ...extra })

function appPollTriggers(provider: string, resources: Record<string, string>) {
  return Object.entries(resources).flatMap(([resource, name]) => {
    const id = name.replaceAll(' ', '_')
    const poll = { trigger: 'app_poll', provider, resource, intervals_minutes: POLL_INTERVALS }
    return [op(`new_${id}`, `New ${name}`, { ...poll, event: 'new' }), op(`updated_${id}`, `Updated ${name}`, { ...poll, event: 'updated' })]
  })
}

/** Native apps and built-in tools that exist in this installation, with their exact operations. */
export const CATALOG = [
  { app: 'google_sheets', name: 'Google Sheets', clauses: ['CONN-005', 'TRIG-008'], auth: ['Google OAuth'], api_version: 'Sheets API v4', domains: ['sheets.googleapis.com'], scopes: ['https://www.googleapis.com/auth/spreadsheets.readonly'],
    triggers: appPollTriggers('google_sheets', { rows: 'row' }), searches: [], actions: [], limits: 'One selected range, up to 1,000 data rows', restrictions: ['The range starts at A1 with a header row and a stable, unique key column.'] },
  { app: 'microsoft_excel', name: 'Microsoft Excel', clauses: ['CONN-005', 'TRIG-008'], auth: ['Microsoft Graph bearer'], api_version: 'Microsoft Graph v1.0', domains: ['graph.microsoft.com'],
    triggers: appPollTriggers('microsoft_excel', { rows: 'worksheet row', table_rows: 'table row' }), searches: [], actions: [], limits: 'One selected worksheet range or table, up to 1,000 data rows' },
  { app: 'airtable', name: 'Airtable', clauses: ['CONN-005', 'TRIG-008'], auth: ['Bearer token'], domains: ['api.airtable.com'], pagination: 'cursor', max_pages: 10,
    triggers: appPollTriggers('airtable', { records: 'record' }), searches: [], actions: [], limits: 'Up to 1,000 records in one table or view' },
  { app: 'sharepoint', name: 'SharePoint', clauses: ['CONN-005', 'TRIG-008'], auth: ['Microsoft Graph bearer'], api_version: 'Microsoft Graph v1.0', domains: ['graph.microsoft.com'], pagination: 'next link', max_pages: 10,
    triggers: appPollTriggers('sharepoint', { list_items: 'list item' }), searches: [], actions: [], limits: 'Up to 1,000 items in one selected list' },
  { app: 'microsoft_outlook', name: 'Microsoft Outlook', clauses: ['CONN-003', 'TRIG-008'], auth: ['Microsoft Graph bearer'], api_version: 'Microsoft Graph v1.0', domains: ['graph.microsoft.com'], pagination: 'next link', max_pages: 10,
    triggers: appPollTriggers('microsoft_graph', { messages: 'mailbox message' }), searches: [], actions: [], limits: 'Up to 1,000 messages from the connected mailbox' },
  { app: 'pipedrive', name: 'Pipedrive', clauses: ['CONN-015', 'TRIG-008'], auth: ['Bearer token'], api_version: 'Pipedrive v2', pagination: 'cursor', max_pages: 10,
    triggers: appPollTriggers('pipedrive', { deals: 'deal' }), searches: [], actions: [], limits: 'Up to 1,000 accessible, nonarchived deals' },
  { app: 'shopify', name: 'Shopify', clauses: ['CONN-008', 'TRIG-008'], auth: ['Admin API access token'], api_version: 'Admin GraphQL 2026-10', scopes: ['read_orders'], pagination: 'cursor', max_pages: 10,
    triggers: appPollTriggers('shopify', { orders: 'order' }), searches: [], actions: [], limits: 'Up to 1,000 accessible orders', restrictions: ['Updated orders require selected fields from the supported snapshot. Older orders require read_all_orders access.'] },
  { app: 'zendesk', name: 'Zendesk', clauses: ['CONN-009', 'TRIG-008'], auth: ['Bearer token', 'Basic authentication'], api_version: 'Zendesk v2', pagination: 'cursor', max_pages: 10,
    triggers: appPollTriggers('zendesk', { tickets: 'ticket' }), searches: [], actions: [], limits: 'Up to 1,000 accessible tickets' },
  { app: 'xero', name: 'Xero', clauses: ['CONN-007', 'TRIG-008'], auth: ['Tenant-bound bearer token'], api_version: 'Accounting API 2.0', domains: ['api.xero.com'],
    triggers: appPollTriggers('xero', { invoices: 'invoice', contacts: 'contact' }), searches: [], actions: [], limits: 'Up to 1,000 records and 2 MiB per complete poll' },
  { app: 'typeform', name: 'Typeform', clauses: ['CONN-012'], auth: ['installation-owned bearer'], domains: ['api.typeform.com'], scopes: ['responses:read'], triggers: [], actions: [], searches: [op('find_response', 'Find one completed response by exact ID', { step: 'typeform.find_response', no_match: ['halt','continue'], read_only: true })], restrictions: ['One fixed selected form and one exact response ID; at most one result', 'Declared text, number, boolean and hidden string values only; no upload URLs or bytes', 'The Responses API can delay recently submitted responses; not found does not establish that a submission never occurred. This lookup does not detect submissions instantly.'] },
  {app:'hubspot',name:'HubSpot',clauses:['CONN-006'],auth:['managed OAuth'],domains:['api.hubapi.com'],triggers:[],actions:[],searches:[op('find_contact','Find contact by exact email',{step:'hubspot.find_contact',...SEARCH_OUTCOMES,sort_fields:['id'],create_if_not_found:false})],scopes:['crm.objects.contacts.read'],restrictions:['Trim and lowercase the whole email for exact equality; no aliases or substring matching','Email and first and last names only; at most 20 pages of 100 contacts and 1 MiB projected scan','Incomplete scans cannot establish absence or first match','Current selected-connection consent and per-connection admission; provider account identity is unverified']},
  { app: 'gmail', name: 'Gmail', clauses: ['CONN-003'], auth: ['managed Google OAuth'], domains: ['gmail.googleapis.com'], triggers: [], actions: [], searches: [op('search_threads', 'Search thread metadata', { step: 'gmail.search_threads', ...SEARCH_OUTCOMES, sort_fields: ['id', 'latest_internal_date'], create_if_not_found: false })], scopes: ['https://www.googleapis.com/auth/gmail.readonly'], restrictions: ['Selected managed mailbox only; already-consented Gmail read scope', 'Declared metadata headers only; no message bodies or attachment bytes', 'At most 10 pages and 100 threads; incomplete scans never imply absence or first match'] },
  { app:'openai', name:'OpenAI text classification', clauses:['AI-001'], auth:['bearer'], domains:['api.openai.com'], triggers:[], searches:[], actions:[op('classify','Classify text into a declared category',{step:'ai.classify',model:'gpt-4.1-mini-2025-04-14',input_types:['text']})], restrictions:['Explicit installation-owned model key','No tools or file inputs','Bounded token quote and current publication authority','Lost responses are uncertain; billed responses cannot be replayed blindly'] },
  { app:'quickbooks',name:'QuickBooks sandbox',clauses:['EXEC-006','CONN-007'],auth:['oauth2'],oauth:true,domains:['sandbox-quickbooks.api.intuit.com'],triggers:[],searches:[op('find_invoice','Find invoice by exact document number',{step:'quickbooks.find_invoice',...SEARCH_OUTCOMES,create_if_not_found:false})],actions:[op('create_invoice','Create invoice',{step:'quickbooks.create_invoice'}),op('create_refund_receipt','Record refund receipt',{step:'quickbooks.create_refund_receipt'}),op('void_invoice','Compensate a failed run with an approved invoice void',{step:'quickbooks.void_invoice'})],scopes:['com.intuit.quickbooks.accounting'],restrictions:['Company consent required','Uncertain writes use provider readback and an accountable owner choice','Compensation always requires a separate exact approval'] },
  { app:'gusto',name:'Gusto',clauses:['BOUND-001'],auth:['bearer'],domains:['api.gusto-demo.com','api.gusto.com'],triggers:[],searches:[],actions:['contractor_1099_handoff','employee_w2_handoff','contractor_payment','contractor_forms','employee_forms','payment_readback'].map(name=>op(name,name.replace(/_/g,' '),{step:'gusto.'+name})),restrictions:['Exact company and operation consent with completed agreement reference','Provider scopes and onboarding remain required','Worker data handoffs never file tax forms or send invitations'] },
  {app:'custom',name:'Reviewed custom connectors',clauses:['CONN-011'],auth:['reviewed scopes','installation-bound gateway'],triggers:[op('signed_webhook','Signed webhook (reviewed operation)',{trigger:'webhook'})],searches:[op('search','Read-only custom search',{step:'custom.request',...SEARCH_OUTCOMES})],actions:[op('read','Versioned read operation',{step:'custom.request',definition:'/api/crank/custom-connectors',production:'Exact version sandbox acceptance required',private_gateway:'Owner-enrolled, environment-bound; no arbitrary private proxy'})]},
  { app:'executor', name:'Owner-deployed code executor', clauses:['WORK-005'], auth:['bearer'], triggers:[], searches:[], actions:[op('code','Isolated code job',{step:'code',languages:['python','javascript','typescript'],allowed_egress:[],dependencies:'Python: exact distribution versions from the owner-provisioned offline bundle'})] },
  { app: 'webhooks', name: 'Webhooks', clauses: ['TRIG-001', 'HTTP-002'], auth: ['none', 'signature', 'header secret'],
    triggers: [op('catch_hook', 'Catch hook (secret URL, POST/PUT/GET, JSON/form/multipart/XML/raw)', { trigger: 'webhook', signature_presets: SIGNATURE_PRESETS, dedup: 'key path or SHA-256 body digest, 1 minute to 30 days', responses: ['immediate', 'sync'] })],
    actions: [op('request', 'API request (GET, POST, PUT, PATCH, DELETE, HEAD)', { step: 'http', bodies: ['json', 'form', 'multipart', 'xml', 'raw'], auth: ['bearer', 'basic', 'api_key', 'hmac', 'oauth2', 'oauth2_client_credentials'], pagination: ['cursor', 'page', 'link'], retry_policy: RETRY_POLICY, request_limit: HTTP_REQUEST_LIMIT })], searches: [] },
  { app: 'schedule', name: 'Schedule', clauses: ['TRIG-002'], triggers: [op('every', 'Every N minutes', { trigger: 'schedule' }), op('daily', 'Daily, weekday or monthly time in an IANA timezone', { trigger: 'schedule', business_days: 'us_federal or custom calendar' })], actions: [], searches: [] },
  { app: 'rss', name: 'RSS, Atom and JSON Feed', clauses: ['TRIG-007'], triggers: [op('new_item', 'New item in one or several feeds', { trigger: 'feed', intervals_minutes: POLL_INTERVALS })], actions: [], searches: [] },
  { app: 'retrieve_poll', name: 'URL poll (Retrieve Poll)', clauses: ['TRIG-007'], triggers: [op('new_record', 'New record at a JSON path or XPath', { trigger: 'url_poll', pagination: ['cursor', 'page', 'link'], intervals_minutes: POLL_INTERVALS })], actions: [], searches: [] },
  { app: 'formatter', name: 'Formatter', clauses: ['WORK-012', 'WORK-002'], triggers: [], actions: Object.keys(TRANSFORMS).map(name => op(name, name, { step: 'transform' })), searches: [] },
  { app: 'filter_paths', name: 'Filter and Paths', clauses: ['WORK-013'], operators: OPERATORS, limits: { rules_per_group: LIMITS.rulesPerGroup, groups: LIMITS.groups, branches: PATH_LIMITS.branches, nesting: PATH_LIMITS.depth }, triggers: [], actions: [op('filter', 'Filter', { step: 'filter' }), op('paths', 'Paths (exclusive or parallel, fallback or always-run)', { step: 'paths' })], searches: [] },
  { app: 'delay', name: 'Delay', clauses: ['WORK-004'], triggers: [], actions: [op('delay_for', 'Delay for (minutes to weeks, or business days)', { step: 'delay', mode: 'for' }), op('delay_until', 'Delay until', { step: 'delay', mode: 'until' }), op('delay_queue', 'Delay queue (named, shared, spaced)', { step: 'delay', mode: 'queue' }), op('wait_for_callback', 'Wait for a callback', { step: 'wait_for_callback' })], searches: [] },
  { app: 'approvals', name: 'Approvals', clauses: ['TEAM-005', 'TEAM-004'], triggers: [], actions: [op('approval', 'Approval with editable, capped fields', { step: 'approval' })], searches: [] },
  { app: 'files', name: 'Files', clauses: ['WORK-002'], triggers: [], actions: [op('fetch', 'Fetch a public file URL into a file reference', { step: 'file.fetch', max_bytes: 1048576 })], searches: [] },
  { app: 'orbit', name: 'Orbit', clauses: ['CONN-010'], auth: ['scoped API credential'], triggers: [op('new_deal', 'New scoped deal snapshot', {trigger:'app_poll',provider:'orbit',resource:'deals',event:'new'}),op('updated_deal','Watched deal fields changed',{trigger:'app_poll',provider:'orbit',resource:'deals',event:'updated'})], searches: [op('find_deal','Find deal by exact title',{step:'orbit.find_deal',...SEARCH_OUTCOMES})], actions: [op('read_deal','Read selected deal',{step:'orbit.read_deal'}),op('update_deal','Update deal at the exact read revision',{step:'orbit.update_deal'})], scopes: ['deal.read','deal.update'], restrictions: ['Immutable installation, deal and field binding', 'Polling snapshots only; no outbound subscription or live sibling receipt', 'Conditional update once, followed by independent readback'], needs_account: true },
  { app: 'nook', name: 'Nook', clauses: ['CONN-010'], auth: ['channel-scoped integration token'], triggers: [], searches: [], actions: [op('send_message', 'Post to the authorized conversation', { step: 'nook.send_message' })], scopes: ['messages:write'], restrictions: ['Exact installation origin and conversation binding', 'Provider acknowledgement only; independent message reads and events unavailable'], needs_account: true },
  { app: 'google_calendar', name: 'Google Calendar', clauses: ['PLATFORM-002','CONN-013'], auth: ['managed Google OAuth'], domains: ['www.googleapis.com'], triggers: [], searches: [op('search_events','Read events in one explicit zoned interval',{step:'google_calendar.search_events',no_match:['halt','continue'],multi_match:['first','stop','all'],sort:['id','start_at'],max_pages:20,read_only:true})], actions: [op('create_event','Create event with exact readback',{step:'google_calendar.create_event'})], restrictions: ['Exact calendar identifier and event write scope required','No automatic update invitations; provider email caveats apply','Uncertain creation continues by exact event readback'] },
  { app: 'microsoft_teams', name: 'Microsoft Teams directory', clauses: ['CONN-004'], auth: ['managed Microsoft Graph bearer'], domains: ['graph.microsoft.com'], triggers: [], actions: [], searches: [op('find_user_by_email', 'Find directory user by exact email', { step: 'microsoft_teams.find_user_by_email', ...SEARCH_OUTCOMES, sort_fields: ['id'], create_if_not_found: false, max_pages: 20, read_only: true })], scopes: ['User.ReadBasic.All', 'User.Read.All', 'Directory.Read.All'], restrictions: ['Existing directory-read consent required on every cached and physical read', 'Only stable id, displayName, mail and userPrincipalName are returned', 'A match proves neither Teams licensing or chat delivery nor verified tenant identity', 'Incomplete scans cannot establish absence or first match'] },
  { app: 'slack', name: 'Slack', clauses: ['CONN-004'], auth: ['oauth2', 'bearer (bot token)'], oauth: !!PROVIDERS.slack, api_version: 'Slack Web API', domains: ['slack.com'],
    request_limit: HTTP_REQUEST_LIMIT, retry_policy: { read_attempts: RETRY_POLICY.read_attempts, write_attempts: 1, elapsed_ms: RETRY_POLICY.elapsed_ms, base_delay_ms: RETRY_POLICY.base_delay_ms, jitter_ms: RETRY_POLICY.jitter_ms },
    scopes: ['chat:write', 'chat:write.customize', 'im:write', 'users:read', 'users:read.email', 'channels:read', 'groups:read', 'channels:history', 'channels:manage', 'reactions:write'],
    triggers: [op('new_message', 'New message posted to a channel', { trigger: 'slack_event', event: 'message' }), op('new_mention', 'New mention of a chosen user', { trigger: 'slack_event', event: 'mention' }), op('app_mention', 'New mention of the connection', { trigger: 'slack_event', event: 'app_mention' }), op('new_reaction', 'New reaction added', { trigger: 'slack_event', event: 'reaction_added' })],
    actions: ['send_channel_message', 'send_direct_message', 'reply_in_thread', 'update_message', 'delete_message', 'add_reaction'].map(name => op(name, name.replace(/_/g, ' '), { step: 'slack.' + name })),
    searches: ['find_user_by_email', 'find_user_by_name', 'find_channel_by_name', 'find_message'].map(name => op(name, name.replace(/_/g, ' '), { step: 'slack.' + name, ...SEARCH_OUTCOMES, create_if_not_found: name === 'find_channel_by_name' })),
    pagination: 'cursor', limits: 'Slack tier rate limits; Retry-After honored', restrictions: ['Messages from bots never start Slack triggers', 'Custom name and icon need chat:write.customize'], needs_account: true },
]

/** Apps on Zapier’s popular-apps list (16 Oct 2026) and the named SMB apps, with the clause that commits them. */
export const PLANNED: Record<string, { name: string; clause: string; api: 'openapi' | 'rest' | 'partner'; actions?: CatalogOperation[] }> = {
  google_sheets: { name: 'Google Sheets', clause: 'CONN-005', api: 'rest', actions: [op('append_row', 'Append row', { aliases: ['Add a row to a spreadsheet'] })] },
  google_drive: { name: 'Google Drive', clause: 'CONN-005', api: 'rest' }, airtable: { name: 'Airtable', clause: 'CONN-005', api: 'rest' },
  gmail: { name: 'Gmail', clause: 'CONN-003', api: 'rest' }, microsoft_outlook: { name: 'Microsoft Outlook', clause: 'CONN-003', api: 'openapi' },
  hubspot: { name: 'HubSpot', clause: 'CONN-006', api: 'openapi' }, salesforce: { name: 'Salesforce', clause: 'CONN-006', api: 'rest' }, stripe: { name: 'Stripe', clause: 'CONN-008', api: 'openapi' },
  facebook_lead_ads: { name: 'Facebook Lead Ads', clause: 'CONN-012', api: 'rest' }, google_forms: { name: 'Google Forms', clause: 'CONN-012', api: 'rest' }, typeform: { name: 'Typeform', clause: 'CONN-012', api: 'rest' },
  jotform: { name: 'Jotform', clause: 'CONN-012', api: 'rest' }, gravity_forms: { name: 'Gravity Forms', clause: 'CONN-012', api: 'rest' }, google_calendar: { name: 'Google Calendar', clause: 'CONN-013', api: 'rest' },
  calendly: { name: 'Calendly', clause: 'CONN-013', api: 'openapi' }, notion: { name: 'Notion', clause: 'CONN-014', api: 'rest' }, trello: { name: 'Trello', clause: 'CONN-014', api: 'openapi' },
  monday: { name: 'monday.com', clause: 'CONN-014', api: 'rest' }, google_docs: { name: 'Google Docs', clause: 'CONN-014', api: 'rest' }, mailchimp: { name: 'Mailchimp', clause: 'CONN-015', api: 'openapi' },
  leadconnector: { name: 'LeadConnector', clause: 'CONN-015', api: 'openapi' }, microsoft_excel: { name: 'Microsoft Excel', clause: 'CONN-005', api: 'openapi' }, onedrive: { name: 'OneDrive', clause: 'CONN-005', api: 'openapi' },
  sharepoint: { name: 'SharePoint', clause: 'CONN-005', api: 'openapi' }, zoom: { name: 'Zoom', clause: 'CONN-013', api: 'openapi' }, asana: { name: 'Asana', clause: 'CONN-014', api: 'openapi' },
  clickup: { name: 'ClickUp', clause: 'CONN-014', api: 'openapi' }, pipedrive: { name: 'Pipedrive', clause: 'CONN-015', api: 'openapi' }, dropbox: { name: 'Dropbox', clause: 'CONN-016', api: 'rest' },
  box: { name: 'Box', clause: 'CONN-016', api: 'openapi' }, docusign: { name: 'DocuSign', clause: 'CONN-016', api: 'openapi' }, pandadoc: { name: 'PandaDoc', clause: 'CONN-016', api: 'openapi' },
  twilio: { name: 'Twilio', clause: 'CONN-017', api: 'openapi' }, square: { name: 'Square', clause: 'CONN-018', api: 'openapi' }, paypal: { name: 'PayPal', clause: 'CONN-018', api: 'openapi' },
  woocommerce: { name: 'WooCommerce', clause: 'CONN-018', api: 'rest' }, quickbooks: { name: 'QuickBooks Online', clause: 'CONN-007', api: 'openapi' }, xero: { name: 'Xero', clause: 'CONN-007', api: 'openapi' },
  netsuite: { name: 'NetSuite', clause: 'CONN-007', api: 'rest' }, shopify: { name: 'Shopify', clause: 'CONN-008', api: 'rest' }, zendesk: { name: 'Zendesk', clause: 'CONN-009', api: 'openapi' },
  jira: { name: 'Jira Software Cloud', clause: 'CONN-009', api: 'openapi' }, microsoft_teams: { name: 'Microsoft Teams', clause: 'CONN-004', api: 'openapi' },
  openai: { name: 'ChatGPT (OpenAI)', clause: 'AI-001', api: 'openapi' }, anthropic: { name: 'Anthropic (Claude)', clause: 'AI-001', api: 'openapi' },
}

export const CATALOG_QUERY_LIMIT = 160
const operationKinds = ['triggers', 'searches', 'actions'] as const
type CatalogEntry = { app: string; name: string } & Partial<Record<typeof operationKinds[number], CatalogOperation[]>>

// Workflow samples hash the native catalog. Add display metadata only to search results.
const operationListings: Record<string, Partial<CatalogOperation>> = {
  'slack.send_channel_message': {
    name: 'Send channel message',
    aliases: ['Post a message to a channel'],
    scopes: ['chat:write'],
    restrictions: ['Channel names require channels:read or groups:read for the selected channel. Email mentions require users:read.email, and a custom name or icon needs chat:write.customize.'],
  },
}

const words = (text: string) => text.toLowerCase().match(/[a-z0-9]+/g) ?? []

export function searchCatalog(query: string) {
  const terms = words(query)
  if (query && !terms.length) return { shipped: [], unavailable: [] }
  const matches = (fields: string[]) => {
    const candidates = words(fields.join(' '))
    return terms.every(term => candidates.some(word => word.startsWith(term)))
  }
  const result = (entry: CatalogEntry, planned?: typeof PLANNED[string]) => {
    const appNames = [entry.app, entry.name, planned?.name ?? '']
    const appMatches = matches(appNames)
    const findOperations = (items: CatalogOperation[] = []) => items.filter(operation =>
      appMatches || matches([...appNames, operation.id, operation.name, String(operation.step ?? ''), ...(operation.aliases ?? [])]))
    const operations = operationKinds.map(kind => ({
      kind,
      items: findOperations(entry[kind]?.map(operation => ({ ...operation, ...operationListings[String(operation.step ?? '')] }))),
    })).filter(group => group.items.length)
    const unavailableActions = findOperations(planned?.actions?.filter(action => !entry.actions?.some(shipped => shipped.id === action.id)))
    return { operations, unavailableActions, matches: appMatches || operations.length > 0 || unavailableActions.length > 0 }
  }
  const shipped = CATALOG.map(entry => ({ entry, ...result(entry, PLANNED[entry.app]) }))
    .filter(item => item.matches).sort((a, b) => a.entry.name.localeCompare(b.entry.name))
  const unavailable = Object.entries(PLANNED).filter(([app]) => !CATALOG.some(entry => entry.app === app))
    .map(([app, planned]) => ({ entry: { app, name: planned.name }, ...result({ app, name: planned.name }, planned) }))
    .filter(item => item.matches).sort((a, b) => a.entry.name.localeCompare(b.entry.name))
  return { shipped, unavailable }
}
