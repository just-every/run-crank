import { APPS } from '../connections/apps'
import { CATALOG_QUERY_LIMIT, searchCatalog } from '../connections/catalog'
import { isObject } from '../engine/values'
import { action, chip, esc, timestamp } from './document'
import { tile } from './editor/canvas'
import { icon } from './icons'

const TILE: Record<string, [string, string]> = { slack: ['slack', 'chat'], google: ['sheets', 'sheet'], hubspot: ['hubspot', 'http'], webhook: ['tool', 'key'], http: ['tool', 'http'] }
const STATUS: Record<string, string> = { active: 'Connected', revoked: 'Revoked', needs_reconnect: 'Needs reconnect' }
const AUTH: Record<string, string> = { bearer: 'API token', basic: 'User name and password', api_key: 'API key', hmac: 'Signed requests', oauth2: 'OAuth sign-in', oauth2_client_credentials: 'OAuth client', signing_secret: 'Signing secret' }

const GROUP_LABEL = { triggers: 'Triggers', searches: 'Searches', actions: 'Actions' }
const fact = (label: string, value: unknown) => {
  if (value === undefined || (Array.isArray(value) && !value.length)) return ''
  return `<dt>${esc(label)}</dt><dd>${esc(Array.isArray(value) ? value.join(', ') : value)}</dd>`
}

function catalogFacts(entry: Record<string, unknown>) {
  const { request_limit: rate, limits, restrictions } = entry
  const facts = [
    fact('Authentication', entry.auth),
    fact('Scopes', entry.scopes),
    fact('API version', entry.api_version),
    fact('API domains', entry.domains),
    fact('Pagination', entry.pagination),
    fact('Page limit', entry.max_pages),
    fact('Byte limit', entry.max_bytes),
    fact('Polling intervals (minutes)', entry.intervals_minutes),
    fact('Search outcomes', entry.outcomes),
    fact('No match', entry.no_match),
    fact('Multiple matches', entry.multi_match),
    fact('Create if missing', typeof entry.create_if_not_found === 'boolean' ? (entry.create_if_not_found ? 'Available' : 'Unavailable') : undefined),
    isObject(rate) ? fact('Request limit', `${rate.requests} requests per ${Number(rate.window_ms) / 1000} seconds ${rate.unit}, up to ${rate.concurrency} at once`) : '',
    fact('Limits', isObject(limits) ? Object.entries(limits).map(([key, value]) => `${key.replace(/_/g, ' ')} (${value})`) : limits),
    Array.isArray(restrictions) && restrictions.length ? `<dt>Restrictions</dt><dd><ul>${restrictions.map(value => `<li>${esc(value)}</li>`).join('')}</ul></dd>` : '',
  ].join('')
  return facts ? `<dl class="facts">${facts}</dl>` : ''
}

export function connectorCatalogView(rawQuery: string | null, canManage: boolean) {
  const query = (rawQuery ?? '').slice(0, CATALOG_QUERY_LIMIT).trim()
  const { shipped, unavailable } = searchCatalog(query)
  const customPath = canManage
    ? '<a href="#custom-connectors">Review a custom connector</a> for a provider with a supported API.'
    : 'Ask your workspace owner about a reviewed custom connector.'
  return `<section class="panel" id="connector-catalog" aria-labelledby="connector-catalog-title">
    <div class="panel-head"><h2 id="connector-catalog-title">Connector catalog</h2>
    <form class="run-filters" role="search" method="get" action="/app/connections#connector-catalog">
      <label class="search-field">${icon('search')}<span class="sr-only">Search by app or business action</span><input type="search" name="q" value="${esc(query)}" maxlength="${CATALOG_QUERY_LIMIT}" placeholder="App or business action"></label>
      <button class="btn btn-secondary">Search</button>
      ${query ? '<a href="/app/connections#connector-catalog">Clear search</a>' : ''}
    </form></div>
    ${shipped.length ? `<ul class="list">${shipped.map(({ entry, operations, unavailableActions }) => `
      <li class="history-item"><details class="inline-disclosure"${query ? ' open' : ''}>
        <summary>${esc(entry.name)}</summary>
        ${catalogFacts(entry)}
        ${operations.map(({ kind, items }) => `<h4>${GROUP_LABEL[kind]}</h4><ul>${items.map(operation =>
          `<li><strong>${esc(operation.name)}</strong>${catalogFacts(operation)}</li>`).join('')}</ul>`).join('')}
        ${unavailableActions.length ? `<h4>Unavailable actions</h4><ul>${unavailableActions.map(operation =>
          `<li>${esc(operation.name)} · ${chip('inactive', 'Unavailable')}</li>`).join('')}</ul><p class="muted">${customPath}</p>` : ''}
      </details></li>`).join('')}</ul>` : ''}
    ${unavailable.length ? `<details class="inline-disclosure"${query ? ' open' : ''}>
      <summary>Apps without listed operations</summary>
      <p class="muted">${customPath}</p>
      <ul class="list">${unavailable.map(({ entry, unavailableActions }) => `
        <li class="history-item"><h3>${esc(entry.name)}</h3>
        ${unavailableActions.map(operation => `<p>${esc(operation.name)} · ${chip('inactive', 'Unavailable')}</p>`).join('')}</li>`).join('')}</ul>
    </details>` : ''}
    ${!shipped.length && !unavailable.length ? `<p>No connectors or operations match your search. ${customPath}</p>` : ''}
  </section>`
}

export function connectionsView(connections: any[], owner: boolean) {
  if (!connections.length) return `<div class="empty-state">${icon('connections', 'icon empty-icon')}<h3>No connections yet</h3><p>A connection holds one app’s credential, sealed on this installation and never shown again. Owners add one with <code>POST /api/crank/connections</code>, or start Slack, HubSpot or Google sign-in with <code>POST /api/crank/oauth/start</code>; see docs/API.md.</p></div>`
  return `<section class="panel"><div class="panel-head"><h2>Your connections</h2><span class="muted">Credentials are encrypted and never returned. Steps may call only a connection’s own domains.</span></div><ul class="list">${connections.map(c => {
    const [t, glyph] = c.app === 'http' && c.domains.some((d: string) => /intuit\.com$/.test(d)) ? ['quickbooks', 'invoice'] : TILE[c.app] ?? ['tool', 'http']
    return `<li class="settings-row">${tile({ tile: t, glyph })}<span class="row-main"><strong>${esc(c.label)}</strong><span class="muted">${esc(APPS[c.app]?.name ?? c.app)} · ${esc(AUTH[c.auth_kind] ?? c.auth_kind.replace(/_/g, ' '))}${c.account_name ? ` · ${esc(c.account_name)}` : ''}</span>${c.domains.length ? `<span class="mono flow-id">${esc(c.domains.join(', '))}</span>` : ''}<span class="muted flow-id">Added ${timestamp(c.created_at)}</span></span>${chip(c.status === 'active' ? 'active' : c.status === 'revoked' ? 'revoked' : 'pending', STATUS[c.status] ?? c.status)}${owner && c.status !== 'revoked' ? action(`/api/crank/connections/${c.id}/revoke`, 'Revoke', { return_to: '/app/connections' }, 'secondary') : ''}</li>`
  }).join('')}</ul></section>`
}
