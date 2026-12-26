import type { FastifyInstance } from "fastify";
import QRCode from "qrcode";
import { z } from "zod";
import type { Row, Tx } from "../db.ts";
import { audit, email, id, idParams, parse, required, text, type Ctx } from "../context.ts";
import { AppError, allocate, csvCell, financialYear, formatLocal, money, notFound, publish, randomCode, readLink, sha256, splitTax } from "../lib.ts";
import { isUniqueViolation } from "../db.ts";
import { enqueue } from "../outbox.ts";
import { orderLink, queueEmail } from "./comms.ts";
import { claimStock, releaseStock, sellHeldStock, type Lines } from "./inventory.ts";
import { directoryEntry } from "./events.ts";
import { calendar } from "./ics.ts";

export const NOTICE_VERSION = "2026-12";

const Checkout = z.object({
  buyer: z.object({ name: required(120, "Enter your name"), email }),
  attendees: z.array(z.object({
    tierId: id, name: required(120, "Enter the attendee's name"), email,
    answers: z.record(z.string(), z.union([text(500), z.boolean()])).default({}),
  })).min(1, "Choose at least one ticket").max(50),
  company: text(200).default(""), taxId: text(30).default(""),
  promoCode: text(40).default(""), offer: text(200).nullish(), marketingOptIn: z.boolean().default(false),
});

async function answerProblems(tx: Tx, eventId: string, attendees: z.output<typeof Checkout>["attendees"]) {
  const questions = await tx.q("SELECT * FROM questions WHERE event_id = $1 ORDER BY position", [eventId]);
  const fields: Record<string, string> = {};
  const clean = attendees.map((a, i) => {
    const answers: Record<string, string | boolean> = {};
    for (const q of questions) {
      if (q.tier_ids.length && !q.tier_ids.includes(a.tierId)) continue; // not asked for this ticket type
      const v = a.answers[q.id];
      const empty = v === undefined || v === "" || v === false;
      if (q.required && empty) fields[`attendees.${i}.answers.${q.id}`] = "This is required";
      else if (!empty && q.kind === "select" && !q.options.includes(v)) fields[`attendees.${i}.answers.${q.id}`] = "Choose one of the options";
      else if (!empty) answers[q.id] = v;
    }
    return { ...a, answers };
  });
  if (Object.keys(fields).length) throw new AppError(400, "invalid", "Check the highlighted fields.", { fields });
  return clean;
}

