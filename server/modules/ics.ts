import type { Row } from "../db.ts";

const escape = (s: string) => s.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
const stamp = (iso: string) => new Date(iso).toISOString().replace(/[-:]/g, "").replace(/\.\d+/, "");

/** RFC 5545 folds lines at 75 octets; splitting by code point keeps multi-byte characters whole. */
export function fold(line: string) {
  const out: string[] = [];
  let current = "", size = 0;
  for (const ch of line) {
    const n = Buffer.byteLength(ch);
    if (size + n > 75) { out.push(current); current = " "; size = 1; }
    current += ch;
    size += n;
  }
  return [...out, current].join("\r\n");
}

/** Times are written in UTC, which every calendar app converts and which needs no VTIMEZONE block. */
export function calendar(event: Row, sessions: Row[]) {
  const where = [event.venue, event.address, event.city].filter(Boolean).join(", ");
  const entry = (e: { uid: string; title: string; from: string; to: string; place: string; note: string; seq: number; cancelled: boolean; at: string }) => [
    "BEGIN:VEVENT", `UID:${e.uid}@lanyard`, `DTSTAMP:${stamp(e.at)}`, `LAST-MODIFIED:${stamp(e.at)}`, `SEQUENCE:${e.seq}`,
    `DTSTART:${stamp(e.from)}`, `DTEND:${stamp(e.to)}`, `SUMMARY:${escape(e.title)}`, `LOCATION:${escape(e.place)}`,
    `DESCRIPTION:${escape(e.note)}`, `STATUS:${e.cancelled ? "CANCELLED" : "CONFIRMED"}`, "END:VEVENT",
  ];
  const items = sessions.length
    ? sessions.flatMap((s) => entry({
        uid: s.id, title: s.title, from: s.starts_at, to: s.ends_at, place: [s.room, where].filter(Boolean).join(", "),
        note: [s.speaker, s.description].filter(Boolean).join("\n"), seq: s.sequence, cancelled: s.status === "cancelled" || event.status === "cancelled", at: s.updated_at }))
    : entry({ uid: event.id, title: event.title, from: event.starts_at, to: event.ends_at, place: where, note: event.summary, seq: 0, cancelled: event.status === "cancelled", at: event.published_at ?? event.created_at });
  return ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Lanyard//Event Platform//EN", "CALSCALE:GREGORIAN", "METHOD:PUBLISH",
    `X-WR-CALNAME:${escape(event.title)}`, ...items, "END:VCALENDAR"].map(fold).join("\r\n") + "\r\n";
}
