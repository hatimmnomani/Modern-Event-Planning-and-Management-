import jsQR from "jsqr";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError, useLive, useLoad, when } from "../lib.ts";
import { Button, Field, Loading, Notice, Tag } from "../ui.tsx";
import { desksNeeded } from "./queueing.ts";

interface Entry { h: string; s: string; n: string; t: string; c: string | null }
interface Saved { event: { title: string; timezone: string }; generatedAt: string; tickets: Entry[] }
interface Scan { nonce: string; code: string; scannedAt: string }
type Result = "ok" | "duplicate" | "invalid" | "cancelled" | "unknown";
interface Verdict { result: Result; name?: string; tier?: string; at?: string | null; nonce: string }

const LOOK: Record<Result, [string, string]> = { ok: ["good", "Welcome"], duplicate: ["warn", "Already checked in"], invalid: ["bad", "Not a valid ticket"], cancelled: ["bad", "Cancelled ticket"], unknown: ["bad", "Not on this device's list"] };
const hash = async (s: string) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)))].map((b) => b.toString(16).padStart(2, "0")).join("");
const read = <T,>(key: string, fallback: T): T => { try { return JSON.parse(localStorage.getItem(key) ?? "") as T; } catch { return fallback; } };

/**
 * Decides from the list saved on this device first, so the door keeps moving with no signal.
 * Every scan is queued, sent when possible, and corrected if the server knows better.
 */
function useScanner(id: string) {
  const listKey = `door:${id}:list`, queueKey = `door:${id}:queue`;
  const [list, setList] = useState<Saved | null>(() => read(listKey, null));
  const [queue, setQueue] = useState<Scan[]>(() => read(queueKey, []));
  const [online, setOnline] = useState(navigator.onLine);
  const [verdict, setVerdict] = useState<Verdict | null>(null);
  const [error, setError] = useState<string>("");
  const state = useRef({ list, queue, sending: false });
  state.current.list = list;
  const saveQueue = (q: Scan[]) => { state.current.queue = q; setQueue(q); localStorage.setItem(queueKey, JSON.stringify(q)); };
  const saveList = useCallback((l: Saved) => { state.current.list = l; setList(l); try { localStorage.setItem(listKey, JSON.stringify(l)); } catch { setError("This device is out of storage, so the list will be lost if the page closes."); } }, [listKey]);

  const refresh = useCallback(async () => {
    try {
      const fresh = await api<Saved>("GET", `/events/${id}/checkin-list`);
      // Scans still waiting here have not reached the server, so keep them marked as used.
      const waiting = new Map(await Promise.all(state.current.queue.map(async (s) => [await hash(s.code), s.scannedAt] as const)));
      for (const t of fresh.tickets) t.c ??= waiting.get(t.h) ?? null;
      saveList(fresh); setOnline(true); setError("");
    } catch (e) { if ((e as ApiError).status === 0) setOnline(false); else setError((e as Error).message); }
  }, [id, saveList]);

  const flush = useCallback(async () => {
    if (state.current.sending || !state.current.queue.length) return;
    state.current.sending = true;
    try {
      while (state.current.queue.length) {
        const batch = state.current.queue.slice(0, 200);
        const { results } = await api("POST", `/events/${id}/checkins`, { device: read("door:name", "Door"), scans: batch });
        const sent = new Set(batch.map((s) => s.nonce));
        saveQueue(state.current.queue.filter((s) => !sent.has(s.nonce)));
        setOnline(true); setError("");
        setVerdict((v) => { const r = v && results.find((x: any) => x.nonce === v.nonce); return r ? { nonce: r.nonce, result: r.result, name: r.name, tier: r.tier, at: r.checkedInAt } : v; });
      }
      await refresh();
    } catch (e) { if ((e as ApiError).status === 0) setOnline(false); else setError(`Saved scans could not be sent: ${(e as Error).message}`); }
    finally { state.current.sending = false; }
  }, [id, refresh]);

  // Store the files this page is built from, so it can be reopened at a venue with no signal.
  useEffect(() => {
    const files = performance.getEntriesByType("resource").map((r) => r.name).filter((n) => n.startsWith(`${location.origin}/assets/`));
    if ("caches" in window) caches.open("lanyard-v1").then((c) => c.addAll(files)).catch(() => {});
  }, []);

  useEffect(() => {
    void refresh().then(flush);
    const t = setInterval(() => void flush().then(() => { if (!state.current.queue.length) void refresh(); }), 20_000);
    const up = () => void refresh().then(flush), down = () => setOnline(false);
    addEventListener("online", up); addEventListener("offline", down);
    return () => { clearInterval(t); removeEventListener("online", up); removeEventListener("offline", down); };
  }, [refresh, flush]);

  const scan = async (raw: string) => {
    const code = raw.replace(/\s/g, "").toLowerCase();
    if (!code) return;
    const h = await hash(code), entry = state.current.list?.tickets.find((t) => t.h === h);
    const s: Scan = { nonce: crypto.randomUUID(), code: code.slice(0, 200), scannedAt: new Date().toISOString() };
    const result: Result = !entry ? "unknown" : entry.s === "cancelled" ? "cancelled" : entry.c ? "duplicate" : "ok";
    setVerdict({ nonce: s.nonce, result, name: entry?.n, tier: entry?.t, at: entry?.c });
    if (result === "ok") saveList({ ...state.current.list!, tickets: state.current.list!.tickets.map((t) => (t === entry ? { ...t, c: s.scannedAt } : t)) });
    saveQueue([...state.current.queue, s]);
    navigator.vibrate?.(result === "ok" ? 60 : [80, 60, 80]);
    void flush();
  };
  const forget = () => { localStorage.removeItem(listKey); setList(null); };
  return { list, queue, online, verdict, error, scan, refresh, forget, clear: () => setVerdict(null) };
}