async function createOrder(ctx: Ctx, tx: Tx, eventId: string, body: z.output<typeof Checkout>, key: string, requestHash: string) {
  const event = await tx.one("SELECT * FROM events WHERE id = $1", [eventId]);
  if (event!.status !== "published") throw new AppError(409, "closed", "This event is not taking registrations.");
  if (new Date(event!.ends_at) <= new Date()) throw new AppError(409, "closed", "This event has ended.");

  const lines: Lines = new Map();
  for (const a of body.attendees) lines.set(a.tierId, (lines.get(a.tierId) ?? 0) + 1);
  const offer = body.offer ? readLink(ctx.cfg.secret, "offer", body.offer) : null;
  if (offer && offer.tenantId !== tx.tenantId) throw notFound("Offer");
  const tiers = new Map((await tx.q("SELECT * FROM ticket_tiers WHERE event_id = $1 AND id = ANY($2::uuid[])", [eventId, [...lines.keys()]])).map((t) => [t.id, t]));
  for (const [tierId, qty] of lines) {
    const tier = tiers.get(tierId);
    if (!tier) throw notFound("Ticket type");
    if (!offer && (tier.hidden || (tier.sales_end_at && new Date(tier.sales_end_at) <= new Date())))
      throw new AppError(409, "closed", `${tier.name} is no longer on sale.`);
    if (qty > tier.max_per_order) throw new AppError(400, "too_many", `You can order up to ${tier.max_per_order} ${tier.name} tickets at a time.`);
  }
  const attendees = await answerProblems(tx, eventId, body.attendees);

  if (offer) {
    // The place was reserved when the offer was made, so claiming moves no stock.
    const [tierId] = lines.keys();
    if (body.attendees.length !== 1) throw new AppError(400, "invalid", "A waitlist offer covers one ticket.");
    await tx.q("SELECT id FROM ticket_tiers WHERE id = $1 FOR UPDATE", [tierId]);
    const claimed = await tx.one(
      `UPDATE waitlist SET status = 'claimed' WHERE id = $1 AND tier_id = $2 AND status = 'offered' AND offer_expires_at > now() RETURNING id`,
      [offer.id, tierId]);
    if (!claimed) throw new AppError(410, "offer_over", "This offer has expired or was already used.");
  } else await claimStock(tx, lines, "reserved");

  const prices = attendees.map((a) => tiers.get(a.tierId)!.price_minor as number);
  const subtotal = prices.reduce((a, b) => a + b, 0);
  let discount = 0, promoId: string | null = null;
  if (body.promoCode) {
    const promo = await tx.one(
      `UPDATE promo_codes SET used = used + 1 WHERE event_id = $1 AND code = upper($2) AND active AND used < max_uses RETURNING id, kind, amount`,
      [eventId, body.promoCode]);
    if (!promo) throw new AppError(400, "invalid", "Check the promo code.", { fields: { promoCode: "This code is not valid or has been used up" } });
    promoId = promo.id;
    discount = Math.min(subtotal, promo.kind === "percent" ? Math.round((subtotal * promo.amount) / 100) : promo.amount);
  }
  const total = subtotal - discount;
  const order = (await tx.one(
    `INSERT INTO orders (event_id, reference, idempotency_key, request_hash, status, buyer_name, buyer_email, company, buyer_tax_id,
       currency, subtotal_minor, discount_minor, total_minor, tax_percent, promo_id, marketing_opt_in, hold_expires_at)
     VALUES ($1,$2,$3,$4,'pending',$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15, now() + make_interval(mins => $16)) RETURNING *`,
    [eventId, randomCode(8).toUpperCase(), key, requestHash, body.buyer.name, body.buyer.email, body.company, body.taxId, event!.currency,
      subtotal, discount, total, event!.tax_percent, promoId, body.marketingOptIn, ctx.cfg.holdMinutes]))!;
  const paid = allocate(prices, discount);
  for (const [i, a] of attendees.entries())
    await tx.q(
      `INSERT INTO tickets (event_id, order_id, tier_id, code, status, attendee_name, attendee_email, answers, paid_minor)
       VALUES ($1,$2,$3,$4,'pending',$5,$6,$7::jsonb,$8)`,
      [eventId, order.id, a.tierId, randomCode(32), a.name, a.email, JSON.stringify(a.answers), paid[i]]);
  for (const [purpose, granted] of [["event_administration", true], ["marketing", body.marketingOptIn]] as const)
    await tx.q("INSERT INTO consents (order_id, purpose, granted, notice_version) VALUES ($1,$2,$3,$4)", [order.id, purpose, granted, NOTICE_VERSION]);

  if (total === 0) await confirmOrder(ctx, tx, order.id, "free");
  else await enqueue(tx, "expire_order", { orderId: order.id }, { runAt: order.hold_expires_at });
  return order.id as string;
}

async function linesOf(tx: Tx, orderId: string, statuses: string[]): Promise<Lines> {
  const rows = await tx.q("SELECT tier_id, count(*) AS n FROM tickets WHERE order_id = $1 AND status = ANY($2::text[]) GROUP BY tier_id", [orderId, statuses]);
  return new Map(rows.map((r) => [r.tier_id, r.n]));
}

