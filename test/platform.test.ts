import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { onPostgres, startApp, type TestApp } from "./helpers.ts";
import { allocate, csvCell, financialYear, readLink, splitTax } from "../server/lib.ts";
import { outsideQuietHours, promotionalWords } from "../server/modules/comms.ts";
import { signWebhook } from "../server/modules/payments.ts";
import { fold } from "../server/modules/ics.ts";

let t: TestApp;
before(async () => { t = await startApp(); });
after(async () => { await t.app.close(); });

const tierRow = async (org: any, eventId: string, i = 0) => (await org.as("GET", `/api/events/${eventId}`)).body.tiers[i];
const pay = (token: string, outcome = "success") => t.call("POST", `/api/orders/${token}/demo-pay`, { outcome });
const tenantOf = (token: string) => readLink(t.ctx.cfg.secret, "order", token);
/** Ends an order's hold early, as if ten minutes had passed. */
const lapse = async (token: string) => {
  const { tenantId, id } = tenantOf(token);
  await t.ctx.db.tenant(tenantId, (tx) => tx.q("UPDATE orders SET hold_expires_at = now() - interval '1 second' WHERE id = $1", [id]));
  await t.fastForward("expire_order");
};

describe(`organiser isolation (${onPostgres ? "PostgreSQL" : "embedded"})`, () => {
  it("hides every record of one organiser from another", async () => {
    const a = await t.organiser(), b = await t.organiser();
    const e = await t.event(a, [{}]);
    const order = await t.buy(e, [e.tiers[0].id]);
    const orderId = tenantOf(order.body.token).id;
    for (const [m, p, body] of [
      ["GET", `/api/events/${e.id}`], ["PATCH", `/api/events/${e.id}`, { title: "Mine now" }], ["GET", `/api/events/${e.id}/overview`],
      ["POST", `/api/events/${e.id}/cancel`, { confirmTitle: "Test event" }], ["POST", `/api/orders-admin/${orderId}/refund`, {}], ["GET", `/api/events/${e.id}/checkin-list`],
      ["DELETE", `/api/tiers/${e.tiers[0].id}`], ["GET", `/api/events/${e.id}/live`],
      ["POST", `/api/events/${e.id}/sessions`, { sessions: [{ title: "x", startsLocal: "2030-06-10T10:00", endsLocal: "2030-06-10T11:00" }] }],
    ] as const) assert.equal((await b.as(m, p, body)).status, 404, `${m} ${p}`);
    assert.deepEqual((await b.as("GET", `/api/events/${e.id}/orders`)).body, []);
    assert.deepEqual((await b.as("GET", "/api/events")).body, []);
  });

  it("returns nothing and accepts nothing when no organiser is set", async () => {
    const a = await t.organiser();
    await t.event(a, [{}]);
    for (const table of ["events", "orders", "tickets", "messages", "audit_log"])
      assert.equal((await t.ctx.db.platform((tx) => tx.one(`SELECT count(*) AS n FROM ${table}`)))!.n, 0, table);
    await assert.rejects(t.ctx.db.platform((tx) => tx.q("INSERT INTO audit_log (actor, action, subject) VALUES ('x','x','x')")));
  });

  it("refuses to write a row into another organiser's space", async () => {
    const other = randomUUID(), me = randomUUID();
    await assert.rejects(t.ctx.db.tenant(me, (tx) => tx.q("INSERT INTO audit_log (tenant_id, actor, action, subject) VALUES ($1,'x','x','x')", [other])), /row-level security/);
  });

  it("does not leak between 200 parallel requests from two organisers", async () => {
    const orgs = [await t.organiser(), await t.organiser()];
    const events = [await t.event(orgs[0]!, [{}], { title: "Alpha" }), await t.event(orgs[1]!, [{}], { title: "Beta" })];
    const seen = await Promise.all(Array.from({ length: 200 }, (_, i) => orgs[i % 2]!.as("GET", "/api/events")));
    seen.forEach((r, i) => assert.deepEqual(r.body.map((e: any) => e.id), [events[i % 2]!.id]));
  });

  it("limits staff to checking people in", async () => {
    const a = await t.organiser();
    const e = await t.event(a, [{}]);
    const mail = `staff-${randomUUID()}@example.com`;
    await a.as("POST", "/api/organisation/team", { name: "Door", email: mail, password: "long-enough-pw", role: "staff" });
    const login = await t.call("POST", "/api/auth/login", { email: mail, password: "long-enough-pw" });
    const cookie = String(login.headers["set-cookie"]).split(";")[0]!;
    assert.equal((await t.call("GET", `/api/events/${e.id}/checkin-list`, undefined, { cookie })).status, 200);
    for (const p of [`/api/events/${e.id}/orders`, `/api/events/${e.id}/overview`, `/api/events/${e.id}/attendees.csv`, "/api/organisation", "/api/messages"])
      assert.equal((await t.call("GET", p, undefined, { cookie })).status, 403, p);
  });
});