export function CheckIn({ id }: { id: string }) {
  const door = useScanner(id);
  const stats = useLoad(`/events/${id}/checkin-stats`);
  useLive(door.online ? `/events/${id}/live` : null, ["checkin", "sale"], () => { void stats.reload(); void door.refresh(); });
  const [code, setCode] = useState("");
  const [camera, setCamera] = useState(false);
  const [name, setName] = useState(() => read("door:name", "Door"));
  const input = useRef<HTMLInputElement>(null);
  if (!door.list && door.error) return <Notice tone="bad"><p>{door.error}</p><Button kind="quiet small" onClick={door.refresh}>Try again</Button></Notice>;
  if (!door.list) return door.online ? <Loading error={null} /> : <Notice tone="warn"><p>Connect once to download the attendee list. After that this screen works without a connection.</p></Notice>;
  const valid = door.list.tickets.filter((t) => t.s === "valid"), arrived = valid.filter((t) => t.c).length;
  const v = door.verdict;
  return (
    <div className="columns">
      <div className="stack">
        <div className={`doorstate ${door.online ? "on" : "off"}`} role="status">{door.online ? "Online" : "Offline. Keep scanning; scans are saved here."}{door.queue.length > 0 && <strong> {door.queue.length} waiting to send</strong>}</div>
        {door.error && <Notice tone="warn"><p>{door.error}</p></Notice>}
        <div className={`verdict ${v ? LOOK[v.result][0] : ""}`} role="status" aria-live="assertive">
          {v ? <><strong>{LOOK[v.result][1]}</strong>{v.name && <span>{v.name}, {v.tier}</span>}{v.result === "duplicate" && v.at && <span>First scanned {when(v.at)}</span>}{v.result === "unknown" && <span>{door.online ? "Checking with the server" : "It may have been bought after this list was saved. Send the guest to the help desk."}</span>}</> : <span>Scan a ticket to begin</span>}
        </div>
        {camera && <Camera onCode={(c) => void door.scan(c)} onFail={() => setCamera(false)} />}
        <form className="search" onSubmit={(e) => { e.preventDefault(); void door.scan(code); setCode(""); input.current?.focus(); }}>
          <label className="sr" htmlFor="code">Ticket code</label><input id="code" ref={input} autoComplete="off" autoCapitalize="none" spellCheck={false} placeholder="Type or scan a ticket code" value={code} onChange={(e) => setCode(e.target.value)} />
          <button className="btn">Check in</button><Button kind="quiet" aria-pressed={camera} onClick={() => setCamera(!camera)}>{camera ? "Stop camera" : "Use camera"}</Button></form>
        <p className="hint">USB and Bluetooth scanners work too: they type the code into the box.</p>
        <DeskPlanner expected={valid.length} />
      </div>
      <aside className="panel"><h2>At the door</h2>
        <p className="count"><strong>{arrived}</strong> of {valid.length} arrived</p>
        <Field name="device" label="This device's name" value={name} onChange={(e) => { setName(e.target.value); localStorage.setItem("door:name", JSON.stringify(e.target.value)); }} />
        <h3>Latest scans</h3>
        {stats.data?.recent.length ? <ul className="log">{stats.data.recent.map((r: any, i: number) => <li key={i}><Tag tone={LOOK[r.result as Result][0]}>{r.result === "ok" ? "In" : LOOK[r.result as Result][1]}</Tag> {r.name ?? "Unknown code"} <span className="meta">{when(r.scanned_at)}{r.device && `, ${r.device}`}</span></li>)}</ul> : <p>No scans yet.</p>}
        <p className="hint">List saved {when(door.list.generatedAt)}. It holds names, so remove it from borrowed devices.</p>
        <Button kind="quiet small" disabled={door.queue.length > 0} onClick={() => { door.forget(); history.back(); }}>Remove list from this device</Button></aside>
    </div>
  );
}

