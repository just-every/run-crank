import { docsPath, links } from '../../shell/links'
import { AppTile, Icon, SectionHead } from '../parts'
import { close } from '../week'

function Side({ app, name, records }: { app: 'stripe' | 'quickbooks'; name: string; records: 'payments' | 'invoices' }) {
  const { count, total } = close[records]
  return <div className="side">
    <AppTile app={app} /><p><strong>{name}</strong><span>{count} {records}</span></p><span className="side-total">{total}</span>
  </div>
}

/** Friday, October 30: the month-end preview and its exceptions. */
export function BooksMatch() {
  return <section id="books-match" className="sec books-match" aria-labelledby="books-match-title">
    <div className="site-wrap books-row">
      <div className="card glow ledger-card" role="img" aria-label={`${close.month} close example. Stripe has ${close.payments.count} payments totaling ${close.payments.total}. QuickBooks has ${close.invoices.count} invoices totaling ${close.invoices.total}. ${close.exceptions.map(row => `${row.who}, ${row.amount}, ${row.cause}, key ${row.key}.`).join(' ')}`}>
        <div aria-hidden="true">
          <h3 className="ledger-title"><span>{close.month} close</span><span className="sep">·</span><span>Stripe <span className="both">↔</span> QuickBooks</span></h3>
          <div className="sides"><Side app="stripe" name="Stripe" records="payments" /><span className="matched"><span className="chip chip-warm">{close.exceptions.length} to review</span></span><Side app="quickbooks" name="QuickBooks" records="invoices" /></div>
          <p className="kicker ledger-kicker">Exceptions</p>
          <ul className="fixes">{close.exceptions.map(row => <li key={row.key}>
            <span className="fix-who">{row.who}<span className="sep">·</span>{row.amount}</span>
            <span className="fix-cause"><span className="sep">·</span>{row.cause}</span>{' '}
            <span className="fix-how">Key{'\u00a0'}<code>{row.key}</code></span>
          </li>)}</ul>
        </div>
      </div>
      <SectionHead id="books-match" eyebrow="Friday, October 30" title={<>Check the books<br /> before close.</>}>Supply Stripe payments and QuickBooks invoices to <a href={`${docsPath('api')}#month-end-reconciliation-preview`}>preview the month-end reconciliation</a>. Crank compares exact USD cents and flags exceptions for review.</SectionHead>
    </div>
    <div className="site-wrap">
      <aside className="card limits" aria-label="What it doesn't do">
        <Icon name="moon" className="limits-icon" />
        <p><strong>What it doesn’t do.</strong> <span>No desktop or screen-scraping robots. Apps outside the library connect over HTTP or a code step.</span></p>
        <a href={links.limits}>Read the limits<span aria-hidden="true"> →</span></a>
      </aside>
    </div>
  </section>
}
