import { createContext, useCallback, useContext, useEffect, useId, useRef, useState, type ButtonHTMLAttributes, type FormEvent, type InputHTMLAttributes, type ReactNode } from "react";
import { Link, NavLink, useNavigate } from "react-router";
import { api, ApiError, parts } from "./lib.ts";

// ── Signed-in organiser ──
export interface Me { id: string; name: string; email: string; role: "owner" | "staff"; organiser: string }
const Auth = createContext<{ me: Me | null | undefined; refresh(): Promise<void> }>({ me: undefined, refresh: async () => {} });
export const useMe = () => useContext(Auth);
export function AuthProvider({ children }: { children: ReactNode }) {
  const [me, setMe] = useState<Me | null | undefined>(undefined);
  const refresh = useCallback(async () => {
    try {
      const { user } = await api("GET", "/auth/me");
      setMe(user);
      // Door staff may reopen the app with no signal, so remember who was signed in.
      user ? localStorage.setItem("me", JSON.stringify(user)) : localStorage.removeItem("me");
    } catch { setMe(JSON.parse(localStorage.getItem("me") ?? "null")); }
  }, []);
  useEffect(() => { void refresh(); }, [refresh]);
  return <Auth.Provider value={{ me, refresh }}>{children}</Auth.Provider>;
}

// ── Toasts ──
const ToastCtx = createContext<(message: string, tone?: "good" | "bad") => void>(() => {});
export const useToast = () => useContext(ToastCtx);
export function ToastProvider({ children }: { children: ReactNode }) {
  const [toast, setToast] = useState<{ message: string; tone: string; key: number } | null>(null);
  const show = useCallback((message: string, tone = "good") => setToast({ message, tone, key: Date.now() }), []);
  useEffect(() => { if (!toast) return; const t = setTimeout(() => setToast(null), 6000); return () => clearTimeout(t); }, [toast]);
  return <ToastCtx.Provider value={show}>{children}<div className="toasts" role="status">{toast && <div key={toast.key} className={`toast ${toast.tone}`}>{toast.message}</div>}</div></ToastCtx.Provider>;
}

// ── Page frame ──
export function Header() {
  const { me, refresh } = useMe();
  const go = useNavigate();
  return (
    <header className="top">
      <a className="skip" href="#main">Skip to content</a>
      <Link to="/" className="brand"><img src="/icon.svg" alt="" width="28" height="28" />Lanyard</Link>
      <nav aria-label="Main">
        {me ? <>
          <NavLink to="/studio" end>My events</NavLink>
          {me.role === "owner" && <><NavLink to="/studio/mailbox">Mailbox</NavLink><NavLink to="/studio/organisation">Organisation</NavLink></>}
          <button className="link" onClick={async () => { await api("POST", "/auth/logout"); localStorage.clear(); await refresh(); go("/"); }}>Sign out</button>
        </> : me === null && <><NavLink to="/login">Sign in</NavLink><Link to="/signup" className="btn small">Host an event</Link></>}
      </nav>
    </header>
  );
}
export const Page = ({ children, className = "" }: { children: ReactNode; className?: string }) => <main id="main" tabIndex={-1} className={`page ${className}`}>{children}</main>;