async function issueInvoice(tx: Tx, orderId: string, kind: "invoice" | "credit_note", total: number, taxPercent: number) {
  if (total === 0) return;
  const profile = await tx.one("SELECT invoice_prefix FROM tenant_profiles");
  const series = `${profile!.invoice_prefix}${kind === "credit_note" ? "-CN" : ""}/${financialYear(new Date())}`;
  // The counter row is locked until commit, so numbers run in sequence without gaps.
  const { last_no } = (await tx.one(
    `INSERT INTO invoice_counters (series, last_no) VALUES ($1, 1)
     ON CONFLICT (tenant_id, series) DO UPDATE SET last_no = invoice_counters.last_no + 1 RETURNING last_no`, [series]))!;
  const { net, tax } = splitTax(total, taxPercent);
  await tx.q("INSERT INTO invoices (number, order_id, kind, net_minor, tax_minor, total_minor) VALUES ($1,$2,$3,$4,$5,$6)",
    [`${series}/${String(last_no).padStart(4, "0")}`, orderId, kind, net, tax, total]);
}

/** Turns a held order into issued tickets. Safe to call twice: the second call finds the order already paid. */
export async function confirmOrder(ctx: Ctx, tx: Tx, orderId: string, paymentRef: string): Promise<Row> {
  const o = await tx.one("SELECT * FROM orders WHERE id = $1 FOR UPDATE", [orderId]);
  if (!o) throw notFound("Order");
  if (o.status !== "pending" && o.status !== "expired") return o;
  const event = (await tx.one("SELECT * FROM events WHERE id = $1", [o.event_id]))!;
  const late = o.status === "expired";
  const lines = await linesOf(tx, orderId, [late ? "void" : "pending"]);
  const flagForRefund = async () => {
    if (!late) await releaseStock(ctx, tx, lines, "reserved");
    await tx.q("UPDATE tickets SET status = 'void' WHERE order_id = $1", [orderId]);
    await queueEmail(tx, {
      eventId: event.id, orderId, to: o.buyer_email, category: "operational", subject: `We could not complete your order: ${event.title}`,
      body: `Hi ${o.buyer_name},\n\nYour payment arrived after the tickets could be held, so no tickets were issued. The organiser has been told to return ${money(o.total_minor, o.currency)}.\n\nOrder ${o.reference}`,
    });
    return (await tx.one("UPDATE orders SET status = 'refund_required', payment_ref = $2 WHERE id = $1 RETURNING *", [orderId, paymentRef]))!;
  };
  if (event.status !== "published") return flagForRefund();
  if (late) {
    // Money arrived after the hold lapsed. Honour it only if places are still free.
    await tx.q("SAVEPOINT late_payment");
    try {
      await claimStock(tx, lines, "sold");
    } catch (err) {
      if (!(err instanceof AppError)) throw err;
      await tx.q("ROLLBACK TO SAVEPOINT late_payment");
      return flagForRefund();
    }
  } else await sellHeldStock(tx, lines);

  await tx.q("UPDATE tickets SET status = 'valid' WHERE order_id = $1", [orderId]);
  const paid = (await tx.one("UPDATE orders SET status = 'paid', paid_at = now(), payment_ref = $2, hold_expires_at = NULL WHERE id = $1 RETURNING *", [orderId, paymentRef]))!;
  await issueInvoice(tx, orderId, "invoice", paid.total_minor, paid.tax_percent);
  await queueEmail(tx, {
    eventId: event.id, orderId, to: paid.buyer_email, category: "operational", dedupe: `confirm:${orderId}`, subject: `Your tickets: ${event.title}`,
    body: `Hi ${paid.buyer_name},\n\nYou're going to ${event.title}.\n${formatLocal(event.starts_local, event.timezone)}\n${event.venue ? `${event.venue}, ${event.address}\n` : ""}\nOpen your tickets, schedule and receipt:\n${orderLink(ctx, tx.tenantId, orderId)}\n\nKeep this link private. Anyone who has it can use your tickets.\n\nOrder ${paid.reference}, ${money(paid.total_minor, paid.currency)}\nQuestions? ${event.contact_email}`,
  });
  tx.afterCommit(() => publish(`staff:${event.id}`, "sale"));
  return paid;
}

