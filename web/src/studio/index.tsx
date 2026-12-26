import { useState } from "react";
import { Link, Navigate, NavLink, Route, Routes, useNavigate, useParams } from "react-router";
import { api, dayName, plural, price, range, time, useLoad, useTitle, when } from "../lib.ts";
import { Button, DateStrap, Empty, Field, Form, Loading, Notice, Page, Tag, useAction, useMe, useToast } from "../ui.tsx";
import { CheckIn } from "./checkin.tsx";
import { Details, EventFields, eventBody } from "./details.tsx";
import { Messages } from "./messages.tsx";
import { Orders } from "./orders.tsx";
import { Overview } from "./overview.tsx";
import { Schedule } from "./schedule.tsx";
import { TierEditor, Tickets } from "./tickets.tsx";

export default function Studio() {
  const { me } = useMe();
  if (me === undefined) return <Page><Loading error={null} /></Page>;
  if (!me) return <Navigate to="/login" replace />;
  return (
    <Routes>
      <Route index element={<EventList />} />
      <Route path="events/:id/*" element={<Workspace />} />
      {me.role === "owner" && <><Route path="new" element={<Wizard />} /><Route path="new/:id" element={<Wizard />} /><Route path="mailbox" element={<Mailbox />} /><Route path="organisation" element={<Organisation />} /></>}
      <Route path="*" element={<Navigate to="/studio" replace />} />
    </Routes>
  );
}
export const StatusTag = ({ e }: { e: any }) => e.status === "cancelled" ? <Tag tone="bad">Cancelled</Tag> : e.status === "draft" ? <Tag tone="warn">Draft</Tag> : new Date(e.ends_at) < new Date() ? <Tag>Ended</Tag> : <Tag tone="good">On sale</Tag>;

function EventList() {
  const { me } = useMe();
  const { data, error, reload } = useLoad<any[]>("/events");
  useTitle("My events");
  const owner = me!.role === "owner";
  return (
    <Page>
      <div className="head"><div><h1>{owner ? "My events" : "Check-in"}</h1><p>{me!.organiser}</p></div>{owner && <Link className="btn" to="/studio/new">New event</Link>}</div>
      {!data ? <Loading error={error} retry={reload} /> : !data.length ? <Empty title="No events yet">{owner && <><p>Three short steps take you from a name to a page people can register on.</p><Link className="btn" to="/studio/new">Create your first event</Link></>}</Empty> : (
        <ul className="events">{data.map((e) => (
          <li key={e.id}><DateStrap local={e.starts_local} theme={e.theme} />
            <div><h2><Link to={owner ? (e.status === "draft" ? `/studio/new/${e.id}` : `/studio/events/${e.id}`) : `/studio/events/${e.id}/check-in`}>{e.title}</Link></h2><p className="meta">{dayName(e.starts_local)}, {time(e.starts_local)} · {e.format === "online" ? "Online" : e.city || "In person"}</p><StatusTag e={e} /></div>
            <div className="fill"><strong>{e.sold}</strong> of {e.capacity} tickets<Meter value={e.sold} max={e.capacity} label={`${e.title}: tickets sold`} /></div>
          </li>))}</ul>)}
    </Page>
  );
}
export const Meter = ({ value, max, label }: { value: number; max: number; label: string }) => <div className="meter" role="img" aria-label={`${label}: ${value} of ${max}`}><i style={{ width: `${max ? Math.min(100, (value / max) * 100) : 0}%` }} /></div>;