// ── Buttons, states ──
export function Button({ busy, kind = "", children, className = "", ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { busy?: boolean; kind?: "" | "quiet" | "danger" | "small" | "quiet small" }) {
  return <button type="button" {...rest} className={`btn ${kind} ${className}`} disabled={rest.disabled || busy} aria-busy={busy || undefined}>{children}</button>;
}
export const Notice = ({ tone = "info", children }: { tone?: "info" | "warn" | "bad" | "good"; children: ReactNode }) => <div className={`notice ${tone}`} role={tone === "bad" ? "alert" : undefined}>{children}</div>;
export const Tag = ({ tone = "", children }: { tone?: string; children: ReactNode }) => <span className={`tag ${tone}`}>{children}</span>;
export function Loading({ error, retry }: { error: ApiError | null; retry?: () => void }) {
  if (error) return <Notice tone="bad"><p>{error.message}</p>{retry && error.status !== 404 && <Button kind="quiet small" onClick={retry}>Try again</Button>}</Notice>;
  return <p className="loading" role="status">Loading</p>;
}
export const Empty = ({ title, children }: { title: string; children?: ReactNode }) => <div className="empty"><h3>{title}</h3>{children}</div>;

// ── Forms ──
const Errors = createContext<Record<string, string>>({});
export function Form({ onSubmit, children, submit, busyLabel, footer, className = "" }: { onSubmit: (data: FormData) => Promise<unknown>; children: ReactNode; submit?: ReactNode; busyLabel?: string; footer?: ReactNode; className?: string }) {
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const form = useRef<HTMLFormElement>(null);
  const go = async (e: FormEvent) => {
    e.preventDefault(); e.stopPropagation();
    if (busy) return;
    setBusy(true); setMessage(""); setErrors({});
    try { await onSubmit(new FormData(form.current!)); }
    catch (err) {
      if (!(err instanceof ApiError)) throw err;
      setErrors(err.fields); setMessage(err.message);
      // Move to the first field that needs attention. Nothing the person typed is cleared.
      setTimeout(() => {
        const bad = form.current?.querySelector<HTMLElement>("[aria-invalid=true]");
        const hidden = bad?.closest("details");
        if (hidden) hidden.open = true;
        bad?.focus();
      });
    } finally { setBusy(false); }
  };
  return (
    <Errors.Provider value={errors}>
      <form ref={form} onSubmit={go} noValidate className={className}>
        {children}
        {message && <Notice tone="bad">{message}</Notice>}
        {submit && <div className="actions"><button className="btn" disabled={busy} aria-busy={busy || undefined}>{busy ? busyLabel ?? submit : submit}</button>{footer}</div>}
      </form>
    </Errors.Provider>
  );
}
type FieldProps = Omit<InputHTMLAttributes<HTMLInputElement>, "name"> & { name: string; label: ReactNode; hint?: ReactNode; optional?: boolean; options?: (string | [string, string])[]; rows?: number };
export function Field({ name, label, hint, optional, options, rows, className = "", ...rest }: FieldProps) {
  const uid = useId();
  const error = useContext(Errors)[name];
  const common = { id: uid, name, "aria-invalid": error ? true : undefined, "aria-describedby": [hint && `${uid}h`, error && `${uid}e`].filter(Boolean).join(" ") || undefined } as const;
  return (
    <div className={`field ${className}`}>
      <label htmlFor={uid}>{label}{optional && <span className="opt"> (optional)</span>}</label>
      {hint && <p className="hint" id={`${uid}h`}>{hint}</p>}
      {options ? <select {...common} {...(rest as any)}>{options.map((o) => (Array.isArray(o) ? <option key={o[0]} value={o[0]}>{o[1]}</option> : <option key={o}>{o}</option>))}</select>
        : rows ? <textarea {...common} rows={rows} {...(rest as any)} /> : <input {...common} type="text" {...rest} />}
      {error && <p className="error" id={`${uid}e`}>{error}</p>}
    </div>
  );
}
export function Check({ name, children, ...rest }: Omit<InputHTMLAttributes<HTMLInputElement>, "name"> & { name: string }) {
  const error = useContext(Errors)[name];
  return <div className="field"><label className="check"><input type="checkbox" name={name} aria-invalid={error ? true : undefined} {...rest} /><span>{children}</span></label>{error && <p className="error">{error}</p>}</div>;
}
/** Buttons and typing both work, so nobody has to hit a tiny native spinner. */
export function Stepper({ label, value, max, onChange }: { label: string; value: number; max: number; onChange: (n: number) => void }) {
  const set = (n: number) => onChange(Math.max(0, Math.min(max, Number.isFinite(n) ? Math.trunc(n) : 0)));
  return (
    <div className="stepper" role="group" aria-label={label}>
      <button type="button" aria-label={`Fewer: ${label}`} disabled={value <= 0} onClick={() => set(value - 1)}>−</button>
      <input inputMode="numeric" aria-label={`Number of ${label} tickets`} value={value} onChange={(e) => set(Number(e.target.value))} />
      <button type="button" aria-label={`More: ${label}`} disabled={value >= max} onClick={() => set(value + 1)}>+</button>
    </div>
  );
}

export function Dialog({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  const uid = useId();
  useEffect(() => { const d = ref.current!; const from = document.activeElement as HTMLElement | null; d.showModal(); return () => { d.close(); from?.focus?.(); }; }, []);
  return (
    <dialog ref={ref} aria-labelledby={uid} onCancel={(e) => { e.preventDefault(); onClose(); }}>
      <div className="dialog-head"><h2 id={uid}>{title}</h2><button type="button" className="close" aria-label="Close" onClick={onClose}>×</button></div>
      {children}
    </dialog>
  );
}

/** Runs an action behind a button, showing progress and reporting failure. */
export function useAction() {
  const toast = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  const run = async (key: string, fn: () => Promise<unknown>, done?: string) => {
    setBusy(key);
    try { await fn(); if (done) toast(done); } catch (e) { toast((e as Error).message, "bad"); } finally { setBusy(null); }
  };
  return { busy, run };
}

/** The date on a lanyard strap: this product's stand-in for cover photos. */
export function DateStrap({ local, theme, big }: { local: string; theme: string; big?: boolean }) {
  const p = parts(local);
  return <div className={`strap ${theme} ${big ? "big" : ""}`} aria-hidden="true"><i /><b>{p.day}</b><span>{p.month}</span></div>;
}
export const place = (e: { format: string; venue?: string; city?: string }) => (e.format === "online" ? "Online" : [e.venue, e.city].filter(Boolean).join(", ") + (e.format === "hybrid" ? " and online" : ""));