export async function expireOrder(ctx: Ctx, tx: Tx, orderId: string) {
  const o = await tx.one("SELECT * FROM orders WHERE id = $1 AND status = 'pending' AND hold_expires_at <= now() FOR UPDATE", [orderId]);
  if (!o) return;
  const lines = await linesOf(tx, orderId, ["pending"]);
  await tx.q("UPDATE tickets SET status = 'void' WHERE order_id = $1", [orderId]);
  await tx.q("UPDATE orders SET status = 'expired' WHERE id = $1", [orderId]);
  await releaseStock(ctx, tx, lines, "reserved");
  if (o.promo_id) await tx.q("UPDATE promo_codes SET used = used - 1 WHERE id = $1", [o.promo_id]);
}

/** Cancels tickets, returns what was paid for them, and frees the places. */
export async function refundTickets(ctx: Ctx, tx: Tx, orderId: string, ticketIds: string[] | null, actor: string, reason: string) {
  const o = await tx.one("SELECT * FROM orders WHERE id = $1 FOR UPDATE", [orderId]);
  if (!o) throw notFound("Order");
  const event = (await tx.one("SELECT * FROM events WHERE id = $1", [o.event_id]))!;
  if (o.status === "refund_required") {
    await tx.q("UPDATE orders SET status = 'refunded', refunded_minor = total_minor WHERE id = $1", [orderId]);
    return void (await audit(tx, actor, "order.refunded", o.reference));
  }
  if (o.status !== "paid") throw new AppError(409, "not_paid", "Only a paid order can be refunded.");
  const tickets = await tx.q("SELECT * FROM tickets WHERE order_id = $1 AND status = 'valid' AND ($2::uuid[] IS NULL OR id = ANY($2)) FOR UPDATE", [orderId, ticketIds]);
  if (!tickets.length || (ticketIds && tickets.length !== new Set(ticketIds).size)) throw new AppError(409, "nothing_to_refund", "Those tickets are already cancelled.");
  if (event.status !== "cancelled" && tickets.some((t) => t.checked_in_at)) throw new AppError(409, "checked_in", "A ticket that has been checked in cannot be refunded.");

  const amount = tickets.reduce((s, t) => s + t.paid_minor, 0);
  const ids = tickets.map((t) => t.id);
  await tx.q("UPDATE tickets SET status = 'cancelled' WHERE id = ANY($1::uuid[])", [ids]);
  await tx.q(`UPDATE sessions s SET booked = booked - b.n FROM (SELECT session_id, count(*) AS n FROM bookmarks WHERE ticket_id = ANY($1::uuid[]) GROUP BY session_id) b WHERE s.id = b.session_id`, [ids]);
  await tx.q("DELETE FROM bookmarks WHERE ticket_id = ANY($1::uuid[])", [ids]);
  const left = await tx.one("SELECT count(*) AS n FROM tickets WHERE order_id = $1 AND status = 'valid'", [orderId]);
  await tx.q("UPDATE orders SET refunded_minor = refunded_minor + $2, status = $3 WHERE id = $1", [orderId, amount, left!.n ? "paid" : "refunded"]);
  await issueInvoice(tx, orderId, "credit_note", amount, o.tax_percent);
  const lines: Lines = new Map();
  for (const t of tickets) lines.set(t.tier_id, (lines.get(t.tier_id) ?? 0) + 1);
  await releaseStock(ctx, tx, lines, "sold");
  await queueEmail(tx, {
    eventId: event.id, orderId, to: o.buyer_email, category: "operational", subject: `${event.status === "cancelled" ? "Event cancelled" : "Tickets cancelled"}: ${event.title}`,
    body: `Hi ${o.buyer_name},\n\n${reason}\n\nCancelled: ${tickets.map((t) => t.attendee_name).join(", ")}\n${amount ? `Refund: ${money(amount, o.currency)}\n` : ""}\nOrder ${o.reference}\nQuestions? ${event.contact_email}`,
  });
  await audit(tx, actor, "order.refunded", `${o.reference} ${money(amount, o.currency)}`);
  tx.afterCommit(() => publish(`staff:${event.id}`, "sale"));
}

