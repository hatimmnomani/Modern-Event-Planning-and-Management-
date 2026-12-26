import { useState } from "react";
import { api, fromMinor, price, toMinor, useLoad, when } from "../lib.ts";
import { Button, Check, Dialog, Empty, Field, Form, Loading, Tag, useAction, useToast } from "../ui.tsx";
import { Meter } from "./index.tsx";

const tierBody = (f: FormData, currency: string) => ({ name: f.get("name"), description: f.get("description"), priceMinor: toMinor(String(f.get("priceMinor") || 0), currency), capacity: Number(f.get("capacity")), maxPerOrder: Number(f.get("maxPerOrder")), salesEndLocal: f.get("salesEndLocal") || null, hidden: f.get("hidden") === "on" });
const localIn = (iso: string, zone: string) => new Intl.DateTimeFormat("sv-SE", { timeZone: zone, dateStyle: "short", timeStyle: "short" }).format(new Date(iso)).replace(" ", "T");

export function TierEditor({ event: e, tiers, reload, startOpen }: { event: any; tiers: any[]; reload: () => Promise<void>; startOpen?: boolean }) {
  const [edit, setEdit] = useState<any>(startOpen ? {} : null);
  const { busy, run } = useAction();
  const toast = useToast();
  return <>
    <ul className="cards">{tiers.map((t) => (
      <li key={t.id}><div><h3>{t.name} {t.hidden && <Tag>Hidden</Tag>}</h3><p>{price(t.price_minor, e.currency)}{t.sales_end_at && ` · sales end ${when(t.sales_end_at)}`}</p></div>
        <div className="fill">{t.sold_qty} of {t.capacity} sold{t.reserved_qty > 0 && `, ${t.reserved_qty} on hold`}<Meter value={t.sold_qty + t.reserved_qty} max={t.capacity} label={t.name} /></div>
        <div className="row"><Button kind="quiet small" onClick={() => setEdit(t)}>Edit<span className="sr"> {t.name}</span></Button>{t.sold_qty + t.reserved_qty === 0 && <Button kind="quiet small" busy={busy === t.id} onClick={() => run(t.id, async () => { await api("DELETE", `/tiers/${t.id}`); await reload(); }, `${t.name} removed`)}>Remove<span className="sr"> {t.name}</span></Button>}</div></li>))}</ul>
    <Button kind="quiet" onClick={() => setEdit({})}>Add a ticket type</Button>
    {edit && <Dialog title={edit.id ? `Edit ${edit.name}` : "Add a ticket type"} onClose={() => setEdit(null)}>
      <Form submit="Save ticket" busyLabel="Saving" onSubmit={async (f) => { await api(edit.id ? "PUT" : "POST", edit.id ? `/tiers/${edit.id}` : `/events/${e.id}/tiers`, tierBody(f, e.currency)); setEdit(null); await reload(); toast("Ticket saved"); }}>
        <Field name="name" label="Name" defaultValue={edit.name ?? (tiers.length ? "" : "General")} />
        <Field name="description" label="What it includes" optional defaultValue={edit.description} />
        <div className="two"><Field name="priceMinor" label={`Price (${e.currency})`} hint="0 makes it free" type="number" min={0} step="0.01" defaultValue={edit.id ? fromMinor(edit.price_minor, e.currency) : "0"} /><Field name="capacity" label="Places" hint="How many you can sell" type="number" min={0} defaultValue={edit.capacity ?? 100} /></div>
        <div className="two"><Field name="maxPerOrder" label="Most per order" type="number" min={1} max={50} defaultValue={edit.max_per_order ?? 10} /><Field name="salesEndLocal" label="Sales end" optional type="datetime-local" defaultValue={edit.sales_end_at ? localIn(edit.sales_end_at, e.timezone) : ""} /></div>
        <Check name="hidden" defaultChecked={edit.hidden}>Hide from the event page</Check>
      </Form></Dialog>}
  </>;
}

