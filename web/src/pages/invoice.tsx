import { Link, useParams } from "react-router";
import { dayName, money, useLoad, useTitle } from "../lib.ts";
import { Button, Loading, Page } from "../ui.tsx";

export function Invoice() {
  const { token } = useParams();
  const { data, error, reload } = useLoad(`/orders/${token}/invoice`);
  useTitle("Invoice");
  if (!data) return <Page><Loading error={error} retry={reload} /></Page>;
  const { seller, order: o, event, documents } = data;
  const m = (n: number) => money(n, o.currency);
  return (
    <Page className="invoice">
      <p className="row noprint"><Link className="btn quiet small" to={`/t/${token}`}>Back to tickets</Link><Button kind="small" onClick={() => print()}>Print or save as PDF</Button></p>
      {documents.length === 0 && <><h1>No invoice</h1><p>Invoices are made for paid orders only.</p></>}
      {documents.map((d: any) => (
        <article key={d.number} className="panel paper">
          <h1>{d.kind === "invoice" ? "Tax invoice" : "Credit note"}</h1>
          <dl className="facts">
            <div><dt>Number</dt><dd>{d.number}</dd></div>
            <div><dt>Date</dt><dd>{new Intl.DateTimeFormat("en-GB", { dateStyle: "long" }).format(new Date(d.issued_at))}</dd></div>
            <div><dt>Order</dt><dd>{o.reference}</dd></div>
            <div><dt>From</dt><dd>{seller.legal_name || seller.name}<small className="pre">{seller.address}{seller.tax_id && `\nTax ID ${seller.tax_id}`}</small></dd></div>
            <div><dt>To</dt><dd>{o.company || o.buyer_name}<small>{o.buyer_email}{o.buyer_tax_id && `, tax ID ${o.buyer_tax_id}`}</small></dd></div>
            <div><dt>Event</dt><dd>{event.title}<small>{dayName(event.starts_local)}</small></dd></div>
          </dl>
          <table><thead><tr><th scope="col">Description</th><th scope="col" className="num">Amount</th></tr></thead><tbody>
            {d.kind === "invoice" ? data.lines.map((l: any) => <tr key={l.name}><td>{l.qty} × {l.name} ticket, tax included</td><td className="num">{m(l.total_minor)}</td></tr>) : <tr><td>Refund of cancelled tickets, tax included</td><td className="num">{m(d.total_minor)}</td></tr>}
          </tbody><tfoot>
            <tr><th scope="row">Before tax</th><td className="num">{m(d.net_minor)}</td></tr>
            <tr><th scope="row">Tax at {o.tax_percent}%</th><td className="num">{m(d.tax_minor)}</td></tr>
            <tr className="grand"><th scope="row">Total</th><td className="num">{m(d.total_minor)}</td></tr>
          </tfoot></table>
        </article>))}
    </Page>
  );
}
