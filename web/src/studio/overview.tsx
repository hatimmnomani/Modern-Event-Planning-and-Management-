import { useState } from "react";
import { Link } from "react-router";
import { dayName, money, plural, price, useLive, useLoad } from "../lib.ts";
import { Loading, Notice, useToast } from "../ui.tsx";
import { Meter } from "./index.tsx";

export function Overview({ event: e }: { event: any }) {
  const { data: d, error, reload } = useLoad(`/events/${e.id}/overview`);
  useLive(`/events/${e.id}/live`, ["sale", "checkin", "event"], reload);
  const toast = useToast();
  if (!d) return <Loading error={error} retry={reload} />;
  const t = d.totals, finished = t.completed + t.abandoned;
  const url = `${location.origin}/e/${e.slug}`;
  return (
    <div className="stack">
      {t.refunds_due > 0 && <Notice tone="warn"><p>{plural(t.refunds_due, "order needs", "orders need")} a refund because the payment arrived too late. <Link to="orders">See orders</Link></p></Notice>}
      <dl className="stats">
        <div><dt>Attending</dt><dd>{d.attendance.expected}</dd></div>
        <div><dt>Sales after refunds</dt><dd>{money(t.gross - t.refunded, e.currency)}</dd></div>
        <div><dt>Checkouts completed</dt><dd>{finished ? `${Math.round((t.completed / finished) * 100)}%` : "None yet"}</dd></div>
        <div><dt>On the waitlist</dt><dd>{d.waiting}</dd></div>
        <div><dt>Arrived</dt><dd>{d.attendance.arrived}</dd></div>
      </dl>
      {e.status === "published" && <div className="share"><label htmlFor="url">Share your event page</label><div className="row"><input id="url" readOnly value={url} onFocus={(ev) => ev.target.select()} /><button className="btn quiet" onClick={() => navigator.clipboard.writeText(url).then(() => toast("Link copied"), () => toast("Select the link and copy it", "bad"))}>Copy link</button></div></div>}
      <section><h2>Tickets by day</h2>{d.daily.length ? <Bars rows={fill(d.daily)} /> : <p>Sales will appear here after the first order.</p>}</section>
      <div className="columns even">
        <section><h2>Ticket types</h2><ul className="lines tall">{d.tiers.map((x: any) => <li key={x.id}><span>{x.name}, {price(x.price_minor, e.currency)}<Meter value={x.sold_qty} max={x.capacity} label={x.name} /></span><span>{x.sold_qty} of {x.capacity}</span></li>)}</ul></section>
        <section><h2>Most saved sessions</h2>{d.popular.length ? <ul className="lines tall">{d.popular.map((s: any) => <li key={s.id}><span>{s.title}</span><span>{s.booked}{s.capacity && ` of ${s.capacity}`}</span></li>)}</ul> : <p>Nobody has saved a session yet.</p>}</section>
      </div>
    </div>
  );
}

/** Adds the empty days back in, so a quiet week looks quiet. */
function fill(rows: { day: string; tickets: number }[]) {
  const by = new Map(rows.map((r) => [r.day, r.tickets])), out: { day: string; tickets: number }[] = [];
  for (let d = new Date(`${rows[0]!.day}T00:00Z`); out.length < 366; d = new Date(+d + 86400_000)) {
    const day = d.toISOString().slice(0, 10);
    if (day > rows.at(-1)!.day) break;
    out.push({ day, tickets: by.get(day) ?? 0 });
  }
  return out;
}
function Bars({ rows: all }: { rows: { day: string; tickets: number }[] }) {
  const rows = all.slice(-60);
  const [on, setOn] = useState<number | null>(null);
  const top = Math.max(...rows.map((r) => r.tickets)), step = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 5000].find((s) => top / s <= 4) ?? 10000, max = Math.ceil(top / step) * step;
  const W = 720, H = 180, L = 34, slot = (W - L) / Math.max(rows.length, 12), bar = Math.min(24, slot - 2);
  const y = (v: number) => H - (v / max) * (H - 10);
  const label = (i: number) => dayName(`${rows[i]!.day}T00:00`);
  return (
    <figure className="chart">
      <div className="plot" onPointerLeave={() => setOn(null)}>
        <svg viewBox={`0 0 ${W} ${H + 24}`} role="img" aria-label={`Tickets sold each day, highest ${top}`}>
          {Array.from({ length: max / step + 1 }, (_, i) => i * step).map((v) => <g key={v}><line x1={L} x2={W} y1={y(v)} y2={y(v)} className={v ? "gridline" : "axis"} /><text x={L - 8} y={y(v) + 4} textAnchor="end">{v}</text></g>)}
          {rows.map((r, i) => { const x = L + i * slot + (slot - bar) / 2, h = H - y(r.tickets), c = Math.min(4, h, bar / 2);
            return <g key={r.day} onPointerEnter={() => setOn(i)}>{r.tickets > 0 && <path className={on === i ? "bar on" : "bar"} d={`M${x},${H}V${H - h + c}q0,${-c} ${c},${-c}H${x + bar - c}q${c},0 ${c},${c}V${H}Z`} />}<rect x={L + i * slot} y={0} width={slot} height={H} fill="transparent" /></g>; })}
          {[...new Set([0, rows.length - 1])].map((i) => <text key={i} x={L + i * slot + (i ? slot : 0)} y={H + 18} textAnchor={i ? "end" : "start"}>{label(i)}</text>)}
        </svg>
        {on !== null && <div className="tip" style={{ left: `${((L + on * slot + slot / 2) / W) * 100}%` }}><strong>{plural(rows[on]!.tickets, "ticket")}</strong> {label(on)}</div>}
      </div>
      <details><summary>Show as a table</summary><table><thead><tr><th>Day</th><th className="num">Tickets</th></tr></thead><tbody>{rows.filter((r) => r.tickets).map((r) => <tr key={r.day}><td>{dayName(`${r.day}T00:00`)}</td><td className="num">{r.tickets}</td></tr>)}</tbody></table></details>
    </figure>
  );
}
