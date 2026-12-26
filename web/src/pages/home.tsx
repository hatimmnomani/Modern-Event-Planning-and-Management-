import { useState } from "react";
import { Link } from "react-router";
import { CATEGORIES, price, dayName, time, useLoad, useTitle } from "../lib.ts";
import { DateStrap, Empty, Loading, Page, place } from "../ui.tsx";

export function Home() {
  useTitle("");
  const [q, setQ] = useState(""), [search, setSearch] = useState(""), [category, setCategory] = useState("");
  const { data, error, reload } = useLoad<any[]>(`/public/events?q=${encodeURIComponent(search)}&category=${encodeURIComponent(category)}`);
  return (
    <Page>
      <h1 className="hero">Find something worth leaving the house for</h1>
      <form className="search" role="search" onSubmit={(e) => { e.preventDefault(); setSearch(q); }}>
        <label className="sr" htmlFor="q">Search by event, city or organiser</label>
        <input id="q" type="search" placeholder="Event, city or organiser" value={q} onChange={(e) => { setQ(e.target.value); if (!e.target.value) setSearch(""); }} />
        <button className="btn">Search</button>
      </form>
      <div className="pills" role="group" aria-label="Category">
        {["", ...CATEGORIES].map((c) => <button key={c} aria-pressed={category === c} onClick={() => setCategory(c)}>{c || "All"}</button>)}
      </div>
      {!data ? <Loading error={error} retry={reload} /> : data.length === 0 ? (
        <Empty title="No upcoming events match"><p>Try another word or category.</p></Empty>
      ) : (
        <ul className="events">
          {data.map((e) => (
            <li key={e.slug}>
              <DateStrap local={e.starts_local} theme={e.theme} />
              <div>
                <h2><Link to={`/e/${e.slug}`}>{e.title}</Link></h2>
                <p>{e.summary}</p>
                <p className="meta">{dayName(e.starts_local)}, {time(e.starts_local)} · {e.format === "online" ? "Online" : e.city || "In person"} · {e.organiser}</p>
              </div>
              <strong className="from">{e.from_minor === null ? "" : e.from_minor === 0 ? "Free" : `From ${price(e.from_minor, e.currency)}`}</strong>
            </li>
          ))}
        </ul>
      )}
    </Page>
  );
}
