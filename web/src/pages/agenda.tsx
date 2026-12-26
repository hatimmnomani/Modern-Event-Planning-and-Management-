import { useState, type ReactNode } from "react";
import { dayName, time } from "../lib.ts";
import { Tag } from "../ui.tsx";

export interface Session { id: string; title: string; description: string; speaker: string; track: string; room: string; starts_local: string; ends_local: string; starts_at: string; ends_at: string; status: string; change_note: string; changed_at: string | null; capacity: number | null; full?: boolean; booked?: number }
export const overlaps = (a: Session, b: Session) => a.id !== b.id && a.starts_at < b.ends_at && a.ends_at > b.starts_at;
export const trackClass = (tracks: string[], t: string) => `track t${tracks.indexOf(t) % 6}`;
export const tracksOf = (s: Session[]) => [...new Set(s.map((x) => x.track))].sort();

/** A list grouped by start time, which stays readable on a phone. Wide screens can switch to a track-by-track grid. */
export function Agenda({ sessions, action, note }: { sessions: Session[]; action?: (s: Session) => ReactNode; note?: (s: Session) => ReactNode }) {
  const days = [...new Set(sessions.map((s) => s.starts_local.slice(0, 10)))];
  const tracks = tracksOf(sessions);
  const [day, setDay] = useState(days[0]);
  const [off, setOff] = useState<string[]>([]);
  const [grid, setGrid] = useState(false);
  const current = days.includes(day!) ? day : days[0];
  const shown = sessions.filter((s) => s.starts_local.startsWith(current!) && !off.includes(s.track));
  const slots = [...new Set(shown.map((s) => s.starts_local))];
  const card = (s: Session) => (
    <article key={s.id} className={`session ${trackClass(tracks, s.track)} ${s.status}`}>
      <div>
        <h4>{s.title}</h4>
        <p className="meta">{time(s.starts_local)} to {time(s.ends_local)}{s.room && ` · ${s.room}`}{s.speaker && ` · ${s.speaker}`}</p>
        <p className="tags"><Tag>{s.track}</Tag>
          {s.status === "cancelled" ? <Tag tone="bad">Cancelled</Tag> : s.changed_at && <Tag tone="warn">Updated: {s.change_note}</Tag>}
          {s.full && s.status !== "cancelled" && <Tag>Full</Tag>}{note?.(s)}</p>
        {s.description && <p>{s.description}</p>}
      </div>
      {s.status !== "cancelled" && action?.(s)}
    </article>
  );
  const visible = tracks.filter((t) => !off.includes(t) && shown.some((s) => s.track === t));
  return (
    <div className="agenda">
      <div className="agenda-tools">
        {days.length > 1 && <div className="pills" role="group" aria-label="Day">{days.map((d) => <button key={d} aria-pressed={d === current} onClick={() => setDay(d)}>{dayName(`${d}T00:00`)}</button>)}</div>}
        {tracks.length > 1 && <div className="pills" role="group" aria-label="Tracks shown">{tracks.map((t) => (
          <button key={t} className={trackClass(tracks, t)} aria-pressed={!off.includes(t)} onClick={() => setOff(off.includes(t) ? off.filter((x) => x !== t) : [...off, t])}>{t}</button>))}</div>}
        {tracks.length > 1 && <button className="link wide-only" aria-pressed={grid} onClick={() => setGrid(!grid)}>{grid ? "Show as a list" : "Show side by side"}</button>}
      </div>
      {shown.length === 0 && <p>No sessions in the tracks you have chosen.</p>}
      {grid && visible.length > 1 ? (
        <div className="grid-view" style={{ gridTemplateColumns: `4rem repeat(${visible.length}, 1fr)` }}>
          <span />{visible.map((t) => <h3 key={t}>{t}</h3>)}
          {slots.map((slot) => [<b key={slot} className="slot">{time(slot)}</b>, ...visible.map((t) => <div key={slot + t}>{shown.filter((s) => s.starts_local === slot && s.track === t).map(card)}</div>)])}
        </div>
      ) : slots.map((slot) => <section key={slot} className="slot-row"><h3 className="slot">{time(slot)}</h3><div>{shown.filter((s) => s.starts_local === slot).map(card)}</div></section>)}
    </div>
  );
}