describe("registration and stock", () => {
  it("never oversells when many people buy at once", async () => {
    const org = await t.organiser();
    const e = await t.event(org, [{ capacity: 25 }]);
    const results = await Promise.all(Array.from({ length: 200 }, () => t.buy(e, [e.tiers[0].id])));
    assert.equal(results.filter((r) => r.status === 201).length, 25);
    assert.ok(results.filter((r) => r.status !== 201).every((r) => r.status === 409 && r.body.error === "sold_out"));
    const tier = await tierRow(org, e.id);
    assert.deepEqual([tier.sold_qty, tier.reserved_qty], [25, 0]);
  });

  it("buys mixed tickets in opposite orders at once without deadlock", async () => {
    const org = await t.organiser();
    const e = await t.event(org, [{ name: "A", capacity: 100 }, { name: "B", capacity: 100 }]);
    const [a, b] = [e.tiers[0].id, e.tiers[1].id];
    const results = await Promise.all(Array.from({ length: 80 }, (_, i) => t.buy(e, i % 2 ? [a, b] : [b, a])));
    assert.ok(results.every((r) => r.status === 201));
  });

  it("creates one order when the same request is sent several times", async () => {
    const org = await t.organiser();
    const e = await t.event(org, [{}]);
    const key = randomUUID(), email = "same@example.com";
    const results = await Promise.all(Array.from({ length: 6 }, () => t.buy(e, [e.tiers[0].id], { key, email })));
    assert.equal(new Set(results.map((r) => r.body.token)).size, 1);
    assert.equal((await tierRow(org, e.id)).sold_qty, 1);
    assert.equal((await t.buy(e, [e.tiers[0].id], { key, email: "other@example.com" })).body.error, "idempotency_reuse");
  });

  it("holds paid tickets, then frees them and the promo code if nobody pays", async () => {
    const org = await t.organiser();
    const e = await t.event(org, [{ priceMinor: 50000, capacity: 1 }]);
    await org.as("POST", `/api/events/${e.id}/promos`, { code: "once", kind: "percent", amount: 10, maxUses: 1 });
    const first = await t.buy(e, [e.tiers[0].id], { extra: { promoCode: "ONCE" } });
    assert.equal(first.body.status, "pending");
    assert.equal(first.body.total_minor, 45000);
    assert.equal((await t.buy(e, [e.tiers[0].id])).body.error, "sold_out");
    await lapse(first.body.token);
    assert.equal((await pay(first.body.token)).status, 409);
    const second = await t.buy(e, [e.tiers[0].id], { extra: { promoCode: "once" } });
    assert.equal(second.status, 201);
  });

  it("does not give away stock or a code when a later check fails", async () => {
    const org = await t.organiser();
    const e = await t.event(org, [{ capacity: 5 }]);
    assert.equal((await t.buy(e, [e.tiers[0].id], { extra: { promoCode: "NOPE" } })).status, 400);
    assert.equal((await tierRow(org, e.id)).sold_qty, 0);
  });

  it("asks a question only of the ticket type it belongs to", async () => {
    const org = await t.organiser();
    const e = await t.event(org, [{ name: "Student" }, { name: "General" }]);
    const q = (await org.as("POST", `/api/events/${e.id}/questions`, { label: "College", kind: "text", required: true, tierIds: [e.tiers[0].id] })).body;
    const missing = await t.buy(e, [e.tiers[0].id]);
    assert.equal(missing.status, 400);
    assert.ok(missing.body.fields[`attendees.0.answers.${q.id}`]);
    assert.equal((await t.buy(e, [e.tiers[1].id])).status, 201);
    assert.equal((await t.buy(e, [e.tiers[0].id], { answers: { [q.id]: "COEP" } })).status, 201);
  });

  it("offers a returned place to the waitlist in order, and to nobody else", async () => {
    const org = await t.organiser();
    const e = await t.event(org, [{ capacity: 1 }]);
    const tierId = e.tiers[0].id;
    assert.equal((await t.call("POST", `/api/public/events/${e.slug}/waitlist`, { tierId, name: "Early", email: "early@example.com" })).body.error, "available");
    const holder = await t.buy(e, [tierId]);
    for (const n of ["first", "second"]) await t.call("POST", `/api/public/events/${e.slug}/waitlist`, { tierId, name: n, email: `${n}@example.com` });
    const ticket = (await t.call("GET", `/api/orders/${holder.body.token}`)).body.tickets[0];
    await t.call("POST", `/api/orders/${holder.body.token}/tickets/${ticket.id}/cancel`);
    assert.equal((await t.buy(e, [tierId])).body.error, "sold_out", "a passer-by cannot take the returned place");

    const offerFor = async (who: string) => {
      const mail = (await org.as("GET", "/api/messages")).body.messages.find((m: any) => m.recipient === `${who}@example.com`);
      return mail?.body.match(/offer=([\w-]+)/)?.[1] as string | undefined;
    };
    assert.equal(await offerFor("second"), undefined);
    const stale = await offerFor("first");
    await t.ctx.db.tenant(tenantOf(holder.body.token).tenantId, (tx) => tx.q("UPDATE waitlist SET offer_expires_at = now() - interval '1 second' WHERE status = 'offered'"));
    await t.fastForward("expire_offer");
    assert.equal((await t.buy(e, [tierId], { extra: { offer: stale } })).body.error, "offer_over");
    const offer = await offerFor("second");
    assert.equal((await t.buy(e, [tierId], { extra: { offer } })).status, 201);
    assert.equal((await t.buy(e, [tierId], { extra: { offer } })).body.error, "offer_over", "an offer works once");
    const tier = await tierRow(org, e.id);
    assert.deepEqual([tier.sold_qty, tier.reserved_qty], [1, 0]);
  });

  it("gives added capacity to the waitlist first", async () => {
    const org = await t.organiser();
    const e = await t.event(org, [{ capacity: 1 }]);
    await t.buy(e, [e.tiers[0].id]);
    await t.call("POST", `/api/public/events/${e.slug}/waitlist`, { tierId: e.tiers[0].id, name: "W", email: "w@example.com" });
    const low = await org.as("PUT", `/api/tiers/${e.tiers[0].id}`, { name: "GA", priceMinor: 0, capacity: 0 });
    assert.ok(low.body.fields.capacity);
    await org.as("PUT", `/api/tiers/${e.tiers[0].id}`, { name: "GA", priceMinor: 0, capacity: 2 });
    assert.equal((await org.as("GET", `/api/events/${e.id}/waitlist`)).body[0].status, "offered");
  });
});

