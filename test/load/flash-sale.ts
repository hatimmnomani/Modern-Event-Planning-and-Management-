/**
 * Flash-sale test. Buyers arrive at a fixed rate whether or not the server keeps up, as they do in a real sale.
 * Needs PostgreSQL: TEST_DATABASE_URL=... npm run loadtest   (that database is wiped)
 */
import { Agent, request } from "node:http";
import { randomUUID } from "node:crypto";
import { onPostgres, startApp } from "../helpers.ts";

if (!onPostgres) { console.error("Set TEST_DATABASE_URL to an empty PostgreSQL database."); process.exit(1); }
const RATE = Number(process.env.RATE ?? 150), SECONDS = Number(process.env.SECONDS ?? 15), PLACES = 500;
const t = await startApp();
const org = await t.organiser();
const event = await t.event(org, [{ capacity: PLACES, priceMinor: 50000 }]);
await t.app.listen({ port: 0, host: "127.0.0.1" });
const port = (t.app.server.address() as any).port, agent = new Agent({ keepAlive: true, maxSockets: 400 });

const send = (method: string, path: string, body?: object) => new Promise<{ status: number; ms: number }>((done) => {
  const started = performance.now(), end = (status: number) => done({ status, ms: performance.now() - started });
  const r = request({ port, method, path, agent, headers: { "content-type": "application/json", "idempotency-key": randomUUID() } }, (res) => { res.resume(); res.on("end", () => end(res.statusCode!)); });
  r.on("error", () => end(0));
  r.end(body && JSON.stringify(body));
});
const buy = () => send("POST", `/api/public/events/${event.slug}/orders`, { buyer: { name: "Load", email: "load@example.com" }, attendees: [{ tierId: event.tiers[0].id, name: "Load", email: "load@example.com" }] });
const view = () => send("GET", `/api/public/events/${event.slug}`);

const buys: ReturnType<typeof buy>[] = [], views: ReturnType<typeof view>[] = [];
const start = performance.now();
await new Promise<void>((done) => {
  const timer = setInterval(() => {
    const due = Math.min(RATE * SECONDS, Math.floor(((performance.now() - start) / 1000) * RATE));
    while (buys.length < due) { buys.push(buy()); views.push(view()); }
    if (buys.length >= RATE * SECONDS) { clearInterval(timer); done(); }
  }, 10);
});
const [b, v] = [await Promise.all(buys), await Promise.all(views)];
const pct = (xs: { ms: number }[], p: number) => Math.round(xs.map((x) => x.ms).sort((x, y) => x - y)[Math.floor(xs.length * p)]!);
const tier = (await org.as("GET", `/api/events/${event.id}`)).body.tiers[0];
const held = b.filter((r) => r.status === 201).length, refused = b.filter((r) => r.status === 409).length;
console.log(JSON.stringify({ buyersPerSecond: RATE, pageViewsPerSecond: RATE, seconds: SECONDS, places: PLACES, held, refused, errors: b.length - held - refused + v.filter((r) => r.status !== 200).length,
  checkoutMs: { p50: pct(b, 0.5), p95: pct(b, 0.95), p99: pct(b, 0.99) }, pageMs: { p50: pct(v, 0.5), p95: pct(v, 0.95) }, reservedInDatabase: tier.reserved_qty }, null, 1));
await t.app.close();
process.exit(tier.reserved_qty === PLACES && held === PLACES ? 0 : 1);