const STEPS = ["The event", "Tickets", "Check and publish"];
function Wizard() {
  const { id } = useParams();
  const go = useNavigate();
  const [step, setStep] = useState(id ? 1 : 0);
  const { data, error, reload } = useLoad(id ? `/events/${id}` : null);
  const { busy, run } = useAction();
  const toast = useToast();
  useTitle("New event");
  if (id && !data) return <Page><Loading error={error} retry={reload} /></Page>;
  if (data && data.event.status !== "draft") return <Navigate to={`/studio/events/${id}`} replace />;
  const e = data?.event;
  return (
    <Page className="mid">
      <h1>{e ? e.title : "New event"}</h1>
      <ol className="steps">{STEPS.map((s, i) => <li key={s} aria-current={i === step ? "step" : undefined} className={i < step ? "done" : ""}>{i < step || (id && i !== step && i < 2) ? <button className="link" onClick={() => setStep(i)}>{s}</button> : s}</li>)}</ol>
      {step === 0 && <Form key={e?.id ?? "new"} submit="Save and add tickets" busyLabel="Saving" onSubmit={async (f) => {
        const saved = await api(id ? "PATCH" : "POST", id ? `/events/${id}` : "/events", eventBody(f));
        if (id) { await reload(); setStep(1); } else go(`/studio/new/${saved.id}`, { replace: true }), setStep(1);
      }}><EventFields event={e} /></Form>}
      {step === 1 && e && <>
        <TierEditor event={e} tiers={data.tiers} reload={reload} startOpen={data.tiers.length === 0} />
        <div className="actions"><Button disabled={!data.tiers.length} onClick={() => setStep(2)}>Continue</Button><Button kind="quiet" onClick={() => setStep(0)}>Back</Button></div></>}
      {step === 2 && e && <>
        <div className="panel"><h2>{e.title}</h2><p>{e.summary}</p><p>{range(e.starts_local, e.ends_local)}<br />{e.format === "online" ? "Online" : [e.venue, e.address, e.city].filter(Boolean).join(", ") || "No venue yet"}</p>
          <ul className="lines">{data.tiers.map((t: any) => <li key={t.id}><span>{t.name}, {plural(t.capacity, "place")}</span><span>{price(t.price_minor, e.currency)}</span></li>)}</ul></div>
        <p>Publishing puts the page online{e.listed ? " and lists it on the home page" : ""}. You can still edit details, tickets and the programme afterwards.</p>
        <div className="actions"><Button busy={busy === "p"} onClick={() => run("p", async () => { await api("POST", `/events/${id}/publish`); toast("Your event is live"); go(`/studio/events/${id}`); })}>Publish event</Button><Link className="btn quiet" to="/studio">Keep as draft</Link></div></>}
    </Page>
  );
}

function Workspace() {
  const { id } = useParams();
  const { me } = useMe();
  const { data, error, reload } = useLoad(`/events/${id}`);
  const owner = me!.role === "owner";
  useTitle(data?.event.title ?? "Event");
  if (!data && !(error && error.status === 0)) return <Page><Loading error={error} retry={reload} /></Page>;
  const e = data?.event;
  const tabs = [["", "Overview"], ["tickets", "Tickets"], ["orders", "Orders"], ["schedule", "Schedule"], ["messages", "Messages"], ["check-in", "Check-in"], ["details", "Details"]];
  const p = { data, reload };
  return (
    <Page>
      <div className="head"><div><p className="crumb"><Link to="/studio">My events</Link></p><h1>{e?.title ?? "Check-in"}</h1>{e && <p>{range(e.starts_local, e.ends_local)} <StatusTag e={e} /></p>}</div>
        {owner && e && e.status !== "draft" && <a className="btn quiet" href={`/e/${e.slug}`} target="_blank" rel="noreferrer">View event page</a>}
        {owner && e?.status === "draft" && <Link className="btn" to={`/studio/new/${e.id}`}>Finish and publish</Link>}</div>
      {owner && <nav className="tabs" aria-label="Event sections">{tabs.map(([to, label]) => <NavLink key={to} end={to === ""} to={to ? `/studio/events/${id}/${to}` : `/studio/events/${id}`}>{label}</NavLink>)}</nav>}
      <Routes>
        <Route path="check-in" element={<CheckIn id={id!} />} />
        {owner && e && <>
          <Route index element={<Overview event={e} />} />
          <Route path="tickets" element={<Tickets {...p} />} />
          <Route path="orders" element={<Orders event={e} />} />
          <Route path="schedule" element={<Schedule event={e} />} />
          <Route path="messages" element={<Messages event={e} tiers={data.tiers} />} />
          <Route path="details" element={<Details {...p} />} /></>}
        <Route path="*" element={<Navigate to={`/studio/events/${id}/check-in`} replace />} />
      </Routes>
    </Page>
  );
}