describe("payments, refunds and invoices", () => {
  const paidOrder = async (tier: Record<string, unknown> = {}, count = 1, extra = {}) => {
    const org = await t.organiser();
    const e = await t.event(org, [{ priceMinor: 118000, ...tier }], { taxPercent: 18 });
    const o = await t.buy(e, Array(count).fill(e.tiers[0].id), extra);
    return { org, e, token: o.body.token as string, id: tenantOf(o.body.token).id, tenantId: tenantOf(o.body.token).tenantId };
  };
  const hook = (body: object, header?: string) => {
    const raw = JSON.stringify(body);
    return t.call("POST", "/api/webhooks/payments", raw, { headers: { "content-type": "application/json", "x-signature": header ?? signWebhook(t.ctx, raw) } });
  };

  it("keeps an order unpaid after a declined payment, then accepts a retry", async () => {
    const { token } = await paidOrder();
    assert.equal((await pay(token, "failure")).status, 402);
    assert.equal((await t.call("GET", `/api/orders/${token}`)).body.order.status, "pending");
    assert.equal((await pay(token)).body.status, "paid");
    const view = (await t.call("GET", `/api/orders/${token}`)).body;
    assert.equal(view.tickets[0].code.length, 32);
    assert.match(view.tickets[0].qr, /^<svg/);
  });

  it("issues tickets only for a webhook that is signed, recent and for the right amount", async () => {
    const { token, id, tenantId } = await paidOrder();
    const event = { id: randomUUID(), type: "payment.captured", tenantId, orderId: id, paymentRef: "p1", amountMinor: 118000, currency: "INR" };
    assert.equal((await hook(event, "t=1,v1=" + "0".repeat(64))).status, 401);
    assert.equal((await hook(event, signWebhook(t.ctx, JSON.stringify(event), Date.now() - 6 * 60_000))).body.error, "stale");
    assert.equal((await hook(event, signWebhook(t.ctx, JSON.stringify({ ...event, amountMinor: 1 })))).status, 401);
    assert.equal((await hook({ ...event, amountMinor: 1 })).body.error, "amount_mismatch");
    assert.equal((await t.call("GET", `/api/orders/${token}`)).body.order.status, "pending");
    assert.equal((await hook(event)).body.status, "paid");
  });

  it("applies a webhook once however many copies arrive", async () => {
    const { org, e, id, tenantId } = await paidOrder();
    const event = { id: randomUUID(), type: "payment.captured", tenantId, orderId: id, paymentRef: "p1", amountMinor: 118000, currency: "INR" };
    const all = await Promise.all(Array.from({ length: 8 }, () => hook(event)));
    assert.ok(all.every((r) => r.status === 200));
    assert.equal(all.filter((r) => r.body.duplicate).length, 7);
    await hook({ ...event, id: randomUUID() }); // a second event about the same payment
    assert.equal((await tierRow(org, e.id)).sold_qty, 1);
  });

  it("honours a late payment if places remain, and flags it for refund if not", async () => {
    const lateHook = async (o: Awaited<ReturnType<typeof paidOrder>>) =>
      hook({ id: randomUUID(), type: "payment.captured", tenantId: o.tenantId, orderId: o.id, paymentRef: "late", amountMinor: 118000, currency: "INR" });
    const free = await paidOrder({ capacity: 1 });
    await lapse(free.token);
    assert.equal((await lateHook(free)).body.status, "paid");
    const full = await paidOrder({ capacity: 1 });
    await lapse(full.token);
    await t.buy(full.e, [full.e.tiers[0].id]);
    assert.equal((await lateHook(full)).body.status, "refund_required");
    const tier = await tierRow(full.org, full.e.id);
    assert.deepEqual([tier.sold_qty, tier.reserved_qty], [0, 1]);
    assert.equal((await t.call("GET", `/api/orders/${full.token}`)).body.tickets[0].status, "void");
  });

  it("refunds one ticket, then the rest, with matching credit notes", async () => {
    const { org, e, token, id } = await paidOrder({}, 3);
    await org.as("POST", `/api/events/${e.id}/promos`, { code: "TEN", kind: "percent", amount: 10, maxUses: 5 });
    await pay(token);
    const tickets = (await t.call("GET", `/api/orders/${token}`)).body.tickets;
    assert.equal((await org.as("POST", `/api/orders-admin/${id}/refund`, { ticketIds: [tickets[0].id] })).status, 200);
    let view = (await t.call("GET", `/api/orders/${token}`)).body;
    assert.deepEqual([view.order.status, view.order.refunded_minor], ["paid", 118000]);
    assert.equal(view.tickets.find((x: any) => x.id === tickets[0].id).code, undefined, "a cancelled ticket shows no code");
    assert.equal((await org.as("POST", `/api/orders-admin/${id}/refund`, { ticketIds: [tickets[0].id] })).status, 409);
    await org.as("POST", `/api/orders-admin/${id}/refund`, {});
    const inv = (await t.call("GET", `/api/orders/${token}/invoice`)).body.documents;
    assert.deepEqual(inv.map((d: any) => [d.kind, d.net_minor, d.tax_minor]), [["invoice", 300000, 54000], ["credit_note", 100000, 18000], ["credit_note", 200000, 36000]]);
    view = (await t.call("GET", `/api/orders/${token}`)).body;
    assert.equal(view.order.status, "refunded");
    assert.equal((await tierRow(org, e.id)).sold_qty, 0);
  });

  it("numbers invoices in sequence under parallel sales", async () => {
    const org = await t.organiser();
    const e = await t.event(org, [{ priceMinor: 100, capacity: 30 }]);
    const orders = await Promise.all(Array.from({ length: 20 }, () => t.buy(e, [e.tiers[0].id])));
    await Promise.all(orders.map((o) => pay(o.body.token)));
    const { tenantId } = tenantOf(orders[0]!.body.token);
    const rows = await t.ctx.db.tenant(tenantId, (tx) => tx.q("SELECT number FROM invoices ORDER BY number"));
    assert.deepEqual(rows.map((r) => Number(r.number.split("/")[2])), Array.from({ length: 20 }, (_, i) => i + 1));
  });

  it("refunds everyone when an event is cancelled", async () => {
    const { org, e, token } = await paidOrder();
    await pay(token);
    assert.equal((await org.as("POST", `/api/events/${e.id}/cancel`, { confirmTitle: "wrong" })).status, 400);
    assert.equal((await org.as("POST", `/api/events/${e.id}/cancel`, { confirmTitle: "Test event" })).body.refunding, 1);
    await t.worker.drain();
    assert.equal((await t.call("GET", `/api/orders/${token}`)).body.order.status, "refunded");
    assert.equal((await t.buy(e, [e.tiers[0].id])).body.error, "closed");
  });
});