/** Resolves a guest's private link to their order inside the right organiser's scope. */
export function withOrder<T>(ctx: Ctx, token: string, fn: (tx: Tx, orderId: string) => Promise<T>) {
  const link = readLink(ctx.cfg.secret, "order", token);
  return ctx.db.tenant(link.tenantId, (tx) => fn(tx, link.id));
}

async function orderView(ctx: Ctx, tx: Tx, orderId: string) {
  const order = await tx.one(
    `SELECT id, event_id, reference, status, buyer_name, buyer_email, company, currency, subtotal_minor, discount_minor, total_minor,
            refunded_minor, hold_expires_at, marketing_opt_in, erased_at FROM orders WHERE id = $1`, [orderId]);
  if (!order) throw notFound("Order");
  const event = (await tx.one(
    `SELECT id, slug, title, status, format, venue, address, city, online_url, theme, timezone, starts_local, ends_local, starts_at, ends_at, contact_email
     FROM events WHERE id = $1`, [order.event_id]))!;
  if (order.status !== "paid") event.online_url = "";
  const tickets = await tx.q(
    `SELECT t.id, t.code, t.status, t.attendee_name, t.attendee_email, t.paid_minor, t.checked_in_at, r.name AS tier_name
     FROM tickets t JOIN ticket_tiers r ON r.id = t.tier_id WHERE t.order_id = $1 ORDER BY t.created_at, t.id`, [orderId]);
  for (const t of tickets) {
    if (t.status === "valid") t.qr = await QRCode.toString(t.code, { type: "svg", margin: 1, errorCorrectionLevel: "M" });
    else delete t.code;
  }
  return {
    order, event, tickets, demoPayments: ctx.cfg.demoPayments,
    bookmarks: await tx.q("SELECT b.ticket_id, b.session_id FROM bookmarks b JOIN tickets t ON t.id = b.ticket_id WHERE t.order_id = $1", [orderId]),
    invoices: await tx.q("SELECT number, kind, total_minor, issued_at FROM invoices WHERE order_id = $1 ORDER BY issued_at", [orderId]),
  };
}

