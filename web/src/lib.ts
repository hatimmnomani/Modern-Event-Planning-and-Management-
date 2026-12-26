import { useCallback, useEffect, useRef, useState } from "react";

export class ApiError extends Error {
  status: number; code: string; fields: Record<string, string>;
  constructor(status: number, body: any) {
    super(body?.message ?? "Something went wrong. Try again.");
    this.status = status; this.code = body?.error ?? "error"; this.fields = body?.fields ?? {};
  }
}
export async function api<T = any>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`/api${path}`, { method, headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  } catch {
    throw new ApiError(0, { error: "offline", message: "No connection. Check your internet and try again." });
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(res.status, data);
  return data;
}

/** Loads data and keeps showing the last good copy while it refreshes. */
export function useLoad<T = any>(path: string | null) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  const latest = useRef(0);
  const reload = useCallback(async () => {
    if (!path) return;
    const turn = ++latest.current;
    try { const d = await api<T>("GET", path); if (turn === latest.current) { setData(d); setError(null); } }
    catch (e) { if (turn === latest.current) setError(e as ApiError); }
  }, [path]);
  useEffect(() => { setData(null); setError(null); void reload(); }, [reload]);
  // Pages that failed while offline fill themselves in once the connection is back.
  useEffect(() => {
    if (error?.status !== 0) return;
    const retry = () => void reload();
    addEventListener("online", retry);
    return () => removeEventListener("online", retry);
  }, [error, reload]);
  return { data, error, reload, setData };
}

export function useLive(path: string | null, types: string[], onMessage: () => void) {
  const handler = useRef(onMessage);
  handler.current = onMessage;
  useEffect(() => {
    if (!path) return;
    const source = new EventSource(`/api${path}`);
    let timer: number | undefined;
    const go = () => { clearTimeout(timer); timer = window.setTimeout(() => handler.current(), 150); };
    for (const t of types) source.addEventListener(t, go);
    return () => { clearTimeout(timer); source.close(); };
  }, [path, types.join()]);
}

export function useTitle(title: string) { useEffect(() => { document.title = title ? `${title} | Lanyard` : "Lanyard"; }, [title]); }
export function useNow(everyMs: number) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), everyMs); return () => clearInterval(t); }, [everyMs]);
  return now;
}

// ── Formatting ──
const digits = (currency: string) => new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits ?? 2;
export const money = (minor: number, currency: string) => {
  const d = digits(currency), whole = minor % 10 ** d === 0;
  return new Intl.NumberFormat(currency === "INR" ? "en-IN" : "en", { style: "currency", currency, minimumFractionDigits: whole ? 0 : d }).format(minor / 10 ** d);
};
export const price = (minor: number, currency: string) => (minor === 0 ? "Free" : money(minor, currency));
export const toMinor = (v: string, currency: string) => Math.round(Number(v) * 10 ** digits(currency));
export const fromMinor = (v: number, currency: string) => String(v / 10 ** digits(currency));

// Wall-clock strings are formatted as if UTC, so the visitor's own zone never shifts them.
const wall = (local: string, o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("en-GB", { ...o, timeZone: "UTC" }).format(new Date(`${local}Z`));
export const dayName = (l: string) => wall(l, { weekday: "short", day: "numeric", month: "short" });
export const longDay = (l: string) => wall(l, { weekday: "long", day: "numeric", month: "long", year: "numeric" });
export const time = (l: string) => l.slice(11, 16);
export const parts = (l: string) => ({ day: wall(l, { day: "numeric" }), month: wall(l, { month: "short" }), weekday: wall(l, { weekday: "short" }) });
export const range = (a: string, b: string) => (a.slice(0, 10) === b.slice(0, 10) ? `${longDay(a)}, ${time(a)} to ${time(b)}` : `${dayName(a)}, ${time(a)} to ${dayName(b)}, ${time(b)}`);
export const zoneLabel = (zone: string, at: string) =>
  `${zone.split("/").pop()!.replaceAll("_", " ")} time, ${new Intl.DateTimeFormat("en-GB", { timeZone: zone, timeZoneName: "shortOffset" }).formatToParts(new Date(at)).find((p) => p.type === "timeZoneName")!.value}`;
export const when = (iso: string) => new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }).format(new Date(iso));
export const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en-IN")} ${n === 1 ? one : many}`;
export const CATEGORIES = ["Conference", "Workshop", "Concert", "Meetup", "Exhibition", "Sports", "Community"];
export const ZONES = Intl.supportedValuesOf("timeZone").map((z) => (z === "Asia/Calcutta" ? "Asia/Kolkata" : z)).concat("UTC").sort();