describe("tickets and check-in", () => {
  it("admits once, rejects copies, and replays an offline batch safely", async () => {
    const org = await t.organiser();
    const e = await t.event(org, [{}]);
    const o = await t.buy(e, [e.tiers[0].id]);
    const code = (await t.call("GET", `/api/orders/${o.body.token}`)).body.tickets[0].code;
    const scan = (at = Date.now(), c = code) => ({ nonce: randomUUID(), code: c, scannedAt: new Date(at).toISOString() });
    const send = (scans: object[]) => org.as("POST", `/api/events/${e.id}/checkins`, { device: "gate", scans });
    const early = Date.now() - 60_000;
    const batch = [scan(early + 5000), scan(early), scan(early, "nonsense")];
    const first = (await send(batch)).body.results;
    const by = (n: string) => first.find((r: any) => r.nonce === n);
    assert.equal(by(batch[1]!.nonce).result, "ok", "the earliest scan wins even when sent second");
    assert.equal(by(batch[0]!.nonce).result, "duplicate");
    assert.equal(by(batch[2]!.nonce).result, "invalid");
    assert.deepEqual((await send(batch)).body.results.map((r: any) => r.result), first.map((r: any) => r.result));
    assert.equal((await org.as("GET", `/api/events/${e.id}/checkin-stats`)).body.arrived, 1);
    const list = JSON.stringify((await org.as("GET", `/api/events/${e.id}/checkin-list`)).body);
    assert.ok(!list.includes(code), "the offline list never contains a usable code");
  });

  it("admits one person when several gates scan the same code together", async () => {
    const org = await t.organiser();
    const e = await t.event(org, [{}]);
    const o = await t.buy(e, [e.tiers[0].id]);
    const code = (await t.call("GET", `/api/orders/${o.body.token}`)).body.tickets[0].code;
    const all = await Promise.all(Array.from({ length: 10 }, () => org.as("POST", `/api/events/${e.id}/checkins`, { scans: [{ nonce: randomUUID(), code, scannedAt: new Date().toISOString() }] })));
    assert.equal(all.filter((r) => r.body.results[0].result === "ok").length, 1);
  });

  it("kills the old code when a ticket is reassigned", async () => {
    const org = await t.organiser();
    const e = await t.event(org, [{}]);
    const o = await t.buy(e, [e.tiers[0].id]);
    const old = (await t.call("GET", `/api/orders/${o.body.token}`)).body.tickets[0];
    const next = (await t.call("POST", `/api/orders/${o.body.token}/tickets/${old.id}/reassign`, { name: "New Person", email: "new@example.com" })).body.tickets[0];
    assert.notEqual(next.code, old.code);
    const r = await org.as("POST", `/api/events/${e.id}/checkins`, { scans: [old.code, next.code].map((code) => ({ nonce: randomUUID(), code, scannedAt: new Date().toISOString() })) });
    assert.deepEqual(r.body.results.map((x: any) => x.result), ["invalid", "ok"]);
  });

  it("rejects an altered ticket link", async () => {
    const org = await t.organiser();
    const e = await t.event(org, [{}]);
    const { token } = (await t.buy(e, [e.tiers[0].id])).body;
    const i = 30, flipped = token.slice(0, i) + (token[i] === "A" ? "B" : "A") + token.slice(i + 1);
    assert.equal((await t.call("GET", `/api/orders/${flipped}`)).body.error, "bad_link");
  });
});