function Camera({ onCode, onFail }: { onCode: (code: string) => void; onFail: () => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const [problem, setProblem] = useState("");
  const send = useRef(onCode);
  send.current = onCode;
  useEffect(() => {
    let stream: MediaStream | undefined, timer: number, stopped = false, last = "", lastAt = 0;
    const canvas = document.createElement("canvas"), g = canvas.getContext("2d", { willReadFrequently: true })!;
    const look = () => {
      const v = video.current;
      if (stopped || !v) return;
      if (v.videoWidth) {
        const scale = Math.min(1, 640 / v.videoWidth);
        canvas.width = v.videoWidth * scale; canvas.height = v.videoHeight * scale;
        g.drawImage(v, 0, 0, canvas.width, canvas.height);
        const hit = jsQR(g.getImageData(0, 0, canvas.width, canvas.height).data, canvas.width, canvas.height)?.data;
        // The same code stays in view for a moment, so ignore repeats for four seconds.
        if (hit && (hit !== last || Date.now() - lastAt > 4000)) { last = hit; lastAt = Date.now(); send.current(hit); }
      }
      timer = window.setTimeout(look, 150);
    };
    if (!navigator.mediaDevices) setProblem("The camera needs a secure (https) address. Type the code instead.");
    else navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" } }).then((s) => { if (stopped) return s.getTracks().forEach((t) => t.stop()); stream = s; video.current!.srcObject = s; void video.current!.play(); look(); },
      () => setProblem("The camera could not be opened. Allow camera access in your browser, or type the code."));
    return () => { stopped = true; clearTimeout(timer); stream?.getTracks().forEach((t) => t.stop()); };
  }, []);
  return problem ? <Notice tone="warn"><p>{problem}</p><Button kind="quiet small" onClick={onFail}>Close</Button></Notice> : <video ref={video} className="camera" playsInline muted aria-label="Camera view for scanning tickets" />;
}

function DeskPlanner({ expected }: { expected: number }) {
  const [f, setF] = useState({ arrivals: Math.max(expected, 50), windowMin: 45, serviceSec: 20, maxWaitSec: 60 });
  const ok = Object.values(f).every((n) => n > 0) && f.arrivals <= 200_000;
  const r = ok ? desksNeeded(f) : null;
  const num = (name: keyof typeof f, label: string) => <Field name={name} label={label} type="number" min={1} value={f[name] || ""} onChange={(e) => setF({ ...f, [name]: Number(e.target.value) })} />;
  return (
    <details className="planner"><summary>How many check-in desks do I need?</summary>
      <div className="two">{num("arrivals", "People arriving")}{num("windowMin", "Within how many minutes")}</div><div className="two">{num("serviceSec", "Seconds per person")}{num("maxWaitSec", "Longest average wait, seconds")}</div>
      {r ? <p role="status"><strong>{r.desks} check-in {r.desks === 1 ? "desk" : "desks"}</strong> plus {r.helpDesks} for problems. Average wait about {Math.round(r.waitSec)} seconds, with staff busy {Math.round(r.busy * 100)}% of the time.</p> : <p>Fill in every box.</p>}
      <p className="hint">Assumes a steady flow. If most people arrive in one rush, shorten the time window. Allow 35 to 50 seconds each if you hand out badges.</p></details>
  );
}
