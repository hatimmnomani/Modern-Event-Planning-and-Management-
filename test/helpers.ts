import { randomUUID } from "node:crypto";
import pg from "pg";
import { buildApp } from "../server/app.ts";
import { loadConfig, type Config } from "../server/config.ts";

/** Runs on real PostgreSQL when TEST_DATABASE_URL is set (its schema is wiped), otherwise on the embedded engine. */
const url = process.env.TEST_DATABASE_URL ?? null;
export const onPostgres = Boolean(url);

export async function startApp(overrides: Partial<Config> = {}) {
  if (url) {
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    await c.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public");
    await c.end();
  }
  const built = await buildApp(loadConfig({ databaseUrl: url, dataDir: null, rateLimit: false, publicUrl: "http://localhost:3000", smtpUrl: null, ...overrides }));
  await built.app.ready();
  const call = async (method: string, path: string, body?: unknown, opts: { cookie?: string; headers?: Record<string, string> } = {}) => {
    const res = await built.app.inject({
      method: method as any, url: path, payload: body as any,
      headers: { ...(opts.cookie ? { cookie: opts.cookie } : {}), ...opts.headers },
    });
    const isJson = String(res.headers["content-type"]).includes("json");
    return { status: res.statusCode, body: isJson ? res.json() : res.body, headers: res.headers };
  };
  let n = 0;
  const organiser = async (name = `Org ${++n}`) => {
    const res = await call("POST", "/api/auth/signup", { organiser: name, name: "Owner", email: `owner${++n}-${randomUUID().slice(0, 6)}@example.com`, password: "long-enough-pw" });
    const cookie = String(res.headers["set-cookie"]).split(";")[0]!;
    const as = (method: string, path: string, body?: unknown) => call(method, path, body, { cookie });
    return { cookie, as };
  };
  type Org = Awaited<ReturnType<typeof organiser>>;
  const event = async (org: Org, tiers: Record<string, unknown>[], extra: Record<string, unknown> = {}) => {
    const created = await org.as("POST", "/api/events", {
      title: "Test event", timezone: "Asia/Kolkata", startsLocal: "2030-06-10T09:00", endsLocal: "2030-06-10T18:00", venue: "Hall", currency: "INR",
      tiers: tiers.map((t) => ({ name: "GA", priceMinor: 0, capacity: 10, ...t })), ...extra,
    });
    if (created.status !== 201) throw new Error(JSON.stringify(created.body));
    await org.as("POST", `/api/events/${created.body.id}/publish`);
    const full = (await org.as("GET", `/api/events/${created.body.id}`)).body;
    return { id: full.event.id as string, slug: full.event.slug as string, tiers: full.tiers as any[] };
  };
  const buy = (e: { slug: string }, tierIds: string[], o: { email?: string; key?: string; extra?: Record<string, unknown>; answers?: Record<string, unknown> } = {}) => {
    const mail = o.email ?? `${randomUUID()}@example.com`;
    return call("POST", `/api/public/events/${e.slug}/orders`,
      { buyer: { name: "Buyer", email: mail }, attendees: tierIds.map((tierId) => ({ tierId, name: "Buyer", email: mail, answers: o.answers ?? {} })), ...o.extra },
      { headers: { "idempotency-key": o.key ?? randomUUID() } });
  };
  /** Moves every queued deadline into the past, then runs the jobs. */
  const fastForward = async (type: string) => {
    await built.ctx.db.platform((tx) => tx.q("UPDATE outbox_jobs SET run_at = now() - interval '1 second' WHERE type = $1 AND status = 'queued'", [type]));
    await built.worker.drain();
  };
  return { ...built, call, organiser, event, buy, fastForward };
}
export type TestApp = Awaited<ReturnType<typeof startApp>>;