describe("scheduling", () => {
  const session = (o: Record<string, unknown> = {}) => ({ title: "Talk", room: "Hall A", track: "Main", startsLocal: "2030-06-10T10:00", endsLocal: "2030-06-10T11:00", ...o });
  const setup = async () => {
    const org = await t.organiser();
    const e = await t.event(org, [{}]);
    const add = (...s: object[]) => org.as("POST", `/api/events/${e.id}/sessions`, { sessions: s });
    return { org, e, add };
  };

  it("blocks double-booked rooms and speakers but allows back-to-back sessions", async () => {
    const { add } = await setup();
    await add(session({ speaker: "Ana" }));
    assert.equal((await add(session({ title: "B", room: "hall a", startsLocal: "2030-06-10T10:30", endsLocal: "2030-06-10T11:30" }))).body.error, "clash");
    assert.ok((await add(session({ title: "C", room: "Hall B", speaker: "ana" }))).body.fields.speaker);
    assert.equal((await add(session({ title: "D", startsLocal: "2030-06-10T11:00", endsLocal: "2030-06-10T12:00" }))).status, 201);
    assert.ok((await add(session({ title: "E", startsLocal: "2030-06-10T17:30", endsLocal: "2030-06-10T18:30" }))).body.fields.startsLocal);
  });

  it("imports a programme completely or not at all", async () => {
    const { org, e, add } = await setup();
    const bad = await add(session(), session({ title: "Clash" }));
    assert.match(bad.body.message, /^Row 2, "Clash"/);
    assert.equal((await org.as("GET", `/api/events/${e.id}/sessions`)).body.length, 0);
  });

  it("caps session places, flags overlaps, and tells people about a room change", async () => {
    const { org, e, add } = await setup();
    const [a, b] = (await add(session({ capacity: 1 }), session({ title: "Other", room: "Hall B" }))).body;
    const people = await Promise.all(["p1", "p2"].map(async (p) => {
      const token = (await t.buy(e, [e.tiers[0].id], { email: `${p}@example.com` })).body.token;
      const ticket = (await t.call("GET", `/api/orders/${token}`)).body.tickets[0].id;
      return { token, save: (sid: string, m = "PUT") => t.call(m, `/api/orders/${token}/tickets/${ticket}/sessions/${sid}`), ticket };
    }));
    assert.deepEqual((await people[0]!.save(a.id)).body.conflicts, []);
    assert.equal((await people[0]!.save(a.id)).status, 200, "saving twice is harmless");
    assert.equal((await people[1]!.save(a.id)).body.error, "session_full");
    assert.equal((await people[0]!.save(b.id)).body.conflicts[0].title, "Talk");
    const moved = await org.as("PUT", `/api/sessions/${a.id}`, session({ room: "Hall C", capacity: 1 }));
    assert.equal(moved.body.sequence, 1);
    const mail = (await org.as("GET", "/api/messages")).body.messages.filter((m: any) => m.subject.startsWith("Schedule change"));
    assert.deepEqual(mail.map((m: any) => m.recipient), ["p1@example.com"]);
    assert.match(mail[0].body, /Hall A to Hall C/);
    const ics = (await t.call("GET", `/api/orders/${people[0]!.token}/calendar.ics?ticket=${people[0]!.ticket}`)).body as string;
    assert.match(ics, /SEQUENCE:1\r\n/);
    assert.match(ics, /DTSTART:20300610T043000Z/); // 10:00 in India
    await people[0]!.save(a.id, "DELETE");
    assert.equal((await people[1]!.save(a.id)).status, 200);
  });

  it("refuses a time that a clock change skips, and keeps wall-clock time across zones", async () => {
    const org = await t.organiser();
    const gap = await org.as("POST", "/api/events", { title: "Gap", timezone: "Europe/Berlin", startsLocal: "2030-03-31T02:30", endsLocal: "2030-03-31T09:00" });
    assert.ok(gap.body.fields.startsLocal);
    const e = await t.event(org, [{}], { timezone: "America/New_York" });
    await org.as("POST", `/api/events/${e.id}/sessions`, { sessions: [session()] });
    const moved = await org.as("PATCH", `/api/events/${e.id}`, { timezone: "America/Chicago" });
    assert.equal(moved.body.starts_local, "2030-06-10T09:00");
    assert.equal(moved.body.starts_at, "2030-06-10T14:00:00.000Z");
    const [s] = (await org.as("GET", `/api/events/${e.id}/sessions`)).body;
    assert.deepEqual([s.starts_local, s.starts_at], ["2030-06-10T10:00", "2030-06-10T15:00:00.000Z"]);
    await org.as("PATCH", `/api/events/${e.id}`, { startsLocal: "2030-06-12T09:00", endsLocal: "2030-06-12T18:00" });
    assert.equal((await org.as("GET", `/api/events/${e.id}/sessions`)).body[0].starts_local, "2030-06-12T10:00");
    assert.equal((await org.as("POST", "/api/events", { title: "X", timezone: "+05:30", startsLocal: "2030-06-10T09:00", endsLocal: "2030-06-10T10:00" })).status, 400);
    assert.equal((await org.as("POST", "/api/events", { title: "X", timezone: "UTC", startsLocal: "2030-02-31T09:00", endsLocal: "2030-06-10T10:00" })).status, 400);
  });
});

