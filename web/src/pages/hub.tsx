import { useState } from "react";
import { Link, useParams } from "react-router";
import { api, money, plural, price, range, useLive, useLoad, useNow, useTitle, zoneLabel } from "../lib.ts";
import { Button, Dialog, Field, Form, Loading, Notice, Page, place, Tag, useAction, useToast } from "../ui.tsx";
import { Agenda, overlaps, type Session } from "./agenda.tsx";

/** Everything a guest needs after ordering, reached from one private link. */
export function Hub() {
  const { token } = useParams();
  const { data, error, reload, setData } = useLoad(`/orders/${token}`);
  const slug = data?.event.slug;
  const pub = useLoad(slug ? `/public/events/${slug}` : null);
  useLive(slug ? `/public/events/${slug}/live` : null, ["schedule", "announcement", "event"], () => { void reload(); void pub.reload(); });
  useTitle(data ? `Your tickets: ${data.event.title}` : "Your tickets");
  const [who, setWho] = useState<string | null>(null);
  const [edit, setEdit] = useState<any>(null);
  const { busy, run } = useAction();
  const toast = useToast();
  if (!data) return <Page><Loading error={error} retry={reload} /></Page>;
  const { order: o, event: e, tickets, bookmarks, invoices } = data;
  if (o.status === "pending") return <Pay token={token!} data={data} reload={reload} />;
  if (o.status === "expired") return <Page><h1>Your hold has ended</h1><p>These tickets went back on sale because the payment was not completed in time. You have not been charged.</p><Link className="btn" to={`/e/${e.slug}`}>Choose tickets again</Link></Page>;

  const valid = tickets.filter((t: any) => t.status === "valid");
  const person = valid.find((t: any) => t.id === who) ?? valid[0];
  const sessions: Session[] = pub.data?.sessions ?? [];
  const mine = new Set(bookmarks.filter((b: any) => b.ticket_id === person?.id).map((b: any) => b.session_id));
  const saved = sessions.filter((s) => mine.has(s.id) && s.status !== "cancelled");
  const toggle = (s: Session) => run(s.id, async () => {
    const on = mine.has(s.id);
    const r = await api(on ? "DELETE" : "PUT", `/orders/${token}/tickets/${person.id}/sessions/${s.id}`);
    setData({ ...data, bookmarks: on ? bookmarks.filter((b: any) => !(b.ticket_id === person.id && b.session_id === s.id)) : [...bookmarks, { ticket_id: person.id, session_id: s.id }] });
    toast(on ? "Removed from your schedule" : r.conflicts.length ? `Saved. It overlaps with ${r.conflicts[0].title}.` : "Saved to your schedule");
  });

  return (
    <Page className="hub">
      <h1>{valid.length ? "You're going to" : "Your order for"} <Link to={`/e/${e.slug}`}>{e.title}</Link></h1>
      <p className="lede">{range(e.starts_local, e.ends_local)} <small>({zoneLabel(e.timezone, e.starts_at)})</small><br />{place(e)}{e.address && `, ${e.address}`}</p>
      {e.status === "cancelled" && <Notice tone="bad"><p>This event has been cancelled. {o.status === "refunded" ? "Your order has been refunded." : "Your refund is on its way."}</p></Notice>}
      {o.status === "refund_required" && <Notice tone="warn"><p>Your payment arrived after the tickets could be held, so no tickets were issued. The organiser will return {money(o.total_minor, o.currency)}.</p></Notice>}
      {e.online_url && valid.length > 0 && <p><a className="btn" href={e.online_url} rel="noreferrer">Join online</a></p>}

      <div className="badges">{tickets.map((t: any) => (
        <article key={t.id} className={`badge ${e.theme} ${t.status}`}>
          <i className="cord" aria-hidden="true" />
          <h2>{t.attendee_name}</h2><p>{t.tier_name}</p>
          {t.status === "valid" ? <>
            <div className="qr" role="img" aria-label={`Entry QR code for ${t.attendee_name}`} dangerouslySetInnerHTML={{ __html: t.qr }} />
            <details><summary>Can't scan?</summary><code>{t.code.match(/.{4}/g).join(" ")}</code></details>
            {t.checked_in_at ? <Tag tone="good">Checked in</Tag> : <div className="row noprint">
              <Button kind="quiet small" onClick={() => setEdit(t)}>Change name</Button>
              {t.paid_minor === 0 && <Button kind="quiet small" busy={busy === t.id} onClick={() => confirm(`Cancel the ticket for ${t.attendee_name}? This cannot be undone.`) && run(t.id, async () => setData(await api("POST", `/orders/${token}/tickets/${t.id}/cancel`)), "Ticket cancelled")}>Cancel ticket</Button>}
            </div>}
          </> : <Tag tone="bad">{t.status === "cancelled" ? "Cancelled" : "Not issued"}</Tag>}
        </article>))}</div>
      <p className="noprint row"><Button kind="quiet" onClick={() => print()}>Print tickets</Button>{invoices.length > 0 && <Link className="btn quiet" to={`/t/${token}/invoice`}>Receipt and invoice</Link>}</p>

      {valid.length > 0 && sessions.length > 0 && (
        <section className="noprint">
          <h2>Your schedule</h2>
          {valid.length > 1 && <div className="field narrow"><label htmlFor="who">Schedule for</label><select id="who" value={person.id} onChange={(ev) => setWho(ev.target.value)}>{valid.map((t: any, i: number) => <option key={t.id} value={t.id}>{t.attendee_name} ({t.tier_name}, ticket {i + 1})</option>)}</select></div>}
          <p>{saved.length ? <>{plural(saved.length, "session")} saved. <a href={`/api/orders/${token}/calendar.ics?ticket=${person.id}`}>Add to calendar</a></> : "Save the sessions you want. We'll email you if one of them moves."}</p>
          <Agenda sessions={sessions}
            note={(s) => { const clash = mine.has(s.id) && s.status !== "cancelled" && saved.find((x) => overlaps(s, x)); return clash ? <Tag tone="warn">Overlaps with {clash.title}</Tag> : null; }}
            action={(s) => <button className="btn small save" aria-pressed={mine.has(s.id)} disabled={busy === s.id || (s.full && !mine.has(s.id))} onClick={() => toggle(s)}>{mine.has(s.id) ? "Saved" : s.full ? "Full" : "Save"}<span className="sr"> {s.title}</span></button>} />
        </section>)}

      <Privacy token={token!} order={o} organiser={pub.data?.event.organiser ?? "the organiser"} reload={reload} />
      <p className="meta">Order {o.reference}. Need help? <a href={`mailto:${e.contact_email}?subject=${encodeURIComponent(`Order ${o.reference}`)}`}>{e.contact_email}</a></p>
      {edit && (
        <Dialog title="Change who is coming" onClose={() => setEdit(null)}>
          <p>The current QR code stops working and a new one is made. Send the new one to the person who will use it.</p>
          <Form submit="Save and make a new code" busyLabel="Saving" onSubmit={async (f) => { setData(await api("POST", `/orders/${token}/tickets/${edit.id}/reassign`, { name: f.get("name"), email: f.get("email") })); setEdit(null); toast("Ticket updated"); }}>
            <Field name="name" label="Attendee name" defaultValue={edit.attendee_name} /><Field name="email" label="Attendee email" type="email" defaultValue={edit.attendee_email} />
          </Form>
        </Dialog>)}
    </Page>
  );
}

