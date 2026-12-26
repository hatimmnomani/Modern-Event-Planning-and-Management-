import { useState } from "react";
import { api, plural, price, useLive, useLoad, when } from "../lib.ts";
import { Button, Dialog, Empty, Form, Loading, Tag, useToast } from "../ui.tsx";

const STATUS: Record<string, [string, string]> = { paid: ["good", "Confirmed"], pending: ["warn", "Paying now"], refunded: ["", "Refunded"], refund_required: ["bad", "Refund needed"] };
export function Orders({ event: e }: { event: any }) {
  const [q, setQ] = useState(""), [search, setSearch] = useState("");
  const { data, error, reload } = useLoad<any[]>(`/events/${e.id}/orders?q=${encodeURIComponent(search)}`);
  useLive(`/events/${e.id}/live`, ["sale"], reload);
  const [refund, setRefund] = useState<any>(null);
  const toast = useToast();
  return <>
    <div className="head"><form className="search" role="search" onSubmit={(ev) => { ev.preventDefault(); setSearch(q); }}><label className="sr" htmlFor="oq">Search orders</label><input id="oq" type="search" placeholder="Name, email or order number" value={q} onChange={(ev) => { setQ(ev.target.value); if (!ev.target.value) setSearch(""); }} /><button className="btn quiet">Search</button></form>
      <a className="btn quiet" href={`/api/events/${e.id}/attendees.csv`}>Download attendee list</a></div>
    {!data ? <Loading error={error} retry={reload} /> : !data.length ? <Empty title={search ? "No orders match" : "No orders yet"}><p>{search ? "Check the spelling, or search by email." : "Share your event page to get your first registration."}</p></Empty> : (
      <div className="scroll"><table><thead><tr><th>Order</th><th>Buyer</th><th>Tickets</th><th className="num">Total</th><th>Status</th><th><span className="sr">Actions</span></th></tr></thead><tbody>{data.map((o) => {
        const live = o.tickets.filter((t: any) => t.status === "valid" && !t.checked_in_at);
        const [tone, label] = STATUS[o.status]!;
        return <tr key={o.id}><td><code>{o.reference}</code><br /><small>{when(o.created_at)}</small></td><td>{o.buyer_name}<br /><small>{o.buyer_email}</small></td>
          <td>{o.tickets.map((t: any) => <div key={t.id} className={t.status === "cancelled" ? "struck" : ""}>{t.name}, {t.tier}{t.checked_in_at && " (arrived)"}</div>)}</td>
          <td className="num">{price(o.total_minor, o.currency)}{o.refunded_minor > 0 && <><br /><small>{price(o.refunded_minor, o.currency)} refunded</small></>}</td><td><Tag tone={tone}>{label}</Tag></td>
          <td>{((o.status === "paid" && live.length > 0) || o.status === "refund_required") && <Button kind="quiet small" onClick={() => setRefund({ ...o, live })}>{o.status === "refund_required" ? "Mark refunded" : o.total_minor ? "Refund" : "Cancel"}<span className="sr"> order {o.reference}</span></Button>}</td></tr>; })}</tbody></table></div>)}
    {data?.length === 300 && <p>Showing the latest 300 orders. Search to find older ones.</p>}
    {refund && <Dialog title={`Order ${refund.reference}`} onClose={() => setRefund(null)}>
      <Form submit={refund.status === "refund_required" ? "Mark as refunded" : "Cancel selected tickets"} busyLabel="Working" onSubmit={async (f) => {
        const ids = f.getAll("t") as string[];
        if (refund.status === "paid" && !ids.length) return void toast("Choose at least one ticket", "bad");
        await api("POST", `/orders-admin/${refund.id}/refund`, refund.status === "paid" ? { ticketIds: ids } : {}); setRefund(null); await reload(); toast("Done. The buyer has been emailed."); }}>
        {refund.status === "refund_required" ? <p>Payment for this order arrived too late, so no tickets were issued. Return {price(refund.total_minor, refund.currency)} to {refund.buyer_name}, then mark it here.</p> : <>
          <p>The price is refunded, and each place goes to the waitlist or back on sale.</p>
          <fieldset><legend>{plural(refund.live.length, "ticket")}</legend>{refund.live.map((t: any) => <label key={t.id} className="check"><input type="checkbox" name="t" value={t.id} defaultChecked={refund.live.length === 1} /><span>{t.name}, {t.tier}, {price(t.paid_minor, refund.currency)}</span></label>)}</fieldset></>}
      </Form></Dialog>}
  </>;
}