describe("communication and privacy", () => {
  it("sends marketing only to people who opted in, and stops when they opt out", async () => {
    const org = await t.organiser();
    const e = await t.event(org, [{}]);
    const yes = (await t.buy(e, [e.tiers[0].id], { email: "yes@example.com", extra: { marketingOptIn: true } })).body.token;
    await t.buy(e, [e.tiers[0].id], { email: "no@example.com" });
    const send = async (o: object) => { const r = await org.as("POST", `/api/events/${e.id}/announcements`, { subject: "News", body: "Hello", category: "operational", ...o }); await t.worker.drain(); return r; };
    const sentTo = async (subject: string) => (await org.as("GET", "/api/messages")).body.messages.filter((m: any) => m.subject === subject).map((m: any) => m.recipient).sort();
    assert.equal((await send({ body: "Hurry, 20% off next year" })).body.error, "looks_promotional");
    await send({ subject: "Ops" });
    assert.deepEqual(await sentTo("Ops"), ["no@example.com", "yes@example.com"]);
    await send({ subject: "Promo", category: "marketing" });
    assert.deepEqual(await sentTo("Promo"), ["yes@example.com"]);
    await send({ subject: "Promo again", category: "marketing" });
    assert.deepEqual(await sentTo("Promo again"), [], "at most one marketing email a day");
    await t.call("POST", `/api/orders/${yes}/marketing`, { granted: false });
    const data = (await t.call("GET", `/api/orders/${yes}/data`)).body;
    assert.deepEqual(data.consents.filter((c: any) => c.purpose === "marketing").map((c: any) => c.granted), [true, false]);
  });

  it("erases personal data once tickets are no longer in use", async () => {
    const org = await t.organiser();
    const e = await t.event(org, [{}]);
    const { token } = (await t.buy(e, [e.tiers[0].id], { email: "gone@example.com" })).body;
    assert.equal((await t.call("POST", `/api/orders/${token}/erase`)).body.error, "still_active");
    const ticket = (await t.call("GET", `/api/orders/${token}`)).body.tickets[0].id;
    await t.call("POST", `/api/orders/${token}/tickets/${ticket}/cancel`);
    assert.equal((await t.call("POST", `/api/orders/${token}/erase`)).status, 200);
    const left = JSON.stringify([(await org.as("GET", `/api/events/${e.id}/orders`)).body, (await org.as("GET", "/api/messages")).body]);
    assert.ok(!left.includes("gone@example.com"));
  });
});

