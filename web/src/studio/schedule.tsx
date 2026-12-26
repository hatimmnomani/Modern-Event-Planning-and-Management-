import { useState, type ChangeEvent } from "react";
import { api, ApiError, plural, useLive, useLoad } from "../lib.ts";
import { Button, Dialog, Empty, Field, Form, Loading, Notice, useAction, useToast } from "../ui.tsx";
import { Agenda, tracksOf, type Session } from "../pages/agenda.tsx";
import { parseCsv } from "./csv.ts";

const COLUMNS = ["title", "start", "end", "room", "track", "speaker", "capacity", "description"];
export function Schedule({ event: e }: { event: any }) {
  const { data, error, reload } = useLoad<Session[]>(`/events/${e.id}/sessions`);
  useLive(`/events/${e.id}/live`, ["schedule"], reload);
  const [edit, setEdit] = useState<Partial<Session> | null>(null);
  const [problem, setProblem] = useState("");
  const { busy, run } = useAction();
  const toast = useToast();
  const day = e.starts_local.slice(0, 10);

  const upload = async (ev: ChangeEvent<HTMLInputElement>) => {
    const file = ev.target.files?.[0];
    ev.target.value = "";
    if (!file) return;
    setProblem("");
    try {
      const [head, ...rows] = parseCsv(await file.text());
      const at = Object.fromEntries(COLUMNS.map((c) => [c, head!.findIndex((h) => h.trim().toLowerCase() === c)]));
      const missing = ["title", "start", "end"].filter((c) => at[c]! < 0);
      if (missing.length) throw new Error(`The file needs a column named ${missing.join(", ")}.`);
      const cell = (r: string[], c: string) => (at[c]! < 0 ? "" : r[at[c]!] ?? "").trim();
      // "09:30" means the event's first day; "2027-02-02 09:30" names one.
      const clock = (v: string) => (/^\d{1,2}:\d\d$/.test(v) ? `${day}T${v.padStart(5, "0")}` : v.replace(" ", "T").slice(0, 16));
      const sessions = rows.map((r) => ({ title: cell(r, "title"), startsLocal: clock(cell(r, "start")), endsLocal: clock(cell(r, "end")), room: cell(r, "room"), track: cell(r, "track") || "Main", speaker: cell(r, "speaker"), description: cell(r, "description"), capacity: Number(cell(r, "capacity")) || null }));
      if (!sessions.length) throw new Error("The file has no sessions in it.");
      await api("POST", `/events/${e.id}/sessions`, { sessions });
      await reload(); toast(`${plural(sessions.length, "session")} added`);
    } catch (err) {
      const f = err instanceof ApiError ? Object.entries(err.fields)[0] : undefined, row = f && /^sessions\.(\d+)\.(\w+)/.exec(f[0]);
      setProblem(row ? `Row ${Number(row[1]) + 2} of the file: ${f![1]}. Nothing was imported.` : `${(err as Error).message} Nothing was imported.`);
    }
  };
  const importer = <label className="btn quiet file">Import CSV<input type="file" accept=".csv,text/csv" onChange={upload} /></label>;
  if (!data) return <Loading error={error} retry={reload} />;
  return <>
    <div className="head"><p>Rooms and speakers cannot be double-booked. Moving a session emails everyone who saved it.</p><div className="row">{importer}<Button onClick={() => setEdit({})}>Add session</Button></div></div>
    {problem && <Notice tone="bad"><p>{problem}</p></Notice>}
    {!data.length ? <Empty title="No sessions yet"><p>Add sessions one at a time, or import a CSV with the columns {COLUMNS.join(", ")}. Only the first three are needed.</p><a href={`data:text/csv;charset=utf-8,${encodeURIComponent(`${COLUMNS.join(",")}\nWelcome,09:30,10:00,Hall A,Main,Your speaker,,\n`)}`} download="programme-template.csv">Download a template</a></Empty>
      : <Agenda sessions={data} note={(s) => <span className="meta">{s.capacity ? `${s.booked} of ${s.capacity} places saved` : `${s.booked} saved`}</span>} action={(s) => <div className="row"><Button kind="quiet small" onClick={() => setEdit(s)}>Edit<span className="sr"> {s.title}</span></Button><Button kind="quiet small" busy={busy === s.id} onClick={() => confirm(`Cancel "${s.title}"? Everyone who saved it is emailed.`) && run(s.id, async () => { await api("POST", `/sessions/${s.id}/cancel`); await reload(); }, "Session cancelled")}>Cancel<span className="sr"> {s.title}</span></Button></div>} />}
    {edit && <Dialog title={edit.id ? "Edit session" : "Add a session"} onClose={() => setEdit(null)}>
      <Form submit="Save session" busyLabel="Saving" onSubmit={async (f) => {
        const b = { ...Object.fromEntries(f), capacity: Number(f.get("capacity")) || null, track: f.get("track") || "Main" };
        await api(edit.id ? "PUT" : "POST", edit.id ? `/sessions/${edit.id}` : `/events/${e.id}/sessions`, edit.id ? b : { sessions: [b] }).catch((err) => {
          if (err instanceof ApiError) err.fields = Object.fromEntries(Object.entries(err.fields).map(([k, v]) => [k.replace(/^sessions\.0\./, ""), v]));
          throw err; });
        setEdit(null); await reload(); toast("Session saved"); }}>
        <Field name="title" label="Title" defaultValue={edit.title} /><Field name="speaker" label="Speaker" optional defaultValue={edit.speaker} />
        <div className="two"><Field name="startsLocal" label="Starts" type="datetime-local" min={e.starts_local} max={e.ends_local} defaultValue={edit.starts_local ?? e.starts_local} /><Field name="endsLocal" label="Ends" type="datetime-local" min={e.starts_local} max={e.ends_local} defaultValue={edit.ends_local} /></div>
        <div className="two"><Field name="room" label="Room" optional defaultValue={edit.room} /><Field name="track" label="Track" list="tracks" defaultValue={edit.track ?? "Main"} /></div><datalist id="tracks">{tracksOf(data).map((t) => <option key={t} value={t} />)}</datalist>
        <Field name="capacity" label="Places" optional hint="Leave blank for no limit" type="number" min={1} defaultValue={edit.capacity ?? ""} className="narrow" /><Field name="description" label="Description" optional rows={3} defaultValue={edit.description} />
      </Form></Dialog>}
  </>;
}
