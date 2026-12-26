import { useState } from "react";
import { api, ApiError, plural, useLoad, when } from "../lib.ts";
import { Empty, Field, Form, Loading, Notice, Tag, useToast } from "../ui.tsx";

export function Messages({ event: e, tiers }: { event: any; tiers: any[] }) {
  const { data, error, reload } = useLoad(`/events/${e.id}/announcements`);
  const [category, setCategory] = useState("operational");
  const [warned, setWarned] = useState(false);
  const [round, setRound] = useState(0);
  const toast = useToast();
  if (!data) return <Loading error={error} retry={reload} />;
  if (e.status === "draft") return <Empty title="Publish first"><p>You can message attendees once the event is live.</p></Empty>;
  return (
    <div className="columns even">
      <section><h2>New message</h2>
        <Form key={round} submit="Send message" busyLabel="Sending" onSubmit={async (f) => {
          try {
            await api("POST", `/events/${e.id}/announcements`, { subject: f.get("subject"), body: f.get("body"), category, tierId: f.get("tierId") || null, confirmOperational: f.get("confirm") === "on" });
          } catch (err) { if ((err as ApiError).code === "looks_promotional") setWarned(true); throw err; }
          setWarned(false); setRound(round + 1); toast("Message sent"); setTimeout(reload, 800);
        }}>
          <Field name="category" label="Type" value={category} onChange={(ev) => { setCategory(ev.target.value); setWarned(false); }} options={[["operational", "Event update"], ["marketing", "Marketing"]]}
            hint={category === "operational" ? `Goes to everyone with a ticket (${data.audience.operational}).` : `Goes only to people who opted in (${data.audience.marketing}), at most once a day, and never between 10 p.m. and 8 a.m. at the venue.`} />
          <Field name="tierId" label="Send to" options={[["", "All ticket types"], ...tiers.map((t) => [t.id, t.name] as [string, string])]} />
          <Field name="subject" label="Subject" /><Field name="body" label="Message" rows={6} />
          {category === "operational" && <p className="hint">Updates to all ticket types also appear on the event page.</p>}
          {warned && category === "operational" && <label className="check"><input type="checkbox" name="confirm" /><span>This really is an event update. Send it to everyone.</span></label>}
        </Form></section>
      <section><h2>Sent</h2>{data.announcements.length ? data.announcements.map((a: any) => <article key={a.id} className="update"><h3>{a.subject}</h3><p className="pre">{a.body}</p><p className="meta">{when(a.created_at)} · {plural(a.recipients, "person", "people")}{a.tier_name && ` · ${a.tier_name}`} {a.category === "marketing" && <Tag>Marketing</Tag>}</p></article>) : <Notice><p>Tickets, reminders the day before, schedule changes and refunds are emailed automatically. Use this for anything else.</p></Notice>}</section>
    </div>
  );
}