describe("web security", () => {
  it("blocks cross-site writes, unknown sign-ins and unsafe headers", async () => {
    const org = await t.organiser();
    const evil = await t.call("POST", "/api/events", { title: "x" }, { cookie: org.cookie, headers: { origin: "https://evil.example", host: "localhost:3000" } });
    assert.equal(evil.body.error, "bad_origin");
    assert.equal((await t.call("GET", "/api/events")).status, 401);
    assert.equal((await t.call("POST", "/api/auth/login", { email: "nobody@example.com", password: "whatever-123" })).status, 401);
    const h = (await t.call("GET", "/api/health")).headers;
    assert.match(String(h["content-security-policy"]), /script-src 'self'(;|$)/);
    assert.equal(h["x-content-type-options"], "nosniff");
  });
  it("treats hostile input as text", async () => {
    const org = await t.organiser();
    const e = await t.event(org, [{}]);
    const res = await org.as("GET", `/api/events/${e.id}/orders?q=${encodeURIComponent("'; DROP TABLE orders; --")}`);
    assert.deepEqual([res.status, res.body], [200, []]);
    assert.equal((await t.call("POST", `/api/public/events/${e.slug}/orders`, "{bad", { headers: { "content-type": "application/json", "idempotency-key": randomUUID() } })).status, 400);
  });
});

