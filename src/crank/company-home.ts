import type { Bindings } from '../auth.server'
import { admitted } from '../base/setup-state'
import { fontHead } from '../base/font-head'
import { themeFrame } from '../base/theme-frame'
import branding from '../branding.json'
import { esc } from './ui/document'
import { companyContent } from './first-run'

export async function companyHome(request: Request, env: Bindings, signedIn: () => Promise<boolean>) {
  if (!companyContent || env.RER_DEMO === '1' || new URL(request.url).pathname !== '/' ||
      !admitted(request, env.AUTH_ORIGIN) || !['GET', 'HEAD'].includes(request.method)) return null

  const { about, email, phone, address, website, offers, locale = 'en' } = companyContent
  const mail = email && 'mailto:' + encodeURIComponent(email).replace('%40', '@')
  const phoneNumber = phone?.replace(/[(). -]/g, '')
  const services = offers?.length ? `<section><h2>Services</h2><ul>${offers.map(({ name }) => {
    const subject = new URLSearchParams({ subject: `Inquiry about ${name.replace(/[\r\n]/g, ' ')}` }).toString().replace(/\+/g, '%20')
    return `<li>${mail ? `<a href="${mail}?${subject}">Email about ${esc(name)}</a>` : esc(name)}</li>`
  }).join('')}</ul></section>` : ''
  const contact = [
    mail ? `<li><a href="${mail}">${esc(email)}</a></li>` : '',
    phone ? `<li>${phoneNumber && /^\+?\d+$/.test(phoneNumber) ? `<a href="tel:${phoneNumber}">${esc(phone)}</a>` : esc(phone)}</li>` : '',
    website ? `<li><a href="${esc(website)}">Visit our website</a></li>` : '',
    address ? `<li>${esc(address)}</li>` : '',
  ].join('')
  const frame = await themeFrame({ href: '/rer-theme.css', accentColor: branding.primaryColor })
  const staff = request.headers.has('cookie') && await signedIn()
  const body = `<!doctype html><html lang="${esc(locale)}"${frame.htmlClass}><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <title>${esc(branding.name)}</title>${fontHead}${frame.head}</head><body><main>
    <h1>${esc(branding.name)}</h1>${about ? `<p>${esc(about)}</p>` : ''}${services}
    ${contact ? `<section><h2>Contact</h2><ul>${contact}</ul></section>` : ''}
    <nav aria-label="Staff"><a href="${staff ? '/app' : '/signin?returnTo=%2Fapp'}">${staff ? 'Open workspace' : 'Staff sign in'}</a></nav>
    </main></body></html>`
  return new Response(request.method === 'HEAD' ? null : body, { headers: {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
    'content-security-policy': `default-src 'none'; ${frame.policy}; frame-ancestors 'none'; base-uri 'none'`,
  } })
}