function Mailbox() {
  const { data, error, reload } = useLoad("/messages");
  const [open, setOpen] = useState<string | null>(null);
  useTitle("Mailbox");
  return (
    <Page className="mid"><h1>Mailbox</h1>
      {!data ? <Loading error={error} retry={reload} /> : <>
        {data.live ? <p>The last 200 emails sent to your attendees.</p> : <Notice><p><strong>Demo mode.</strong> No email leaves this computer. Each message appears here instead, and its links work.</p></Notice>}
        <ul className="mail">{data.messages.map((m: any) => (
          <li key={m.id}><button aria-expanded={open === m.id} onClick={() => setOpen(open === m.id ? null : m.id)}><strong>{m.subject}</strong><span>{m.recipient}</span><time>{when(m.created_at)}</time></button>
            {open === m.id && <div className="mail-body"><p>{m.category === "marketing" && <Tag>Marketing</Tag>} <Tag>{({ queued: "Waiting to send", sent: "Sent", demo: "Demo, not sent", skipped: "Not sent" } as any)[m.status]}</Tag></p><p className="pre">{linkify(m.body)}</p></div>}</li>))}</ul></>}
    </Page>
  );
}
const linkify = (s: string) => s.split(/(https?:\/\/\S+)/).map((x, i) => (i % 2 ? <a key={i} href={x}>{x}</a> : x));

const ACTIONS: Record<string, string> = { "event.created": "Created event", "event.updated": "Edited event", "event.published": "Published event", "event.cancelled": "Cancelled event", "order.refunded": "Refunded order", "order.erased": "Erased personal data", "attendees.exported": "Exported attendees", "announcement.sent": "Sent message", "sessions.added": "Added sessions", "session.cancelled": "Cancelled session", "team.added": "Added team member", "team.removed": "Removed team member", "organisation.updated": "Edited organisation" };
function Organisation() {
  const { data, error, reload } = useLoad("/organisation");
  const { me, refresh } = useMe();
  const { run } = useAction();
  const toast = useToast();
  useTitle("Organisation");
  if (!data) return <Page><Loading error={error} retry={reload} /></Page>;
  const p = data.profile;
  return (
    <Page className="mid"><h1>Organisation</h1>
      <Form submit="Save" busyLabel="Saving" onSubmit={async (f) => { await api("PATCH", "/organisation", Object.fromEntries(f)); await refresh(); toast("Saved"); }}>
        <Field name="name" label="Name" hint="Shown on event pages" defaultValue={p.name} />
        <h2>Invoices</h2>
        <Field name="legalName" label="Legal name" optional defaultValue={p.legal_name} /><Field name="taxId" label="GSTIN or tax ID" optional defaultValue={p.tax_id} />
        <Field name="address" label="Address" optional rows={2} defaultValue={p.address} /><Field name="invoicePrefix" label="Invoice prefix" hint="Numbers look like EVT/26-27/0001" defaultValue={p.invoice_prefix} className="narrow" />
      </Form>
      <h2>Team</h2>
      <table><thead><tr><th>Name</th><th>Email</th><th>Can do</th><th><span className="sr">Actions</span></th></tr></thead><tbody>{data.team.map((u: any) => <tr key={u.id}><td>{u.name}</td><td>{u.email}</td><td>{u.role === "owner" ? "Everything" : "Check-in only"}</td><td>{u.id !== me!.id && <Button kind="quiet small" onClick={() => confirm(`Remove ${u.name}? They are signed out at once.`) && run(u.id, async () => { await api("DELETE", `/organisation/team/${u.id}`); await reload(); }, "Removed")}>Remove</Button>}</td></tr>)}</tbody></table>
      <details><summary>Add a team member</summary>
        <Form key={data.team.length} submit="Add" busyLabel="Adding" onSubmit={async (f) => { await api("POST", "/organisation/team", Object.fromEntries(f)); await reload(); toast("Team member added"); }}>
          <Field name="name" label="Name" /><Field name="email" label="Email" type="email" /><Field name="password" label="Starting password" type="password" autoComplete="new-password" hint="At least 10 characters. Share it with them privately." />
          <Field name="role" label="Access" options={[["staff", "Check-in only"], ["owner", "Everything"]]} /></Form></details>
      <h2>Recent activity</h2>
      {data.audit.length ? <ul className="log">{data.audit.map((a: any, i: number) => <li key={i}><time>{when(a.at)}</time> <strong>{ACTIONS[a.action] ?? a.action}</strong>: {a.subject} <span className="meta">by {a.actor}</span></li>)}</ul> : <p>Nothing yet.</p>}
    </Page>
  );
}