describe("calculations", () => {
  it("splits discounts and tax without losing a paisa", () => {
    assert.deepEqual(allocate([100, 100, 100], 100), [67, 66, 67]);
    for (const [p, d] of [[[333, 333, 334], 7], [[1, 0, 999], 500], [[0, 0], 0]] as [number[], number][])
      assert.equal(allocate(p, d).reduce((a, b) => a + b, 0), p.reduce((a, b) => a + b, 0) - d);
    assert.deepEqual(splitTax(118000, 18), { net: 100000, tax: 18000 });
    assert.equal(financialYear(new Date("2027-03-31T00:00:00Z")), "26-27");
    assert.equal(financialYear(new Date("2027-04-01T00:00:00Z")), "27-28");
  });
  it("respects quiet hours in the event's zone", () => {
    assert.equal(outsideQuietHours(new Date("2030-01-01T06:30:00Z"), "Asia/Kolkata"), undefined); // noon
    assert.equal(outsideQuietHours(new Date("2030-01-01T17:30:00Z"), "Asia/Kolkata")!.toISOString(), "2030-01-02T02:30:00.000Z"); // 23:00 → 08:00
    assert.equal(outsideQuietHours(new Date("2030-01-01T20:30:00Z"), "Asia/Kolkata")!.toISOString(), "2030-01-02T02:30:00.000Z"); // 02:00 → 08:00
  });
  it("guards spreadsheets, calendar lines and message categories", () => {
    assert.equal(csvCell("=HYPERLINK(1)"), "'=HYPERLINK(1)");
    assert.equal(csvCell('a,"b"'), '"a,""b"""');
    for (const line of fold("SUMMARY:" + "प्रबंधन ".repeat(30)).split("\r\n")) assert.ok(Buffer.byteLength(line) <= 75);
    assert.deepEqual(promotionalWords("Room moved to Hall B"), []);
  });
});
