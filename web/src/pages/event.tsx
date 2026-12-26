import { useMemo, useRef, useState } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router";
import { api, ApiError, plural, price, range, useLive, useLoad, useTitle, when, zoneLabel } from "../lib.ts";
import { Check, DateStrap, Dialog, Field, Form, Loading, Notice, Page, place, Stepper, useToast } from "../ui.tsx";
import { Agenda } from "./agenda.tsx";

export function EventPage() {
  const { slug } = useParams();
  const [query] = useSearchParams();
  const offerToken = query.get("offer");
  const { data, error, reload } = useLoad(`/public/events/${slug}`);
  const offer = useLoad(offerToken ? `/public/events/${slug}/offer/${offerToken}` : null);
  useLive(data ? `/public/events/${slug}/live` : null, ["schedule", "announcement", "event"], reload);
  useTitle(data?.event.title ?? "");
  const [waiting, setWaiting] = useState<any>(null);
  const toast = useToast();
  if (!data) return <Page><Loading error={error} retry={reload} /></Page>;
  const { event: e, tiers, sessions, announcements } = data;
  const open = e.status === "published" && new Date(e.ends_at) > new Date();
  const local = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const yours = new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }).format(new Date(e.starts_at));
  const theirs = new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: e.timezone }).format(new Date(e.starts_at));

  return (
    <Page className="event-page">
      <div className="event-head">
        <DateStrap local={e.starts_local} theme={e.theme} big />
        <div>
          <h1>{e.title}</h1>
          <p className="lede">{e.summary}</p>
          <dl className="facts">
            <div><dt>When</dt><dd>{range(e.starts_local, e.ends_local)}<small>{zoneLabel(e.timezone, e.starts_at)}{yours !== theirs && `. That is ${yours} where you are (${local.split("/").pop()!.replaceAll("_", " ")}).`}</small></dd></div>
            <div><dt>Where</dt><dd>{place(e)}<small>{e.format === "online" ? "You get the link with your ticket" : e.address}</small></dd></div>
            <div><dt>Host</dt><dd>{e.organiser}<small><a href={`mailto:${e.contact_email}`}>{e.contact_email}</a></small></dd></div>
          </dl>
          {open && <a className="btn jump" href="#tickets">Get tickets</a>}
        </div>
      </div>
      {e.status === "cancelled" && <Notice tone="bad"><p>This event has been cancelled. Ticket holders are being refunded and told by email.</p></Notice>}
      <div className="columns">
        <div>
          {announcements.length > 0 && <section><h2>Updates</h2>{announcements.map((a: any) => <article key={a.id} className="update"><h3>{a.subject}</h3><p className="pre">{a.body}</p><p className="meta">{when(a.created_at)}</p></article>)}</section>}
          {e.description && <section><h2>About</h2><p className="pre prose">{e.description}</p></section>}
          {sessions.length > 0 && <section><h2>Programme</h2><Agenda sessions={sessions} /><p><a href={`/api/public/events/${slug}/calendar.ics`}>Add the programme to your calendar</a></p></section>}
        </div>
        <section id="tickets" className="panel">
          {!open ? <><h2>Tickets</h2><p>Registration is closed.</p></>
            : offerToken && !offer.data ? <><h2>Your held ticket</h2><Loading error={offer.error} /></>
            : <Register key={offerToken ?? "open"} slug={slug!} data={data} offer={offer.data} offerToken={offerToken} reload={reload} onWaitlist={setWaiting} />}
        </section>
      </div>
      {waiting && (
        <Dialog title={`Join the waitlist: ${waiting.name}`} onClose={() => setWaiting(null)}>
          <p>If a place opens we hold it for you and email a private link. Places go out in the order people joined.</p>
          <Form submit="Join waitlist" busyLabel="Joining" onSubmit={async (f) => {
            await api("POST", `/public/events/${slug}/waitlist`, { tierId: waiting.id, name: f.get("name"), email: f.get("email") });
            setWaiting(null); toast("You're on the waitlist. We'll email you if a place opens.");
          }}>
            <Field name="name" label="Name" autoComplete="name" /><Field name="email" label="Email" type="email" autoComplete="email" />
          </Form>
        </Dialog>
      )}
    </Page>
  );
}

