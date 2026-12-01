import { identity } from '../../identity'
import { ink } from '../../base/theme-frame'
import { fontHead } from '../../base/font-head'
import { shell, type Page } from './shell'
export const esc = (value:unknown) => String(value ?? '').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]!))
export const json = (value:unknown) => esc(JSON.stringify(value,null,2))
export const hidden = (name:string,value:unknown) => `<input type="hidden" name="${esc(name)}" value="${esc(value)}">`
/** Button kinds: primary (brand accent), secondary (quiet outline), danger (outline in red). */
export type ButtonKind = 'primary'|'secondary'|'danger'
export const action = (path:string,label:string,fields:Record<string,unknown>={},kind:ButtonKind='primary',className='') => `<form method="post" action="/app/action" class="inline">${hidden('path',path)}${Object.entries(fields).map(([k,v])=>hidden(k,v)).join('')}<button class="btn btn-${kind}${className?' '+className:''}">${esc(label)}</button></form>`
// Stored states as the words people read ("pending" → "Waiting").
const STATE_WORDS:Record<string,string> = { pending:'Waiting', running:'Running', succeeded:'Success', failed:'Failed', rejected:'Rejected', active:'Active', inactive:'Inactive', draft:'Draft', paused:'Paused', revoked:'Revoked' }
export const stateWords = (state:unknown) => { const text = String(state ?? ''); return STATE_WORDS[text] ?? (text.charAt(0).toUpperCase() + text.slice(1)).replace(/_/g,' ') }
export const chip = (state:unknown,label:unknown=stateWords(state)) => `<span class="chip" data-state="${esc(state)}">${esc(label)}</span>`
// US style ("Oct 14, 2026, 9:12 AM UTC"); public/crank.js redraws it in the viewer's zone.
const utcTime = new Intl.DateTimeFormat('en-US', { timeZone:'UTC', month:'short', day:'numeric', year:'numeric', hour:'numeric', minute:'2-digit' })
export const timestamp = (value:unknown) => {
  const date = new Date(String(value));
  return Number.isNaN(date.getTime()) ? esc(value) : `<time datetime="${esc(value)}" title="UTC">${utcTime.format(date)} UTC</time>`
}
// Clock time ("9:14 AM") for today, the date as well for any other day ("Oct 8, 2026, 9:14 AM"),
// so times from different days still read in order; public/crank.js redraws it in the viewer's zone.
const utcClock = new Intl.DateTimeFormat('en-US', { timeZone:'UTC', hour:'numeric', minute:'2-digit' })
export const clock = (value:unknown, now = Date.now()) => {
  const date = new Date(String(value));
  if (Number.isNaN(date.getTime())) return ''
  const today = date.toISOString().slice(0,10) === new Date(now).toISOString().slice(0,10)
  return `<time datetime="${esc(value)}" data-format="clock" title="UTC">${today ? utcClock.format(date) : `${utcTime.format(date)} UTC`}</time>`
}
/** A person's name from the workspace's people (state.people), or "a former person" when it is gone. */
export const personName = (people:{id:string;name:string}[]|undefined, id:unknown) => people?.find(p=>p.id===id)?.name || 'A person no longer in this workspace'
export const parse = (value:unknown) => { try { return typeof value === 'string' ? JSON.parse(value) : value } catch { return value } }
export const plural = (count:number, one:string, many=one+'s') => `${count.toLocaleString('en-US')} ${count===1?one:many}`
// This installed accent is fixed for the build. Hash the stylesheet once so
// the document can keep its same-origin CSP without allowing arbitrary styles.
const accent = identity.accentColor
const brandStyle = accent && /^#[0-9a-f]{6}$/i.test(accent)
  ? `.crank-app{--app-accent:${accent};--app-accent-text:${ink(accent)}}`
  : ''
let brandStyleHash: Promise<string> | undefined

export async function document(title:string,content:string,actor?:any,status=200,page:Page={}) {
  brandStyleHash ??= crypto.subtle.digest('SHA-256', new TextEncoder().encode(brandStyle))
    .then(bytes => btoa(String.fromCharCode(...new Uint8Array(bytes))))
  const stylePolicy = `style-src 'self' 'sha256-${await brandStyleHash}'`
  // Existing view alerts already announce their own errors; keep one announcement.
  const feedback = status >= 400 && !/\srole\s*=\s*["']alert["']/i.test(content) ? `<div role="alert">${content}</div>` : content
  return new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)} · ${esc(identity.deployment)}</title><link rel="icon" href="/brand/mark.svg">${fontHead}<link rel="stylesheet" href="/rer-theme.css"><link rel="stylesheet" href="/ui/shell.css"><link rel="stylesheet" href="/ui/pages.css"><link rel="stylesheet" href="/ui/tooltips.css">${page.editor?'<link rel="stylesheet" href="/ui/editor.css">':''}<style>${brandStyle}</style><script src="/crank.js" defer></script><script src="/decision.js" defer></script></head><body class="crank-app">${shell(title,feedback,actor,page)}</body></html>`,{status,headers:{'content-type':'text/html; charset=utf-8','cache-control':'no-store','referrer-policy':'strict-origin','x-content-type-options':'nosniff','content-security-policy':`default-src 'none'; script-src 'self'; connect-src 'self'; ${stylePolicy}; font-src 'self'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`}})
}