export function Tickets({ data, reload }: { data: any; reload: () => Promise<void> }) {
  const { event: e, tiers, questions, promos } = data;
  const wait = useLoad<any[]>(`/events/${e.id}/waitlist`);
  const [add, setAdd] = useState<"q" | "p" | null>(null);
  const [kind, setKind] = useState("text");
  const [promoKind, setPromoKind] = useState("percent");
  const { busy, run } = useAction();
  const tierName = (id: string) => tiers.find((t: any) => t.id === id)?.name ?? "a removed ticket";
  return (
    <div className="stack">
      <section><h2>Ticket types</h2><TierEditor event={e} tiers={tiers} reload={async () => { await reload(); await wait.reload(); }} /></section>
      <section><h2>Registration questions</h2><p>Name and email are always asked. Each extra question costs you some sign-ups, so ask only what you will use.</p>
        <ul className="cards">{questions.map((q: any) => <li key={q.id}><div><h3>{q.label}</h3><p>{q.required ? "Required" : "Optional"} · {q.tier_ids.length ? `only for ${q.tier_ids.map(tierName).join(", ")}` : "everyone"}{q.kind === "select" && ` · ${q.options.join(", ")}`}</p></div><Button kind="quiet small" busy={busy === q.id} onClick={() => run(q.id, async () => { await api("DELETE", `/questions/${q.id}`); await reload(); }, "Question removed")}>Remove<span className="sr"> {q.label}</span></Button></li>)}</ul>
        <Button kind="quiet" onClick={() => setAdd("q")}>Add a question</Button></section>
      <section><h2>Promo codes</h2>
        {promos.length > 0 && <table><thead><tr><th>Code</th><th>Discount</th><th>Used</th><th>Status</th></tr></thead><tbody>{promos.map((p: any) => <tr key={p.id}><td><code>{p.code}</code></td><td>{p.kind === "percent" ? `${p.amount}%` : price(p.amount, e.currency)}</td><td>{p.used} of {p.max_uses}</td><td><Button kind="quiet small" aria-pressed={p.active} busy={busy === p.id} onClick={() => run(p.id, async () => { await api("POST", `/promos/${p.id}/toggle`); await reload(); })}>{p.active ? "Turn off" : "Turn on"}<span className="sr"> {p.code}</span></Button></td></tr>)}</tbody></table>}
        <Button kind="quiet" onClick={() => setAdd("p")}>Add a promo code</Button></section>
      <section><h2>Waitlist</h2>{!wait.data ? <Loading error={wait.error} /> : wait.data.length ? <table><thead><tr><th>Name</th><th>Ticket</th><th>Joined</th><th>Status</th></tr></thead><tbody>{wait.data.map((w) => <tr key={w.id}><td>{w.name}<br /><small>{w.email}</small></td><td>{w.tier_name}</td><td>{when(w.created_at)}</td><td>{w.status === "offered" ? `Offered until ${when(w.offer_expires_at)}` : ({ waiting: "Waiting", claimed: "Got a ticket", expired: "Offer ran out", left: "Left" } as any)[w.status]}</td></tr>)}</tbody></table>
        : <Empty title="Nobody is waiting"><p>When a ticket type sells out, people can join here. Returned tickets are offered to them in order, automatically.</p></Empty>}</section>
      {add === "q" && <Dialog title="Add a question" onClose={() => setAdd(null)}><Form submit="Add question" busyLabel="Adding" onSubmit={async (f) => {
        await api("POST", `/events/${e.id}/questions`, { label: f.get("label"), kind, required: f.get("required") === "on", options: String(f.get("options") ?? "").split("\n").map((s) => s.trim()).filter(Boolean), tierIds: f.getAll("tier") }); setAdd(null); await reload(); }}>
        <Field name="label" label="Question" /><Field name="kind" label="Answer type" value={kind} onChange={(ev) => setKind(ev.target.value)} options={[["text", "Short text"], ["select", "Choose one"], ["checkbox", "Tick box"]]} />
        {kind === "select" && <Field name="options" label="Options" hint="One on each line" rows={4} />}
        <fieldset><legend>Ask people with these tickets</legend><p className="hint">Leave all unticked to ask everyone.</p>{tiers.map((t: any) => <label key={t.id} className="check"><input type="checkbox" name="tier" value={t.id} /><span>{t.name}</span></label>)}</fieldset>
        <Check name="required">An answer is required</Check></Form></Dialog>}
      {add === "p" && <Dialog title="Add a promo code" onClose={() => setAdd(null)}><Form submit="Add code" busyLabel="Adding" onSubmit={async (f) => {
        await api("POST", `/events/${e.id}/promos`, { code: f.get("code"), kind: promoKind, amount: promoKind === "percent" ? Number(f.get("amount")) : toMinor(String(f.get("amount")), e.currency), maxUses: Number(f.get("maxUses")) }); setAdd(null); await reload(); }}>
        <Field name="code" label="Code" autoCapitalize="characters" /><div className="two"><Field name="kind" label="Type" value={promoKind} onChange={(ev) => setPromoKind(ev.target.value)} options={[["percent", "Percent off"], ["fixed", `Amount off the order (${e.currency})`]]} /><Field name="amount" label={promoKind === "percent" ? "Percent" : "Amount"} type="number" min={1} defaultValue={10} /></div>
        <Field name="maxUses" label="How many orders can use it" type="number" min={1} defaultValue={50} /></Form></Dialog>}
    </div>
  );
}