function Pay({ token, data, reload }: { token: string; data: any; reload: () => Promise<void> }) {
  const { order: o, event: e, tickets } = data;
  const left = Math.max(0, Math.floor((new Date(o.hold_expires_at).getTime() - useNow(1000)) / 1000));
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState("");
  const pay = async (outcome: string) => {
    setBusy(outcome); setProblem("");
    try { await api("POST", `/orders/${token}/demo-pay`, { outcome }); await reload(); }
    catch (err) { setProblem((err as Error).message); }
    finally { setBusy(""); }
  };
  return (
    <Page className="pay">
      <h1>Pay for your tickets</h1>
      <p className="lede">{e.title}</p>
      {left > 0 ? <p className="timer">Held for you for <strong role="timer">{Math.floor(left / 60)}:{String(left % 60).padStart(2, "0")}</strong></p>
        : <Notice tone="warn"><p>Your hold has ended and the tickets are back on sale.</p><Link className="btn" to={`/e/${e.slug}`}>Choose tickets again</Link></Notice>}
      <div className="panel">
        <ul className="lines">{tickets.map((t: any) => <li key={t.id}><span>{t.tier_name}, {t.attendee_name}</span></li>)}</ul>
        {o.discount_minor > 0 && <p className="total minor"><span>Discount</span><span>−{money(o.discount_minor, o.currency)}</span></p>}
        <p className="total"><span>Total</span><strong>{price(o.total_minor, o.currency)}</strong></p>
        {problem && <Notice tone="bad">{problem}</Notice>}
        {data.demoPayments ? <>
          <Notice><p><strong>Demo payment.</strong> No card is asked for and no money moves.</p></Notice>
          <Button className="wide" busy={busy === "success"} disabled={!left || !!busy} onClick={() => pay("success")}>Pay {money(o.total_minor, o.currency)}</Button>
          <Button className="wide" kind="quiet" busy={busy === "failure"} disabled={!left || !!busy} onClick={() => pay("failure")}>Try a declined payment</Button>
        </> : <Notice tone="warn"><p>Online payment is not set up for this site.</p></Notice>}
      </div>
    </Page>
  );
}

function Privacy({ token, order, organiser, reload }: { token: string; order: any; organiser: string; reload: () => Promise<void> }) {
  const { busy, run } = useAction();
  if (order.erased_at) return <section id="privacy"><h2>Your data</h2><p>Your personal details were erased from this order.</p></section>;
  return (
    <section id="privacy" className="noprint">
      <h2>Your data</h2>
      <div className="row">
        <Button kind="quiet small" busy={busy === "m"} onClick={() => run("m", async () => { await api("POST", `/orders/${token}/marketing`, { granted: !order.marketing_opt_in }); await reload(); }, order.marketing_opt_in ? "Marketing emails stopped" : "Marketing emails turned on")}>{order.marketing_opt_in ? "Stop marketing emails" : "Get marketing emails"}</Button>
        <a className="btn quiet small" href={`/api/orders/${token}/data`} download="my-data.json">Download my data</a>
        <Button kind="quiet small" busy={busy === "e"} onClick={() => confirm("Erase your name, email and answers from this order? This cannot be undone.") && run("e", async () => { await api("POST", `/orders/${token}/erase`); await reload(); }, "Your details were erased")}>Erase my details</Button>
      </div>
      <p className="hint">Messages about this event always reach you. {organiser} sends marketing only if you turn it on.</p>
    </section>
  );
}