function Register({ slug, data, offer, offerToken, reload, onWaitlist }: { slug: string; data: any; offer: any; offerToken: string | null; reload: () => void; onWaitlist: (t: any) => void }) {
  const { event: e, questions } = data;
  const go = useNavigate();
  const tiers: any[] = offer ? [{ id: offer.tier_id, name: offer.tier_name, price_minor: offer.price_minor }] : data.tiers;
  const [qty, setQty] = useState<Record<string, number>>(offer ? { [offer.tier_id]: 1 } : tiers.length === 1 && tiers[0].available > 0 && !tiers[0].closed ? { [tiers[0].id]: 1 } : {});
  const [step, setStep] = useState(offer ? 2 : 1);
  const [buyer, setBuyer] = useState({ name: offer?.name ?? "", email: offer?.email ?? "" });
  const heading = useRef<HTMLHeadingElement>(null);
  // One key per basket: a double tap or a retry after a dropped connection cannot create two orders.
  const key = useMemo(() => crypto.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`, [JSON.stringify(qty)]);
  const [attempt, setAttempt] = useState(0);
  const list = tiers.flatMap((t) => Array.from({ length: qty[t.id] ?? 0 }, () => t));
  const total = list.reduce((s, t) => s + t.price_minor, 0);
  const move = (n: number) => { setStep(n); setTimeout(() => heading.current?.focus()); };

  if (step === 1) return (
    <>
      <h2 ref={heading} tabIndex={-1}>Tickets</h2>
      <ul className="tiers">{tiers.map((t) => {
        const max = Math.min(t.available, t.max_per_order), out = t.available === 0;
        return (
          <li key={t.id}>
            <div><h3>{t.name}</h3>{t.description && <p>{t.description}</p>}<p><strong>{price(t.price_minor, e.currency)}</strong>{!t.closed && !out && t.available <= 10 && <span className="low"> · {t.available} left</span>}</p></div>
            {t.closed ? <span>Sales ended</span> : out ? <button className="btn quiet small" onClick={() => onWaitlist(t)}>Join waitlist<span className="sr"> for {t.name}</span></button>
              : <Stepper label={t.name} value={Math.min(qty[t.id] ?? 0, max)} max={max} onChange={(n) => setQty({ ...qty, [t.id]: n })} />}
          </li>);
      })}</ul>
      <p className="total"><span>Total{e.tax_percent > 0 && <small>Tax included. No fees added later.</small>}</span><strong>{list.length ? price(total, e.currency) : "None chosen"}</strong></p>
      <button className="btn wide" disabled={!list.length} onClick={() => move(2)}>{list.length ? "Continue" : "Choose a ticket"}</button>
    </>
  );

  const submit = async (f: FormData) => {
    const name = String(f.get("buyer.name")), mail = String(f.get("buyer.email"));
    const attendees = list.map((t, i) => ({
      tierId: t.id, name: String(f.get(`attendees.${i}.name`) || name), email: String(f.get(`attendees.${i}.email`) || mail),
      answers: Object.fromEntries(questions.filter((q: any) => asks(q, t)).map((q: any) => { const v = f.get(`attendees.${i}.answers.${q.id}`); return [q.id, q.kind === "checkbox" ? v === "on" : String(v ?? "")]; })),
    }));
    try {
      const order = await api("POST", `/public/events/${slug}/orders`, {
        buyer: { name, email: mail }, attendees, company: f.get("company") ?? "", taxId: f.get("taxId") ?? "", promoCode: f.get("promoCode") ?? "",
        marketingOptIn: f.get("marketing") === "on", offer: offerToken,
      }, { "idempotency-key": `${key}-${attempt}` });
      go(`/t/${order.token}`);
    } catch (err) {
      if (err instanceof ApiError && err.status > 0) {
        setAttempt(attempt + 1); // the order was refused, so the next try is a new one
        if (err.code === "sold_out") reload();
        // Problems with a copied-over name belong to the buyer's own field.
        for (const k of ["name", "email"]) if (err.fields[`buyer.${k}`]) for (const f of Object.keys(err.fields)) if (/^attendees\.\d+\.(name|email)$/.test(f)) delete err.fields[f];
      }
      throw err;
    }
  };
  return (
    <>
      <h2 ref={heading} tabIndex={-1}>Your details</h2>
      <p className="basket">{tiers.filter((t) => qty[t.id]).map((t) => `${qty[t.id]} × ${t.name}`).join(", ")} · <strong>{price(total, e.currency)}</strong>{!offer && <> <button className="link" onClick={() => move(1)}>Change</button></>}</p>
      {offer && <Notice>This place is held for you until {when(offer.offer_expires_at)}.</Notice>}
      <Form submit={total === 0 ? "Complete registration" : "Continue to payment"} busyLabel="Holding your tickets" onSubmit={submit}>
        <Field name="buyer.name" label="Name" autoComplete="name" defaultValue={buyer.name} onChange={(ev) => setBuyer({ ...buyer, name: ev.target.value })} />
        <Field name="buyer.email" label="Email" type="email" autoComplete="email" hint="Your tickets go here. No account needed." defaultValue={buyer.email} onChange={(ev) => setBuyer({ ...buyer, email: ev.target.value })} />
        {list.map((t, i) => {
          const qs = questions.filter((q: any) => asks(q, t));
          if (list.length === 1 && !qs.length) return null;
          return (
            <fieldset key={i}>
              {list.length > 1 && <><legend>{t.name}, ticket {i + 1}</legend>
                <Field name={`attendees.${i}.name`} label="Attendee name" optional hint={i === 0 ? "Left blank, we use your details. You can change them later." : undefined} placeholder={buyer.name} />
                <Field name={`attendees.${i}.email`} label="Attendee email" type="email" optional placeholder={buyer.email} /></>}
              {qs.map((q: any) => { const n = `attendees.${i}.answers.${q.id}`; return q.kind === "checkbox" ? <Check key={q.id} name={n}>{q.label}{!q.required && <span className="opt"> (optional)</span>}</Check>
                : <Field key={q.id} name={n} label={q.label} optional={!q.required} options={q.kind === "select" ? [["", "Choose"], ...q.options.map((o: string) => [o, o] as [string, string])] : undefined} />; })}
            </fieldset>);
        })}
        {total > 0 && <details><summary>Promo code</summary><Field name="promoCode" label="Code" optional autoCapitalize="characters" /></details>}
        {total > 0 && <details><summary>Company or tax details</summary><Field name="company" label="Company" optional autoComplete="organization" /><Field name="taxId" label="GSTIN or VAT number" optional /></details>}
        <Check name="marketing">Email me about future events from {e.organiser}<span className="opt"> (optional)</span></Check>
        <details className="privacy"><summary>How your details are used</summary><p>{e.organiser} uses your name, email and answers to issue tickets, run this event and send updates about it. From your ticket page you can download your data, stop marketing emails, or ask for your details to be erased after the event.</p></details>
      </Form>
      {total > 0 && <p className="hint">We hold {plural(list.length, "ticket")} for a few minutes while you pay.</p>}
    </>
  );
}
const asks = (q: any, t: any) => !q.tier_ids.length || q.tier_ids.includes(t.id);