export function orderRoutes(app: FastifyInstance, ctx: Ctx) {
  const tokenOf = (req: { params: unknown }) => parse(z.object({ token: text(200) }), req.params).token;

  // ── Guests ──
  app.post("/api/public/events/:slug/orders", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (req, reply) => {
    const entry = await directoryEntry(ctx, req.params);
    const key = req.headers["idempotency-key"];
    if (typeof key !== "string" || key.length < 8 || key.length > 100) throw new AppError(400, "idempotency_key", "An Idempotency-Key header of 8 to 100 characters is required.");
    const body = parse(Checkout, req.body);
    const hash = sha256(entry.event_id + JSON.stringify(body));
    const existing = () => ctx.db.tenant(entry.tenant_id, (tx) => tx.one("SELECT id, request_hash FROM orders WHERE idempotency_key = $1", [key]));
    const replay = (o: Row) => {
      if (o.request_hash !== hash) throw new AppError(409, "idempotency_reuse", "That Idempotency-Key was used for a different order.");
      return o.id as string;
    };
    let orderId: string;
    const before = await existing();
    if (before) orderId = replay(before);
    else
      try {
        orderId = await ctx.db.tenant(entry.tenant_id, (tx) => createOrder(ctx, tx, entry.event_id, body, key, hash));
      } catch (err) {
        // Two copies of one request raced: the loser rolled back, so return the winner's order.
        const winner = isUniqueViolation(err) ? await existing() : undefined;
        if (!winner) throw err;
        orderId = replay(winner);
      }
    const token = orderLink(ctx, entry.tenant_id, orderId).split("/t/")[1]!;
    const o = await ctx.db.tenant(entry.tenant_id, (tx) => tx.one("SELECT status, total_minor, reference FROM orders WHERE id = $1", [orderId]));
    return reply.code(before ? 200 : 201).send({ token, ...o });
  });

  app.post("/api/public/events/:slug/waitlist", { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } }, async (req, reply) => {
    const entry = await directoryEntry(ctx, req.params);
    const b = parse(z.object({ tierId: id, name: required(120, "Enter your name"), email }), req.body);
    await ctx.db.tenant(entry.tenant_id, async (tx) => {
      const tier = await tx.one("SELECT capacity - sold_qty - reserved_qty AS free FROM ticket_tiers WHERE id = $1 AND event_id = $2 AND NOT hidden FOR UPDATE", [b.tierId, entry.event_id]);
      if (!tier) throw notFound("Ticket type");
      if (tier.free > 0) throw new AppError(409, "available", "Tickets are available, so you can register now.");
      await tx.q(
        `INSERT INTO waitlist (event_id, tier_id, name, email) VALUES ($1,$2,$3,$4)
         ON CONFLICT (tenant_id, tier_id, lower(email)) WHERE status IN ('waiting','offered') DO NOTHING`, [entry.event_id, b.tierId, b.name, b.email]);
    });
    return reply.code(201).send({ ok: true });
  });

  app.get("/api/orders/:token", (req) => withOrder(ctx, tokenOf(req), (tx, oid) => orderView(ctx, tx, oid)));

  app.post("/api/orders/:token/tickets/:ticketId/reassign", async (req) => {
    const { ticketId } = parse(z.object({ ticketId: id }), req.params);
    const b = parse(z.object({ name: required(120, "Enter the attendee's name"), email }), req.body);
    return withOrder(ctx, tokenOf(req), async (tx, oid) => {
      // A new code is issued, so a copy of the old QR code stops working at once.
      const t = await tx.one(
        `UPDATE tickets SET attendee_name = $3, attendee_email = $4, code = $5, answers = '{}'
         WHERE id = $1 AND order_id = $2 AND status = 'valid' AND checked_in_at IS NULL RETURNING event_id`, [ticketId, oid, b.name, b.email, randomCode(32)]);
      if (!t) throw new AppError(409, "locked", "This ticket can no longer be changed.");
      tx.afterCommit(() => publish(`staff:${t.event_id}`, "sale"));
      return orderView(ctx, tx, oid);
    });
  });

  app.post("/api/orders/:token/tickets/:ticketId/cancel", async (req) => {
    const { ticketId } = parse(z.object({ ticketId: id }), req.params);
    return withOrder(ctx, tokenOf(req), async (tx, oid) => {
      const t = await tx.one("SELECT paid_minor FROM tickets WHERE id = $1 AND order_id = $2", [ticketId, oid]);
      if (!t) throw notFound("Ticket");
      if (t.paid_minor > 0) throw new AppError(409, "ask_organiser", "Contact the organiser to cancel a paid ticket.");
      await refundTickets(ctx, tx, oid, [ticketId], "attendee", "You cancelled a free ticket. Thanks for letting someone else have the place.");
      return orderView(ctx, tx, oid);
    });
  });

  app.get("/api/orders/:token/calendar.ics", async (req, reply) => {
    const token = tokenOf(req);
    const ticketId = parse(z.object({ ticket: id }), req.query).ticket;
    const ics = await withOrder(ctx, token, async (tx, oid) => {
      const e = await tx.one("SELECT e.* FROM events e JOIN orders o ON o.event_id = e.id WHERE o.id = $1", [oid]);
      const sessions = await tx.q(
        `SELECT s.* FROM sessions s JOIN bookmarks b ON b.session_id = s.id JOIN tickets t ON t.id = b.ticket_id
         WHERE t.id = $1 AND t.order_id = $2 ORDER BY s.starts_at`, [ticketId, oid]);
      return calendar(e!, sessions);
    });
    return reply.type("text/calendar; charset=utf-8").header("content-disposition", 'attachment; filename="my-schedule.ics"').send(ics);
  });

  // ── Privacy ──
  app.get("/api/orders/:token/data", (req) =>
    withOrder(ctx, tokenOf(req), async (tx, oid) => ({
      order: await tx.one("SELECT reference, status, buyer_name, buyer_email, company, buyer_tax_id, total_minor, currency, created_at, paid_at FROM orders WHERE id = $1", [oid]),
      tickets: await tx.q("SELECT attendee_name, attendee_email, answers, status, checked_in_at FROM tickets WHERE order_id = $1", [oid]),
      consents: await tx.q("SELECT purpose, granted, notice_version, at FROM consents WHERE order_id = $1 ORDER BY at", [oid]),
      messages: await tx.q("SELECT subject, category, created_at FROM messages WHERE order_id = $1 ORDER BY created_at", [oid]),
    })));

  app.post("/api/orders/:token/marketing", (req) => {
    const { granted } = parse(z.object({ granted: z.boolean() }), req.body);
    return withOrder(ctx, tokenOf(req), async (tx, oid) => {
      // Applies to every order this person placed with the organiser, so opting out really stops the mail.
      const rows = await tx.q(
        `UPDATE orders SET marketing_opt_in = $2 WHERE erased_at IS NULL
           AND lower(buyer_email) = (SELECT lower(buyer_email) FROM orders WHERE id = $1) RETURNING id`, [oid, granted]);
      for (const r of rows) await tx.q("INSERT INTO consents (order_id, purpose, granted, notice_version) VALUES ($1,'marketing',$2,$3)", [r.id, granted, NOTICE_VERSION]);
      if (!granted)
        await tx.q(`UPDATE messages SET status = 'skipped' WHERE status = 'queued' AND category = 'marketing'
                    AND lower(recipient) = (SELECT lower(buyer_email) FROM orders WHERE id = $1)`, [oid]);
      return { granted };
    });
  });

  app.post("/api/orders/:token/erase", (req) =>
    withOrder(ctx, tokenOf(req), async (tx, oid) => {
      const o = await tx.one("SELECT o.*, e.ends_at FROM orders o JOIN events e ON e.id = o.event_id WHERE o.id = $1 FOR UPDATE OF o", [oid]);
      if (!o) throw notFound("Order");
      const live = await tx.one("SELECT count(*) AS n FROM tickets WHERE order_id = $1 AND status IN ('valid','pending')", [oid]);
      if (live!.n && new Date(o.ends_at) > new Date()) throw new AppError(409, "still_active", "Your tickets are still in use. Cancel them first, or come back after the event.");
      await tx.q(`UPDATE orders SET buyer_name = 'Erased', buyer_email = 'erased@invalid', company = '', buyer_tax_id = '', marketing_opt_in = false, erased_at = now() WHERE id = $1`, [oid]);
      await tx.q("UPDATE tickets SET attendee_name = 'Erased', attendee_email = 'erased@invalid', answers = '{}' WHERE order_id = $1", [oid]);
      await tx.q("UPDATE messages SET recipient = 'erased@invalid', body = '', status = CASE WHEN status = 'queued' THEN 'skipped' ELSE status END WHERE order_id = $1", [oid]);
      await audit(tx, "attendee", "order.erased", o.reference);
      return { ok: true };
    }));

  app.get("/api/orders/:token/invoice", (req) =>
    withOrder(ctx, tokenOf(req), async (tx, oid) => {
      const org = await tx.one("SELECT t.name, p.legal_name, p.tax_id, p.address FROM tenant_profiles p JOIN tenants t ON t.id = p.tenant_id");
      return {
        seller: org,
        order: await tx.one("SELECT reference, buyer_name, buyer_email, company, buyer_tax_id, currency, tax_percent, subtotal_minor, discount_minor, total_minor, status FROM orders WHERE id = $1", [oid]),
        event: await tx.one("SELECT e.title, e.starts_local, e.timezone FROM events e JOIN orders o ON o.event_id = e.id WHERE o.id = $1", [oid]),
        lines: await tx.q(`SELECT r.name, count(*) AS qty, sum(t.paid_minor) AS total_minor FROM tickets t JOIN ticket_tiers r ON r.id = t.tier_id WHERE t.order_id = $1 GROUP BY r.name`, [oid]),
        documents: await tx.q("SELECT number, kind, net_minor, tax_minor, total_minor, issued_at FROM invoices WHERE order_id = $1 ORDER BY issued_at", [oid]),
      };
    }));

  // ── Organisers ──
  app.get("/api/events/:id/orders", async (req) => {
    const user = await ctx.requireUser(req, "owner");
    const { id } = parse(idParams, req.params);
    const { q } = parse(z.object({ q: text(100).default("") }), req.query);
    return ctx.db.tenant(user.tenantId, (tx) => tx.q(
      `SELECT o.id, o.reference, o.status, o.buyer_name, o.buyer_email, o.company, o.currency, o.total_minor, o.refunded_minor, o.created_at,
         (SELECT jsonb_agg(jsonb_build_object('id', t.id, 'name', t.attendee_name, 'tier', r.name, 'status', t.status, 'paid_minor', t.paid_minor, 'checked_in_at', t.checked_in_at) ORDER BY t.created_at, t.id)
          FROM tickets t JOIN ticket_tiers r ON r.id = t.tier_id WHERE t.order_id = o.id) AS tickets
       FROM orders o WHERE o.event_id = $1 AND o.status <> 'expired'
         AND ($2 = '' OR o.buyer_name ILIKE '%'||$2||'%' OR o.buyer_email ILIKE '%'||$2||'%' OR o.reference = upper($2)
              OR EXISTS (SELECT 1 FROM tickets t WHERE t.order_id = o.id AND t.attendee_name ILIKE '%'||$2||'%'))
       ORDER BY o.created_at DESC LIMIT 300`, [id, q]));
  });

  app.post("/api/orders-admin/:id/refund", async (req) => {
    const user = await ctx.requireUser(req, "owner");
    const { id: orderId } = parse(idParams, req.params);
    const b = parse(z.object({ ticketIds: z.array(id).min(1).optional() }), req.body ?? {});
    await ctx.db.tenant(user.tenantId, (tx) => refundTickets(ctx, tx, orderId, b.ticketIds ?? null, user.email, "The organiser cancelled your tickets."));
    return { ok: true };
  });

  app.get("/api/events/:id/attendees.csv", async (req, reply) => {
    const user = await ctx.requireUser(req, "owner");
    const { id } = parse(idParams, req.params);
    const csv = await ctx.db.tenant(user.tenantId, async (tx) => {
      const questions = await tx.q("SELECT id, label FROM questions WHERE event_id = $1 ORDER BY position", [id]);
      const rows = await tx.q(
        `SELECT t.*, r.name AS tier, o.reference, o.buyer_email, o.company FROM tickets t JOIN ticket_tiers r ON r.id = t.tier_id JOIN orders o ON o.id = t.order_id
         WHERE t.event_id = $1 AND t.status IN ('valid','cancelled') ORDER BY t.attendee_name`, [id]);
      await audit(tx, user.email, "attendees.exported", `${rows.length} rows`);
      const head = ["Name", "Email", "Ticket", "Status", "Checked in", "Order", "Buyer email", "Company", ...questions.map((x) => x.label)];
      return [head, ...rows.map((t) => [t.attendee_name, t.attendee_email, t.tier, t.status, t.checked_in_at, t.reference, t.buyer_email, t.company,
        ...questions.map((x) => t.answers[x.id])])].map((r) => r.map(csvCell).join(",")).join("\r\n");
    });
    return reply.type("text/csv; charset=utf-8").header("content-disposition", 'attachment; filename="attendees.csv"').send("\uFEFF" + csv);
  });

  app.get("/api/events/:id/waitlist", async (req) => {
    const user = await ctx.requireUser(req, "owner");
    const { id } = parse(idParams, req.params);
    return ctx.db.tenant(user.tenantId, (tx) => tx.q(
      `SELECT w.id, w.name, w.email, w.status, w.offer_expires_at, w.created_at, t.name AS tier_name FROM waitlist w JOIN ticket_tiers t ON t.id = w.tier_id
       WHERE w.event_id = $1 ORDER BY w.created_at`, [id]));
  });
}
