import { useState } from "react";
import { useNavigate } from "react-router";
import { api, CATEGORIES, ZONES } from "../lib.ts";
import { Button, Check, Dialog, Field, Form, useToast } from "../ui.tsx";

const THEMES: [string, string][] = [["cobalt", "Cobalt"], ["marigold", "Marigold"], ["plum", "Plum"], ["fern", "Fern"], ["brick", "Brick"]];
export function EventFields({ event: e }: { event?: any }) {
  const [format, setFormat] = useState(e?.format ?? "in_person");
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone.replace("Calcutta", "Kolkata");
  const today = new Date().toISOString().slice(0, 10);
  const [start, setStart] = useState(e?.starts_local ?? "");
  return <>
    <Field name="title" label="Event name" defaultValue={e?.title} maxLength={120} />
    <Field name="summary" label="One-line summary" optional defaultValue={e?.summary} maxLength={240} />
    <div className="two"><Field name="startsLocal" label="Starts" type="datetime-local" min={`${today}T00:00`} defaultValue={e?.starts_local} onChange={(ev) => setStart(ev.target.value)} /><Field name="endsLocal" label="Ends" type="datetime-local" min={start || `${today}T00:00`} defaultValue={e?.ends_local} /></div>
    <Field name="timezone" label="Time zone" hint="The zone at the venue. Times stay correct if clocks change." options={ZONES} defaultValue={e?.timezone ?? (ZONES.includes(zone) ? zone : "Asia/Kolkata")} />
    <Field name="format" label="Format" options={[["in_person", "In person"], ["online", "Online"], ["hybrid", "In person and online"]]} value={format} onChange={(ev) => setFormat(ev.target.value)} />
    {format !== "online" && <><Field name="venue" label="Venue" defaultValue={e?.venue} /><div className="two"><Field name="address" label="Street address" optional defaultValue={e?.address} /><Field name="city" label="City" optional defaultValue={e?.city} /></div></>}
    {format !== "in_person" && <Field name="onlineUrl" label="Online link" type="url" optional hint="Shown only to people with a ticket" defaultValue={e?.online_url} />}
    <Field name="description" label="Description" optional rows={6} defaultValue={e?.description} />
    <div className="two"><Field name="category" label="Category" options={CATEGORIES} defaultValue={e?.category} /><Field name="theme" label="Colour" options={THEMES} defaultValue={e?.theme} /></div>
    <div className="two"><Field name="currency" label="Currency" options={["INR", "USD", "EUR", "GBP", "AED", "SGD"]} defaultValue={e?.currency} /><Field name="taxPercent" label="Tax included in prices (%)" hint="Ask your accountant which rate applies" type="number" min={0} max={60} step="0.01" defaultValue={e?.tax_percent ?? 0} /></div>
    {e && <Field name="contactEmail" label="Contact email" type="email" hint="Shown on the event page" defaultValue={e.contact_email} />}
    <Check name="listed" defaultChecked={e?.listed ?? true}>List this event on the public home page</Check>
  </>;
}
export function eventBody(f: FormData) {
  const b: Record<string, unknown> = Object.fromEntries(f);
  if (!b.contactEmail) delete b.contactEmail;
  return { ...b, taxPercent: Number(b.taxPercent || 0), listed: f.get("listed") === "on" };
}

export function Details({ data, reload }: { data: any; reload: () => Promise<void> }) {
  const e = data.event;
  const toast = useToast();
  const go = useNavigate();
  const [cancelling, setCancelling] = useState(false);
  return (
    <div className="mid">
      {e.status !== "cancelled" ? <Form submit="Save changes" busyLabel="Saving" onSubmit={async (f) => { await api("PATCH", `/events/${e.id}`, eventBody(f)); await reload(); toast("Saved"); }}>
        {e.status === "published" && <p>If you change the time or place, everyone with a ticket is emailed. Sessions move with the start time.</p>}
        <EventFields event={e} /></Form> : <p>This event was cancelled and can no longer be edited.</p>}
      {e.status === "published" && <section className="danger-zone"><h2>Cancel event</h2><p>Closes registration, refunds every paid order and emails everyone with a ticket.</p><Button kind="danger" onClick={() => setCancelling(true)}>Cancel this event</Button></section>}
      {cancelling && <Dialog title="Cancel this event?" onClose={() => setCancelling(false)}>
        <p>All tickets are cancelled and refunded. This cannot be undone.</p>
        <Form submit="Cancel event and refund everyone" busyLabel="Cancelling" onSubmit={async (f) => { const r = await api("POST", `/events/${e.id}/cancel`, { confirmTitle: f.get("confirmTitle") }); setCancelling(false); toast(`Event cancelled. Orders being refunded: ${r.refunding}`); await reload(); go(`/studio/events/${e.id}`); }}>
          <Field name="confirmTitle" label={<>Type <strong>{e.title}</strong> to confirm</>} autoComplete="off" /></Form></Dialog>}
    </div>
  );
}
