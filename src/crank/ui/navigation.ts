import { esc } from './document'
import { icon } from './icons'

// Each screen title maps to the rail item it belongs to.
const SECTION: Record<string, string> = {
  'Run details': 'Runs', 'Workflow run': 'Runs', 'Import preview': 'Move in', 'Import refused': 'Move in', 'Credential created': 'Access', 'Workflow test': 'Flows',
}
export function navigation(title: string, owner: boolean, approvals: number, section?: string) {
  const current = section ?? SECTION[title] ?? title
  type Link = [name: string, href: string, glyph: string, ownerOnly?: boolean]
  const groups: [string, Link[]][] = [
    ['Activity', [
      ['Flows', '/app', 'flows'], ['Runs', '/app/runs', 'runs'],
      ['Approvals', '/app/approvals', 'approval'], ['Inbox', '/app/inbox', 'approvals'],
    ]],
    ['Tools', [
      ['Connections', '/app/connections', 'connections'], ['Skills', '/app/skills', 'transform', true],
      ['Follow-ups', '/app/followups', 'schedule', true],
      ['Intake forms', '/app/intake-forms', 'file', true], ['Data', '/app/data', 'data', true],
      ['Move in', '/app/import', 'movein', true],
    ]],
    ['Settings', [
      ['Operations', '/app/operations', 'runs', true], ['Access', '/app/access', 'access', true],
      ['Account', '/app/account', 'account'],
    ]],
  ]
  const items = groups.map(([label, links]) => {
    const visible = links.filter(([, , , ownerOnly]) => owner || !ownerOnly)
    const items = visible.map(([name, href, glyph]) => `<a href="${href}"${current === name ? ' aria-current="page"' : ''}>
      ${icon(glyph)}<span>${esc(name)}</span>
      ${name === 'Approvals' && approvals ? `<span class="count" aria-label="${approvals} waiting">${approvals > 99 ? '99+' : approvals}</span>` : ''}
    </a>`).join('')
    const linksHtml = `<div class="rail-links" role="group" aria-label="${label}">${items}</div>`
    return label === 'Activity'
      ? `<div><div class="rail-label">${label}</div>${linksHtml}</div>`
      : `<details open><summary class="rail-label">${label}${icon('down')}</summary>${linksHtml}</details>`
  }).join('')
  return `<aside class="rail"><nav aria-label="Workspace">${items}</nav></aside>`
}
