import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Row, Tx } from "../db.ts";
import { audit, email, id, idParams, parse, required, text, toInstant, wallClock, type Ctx } from "../context.ts";
import { AppError, formatLocal, notFound, publish, randomCode, readLink } from "../lib.ts";
import { enqueue } from "../outbox.ts";
import { queueEmail, orderLink, scheduleReminder } from "./comms.ts";
import { advanceWaitlist } from "./inventory.ts";
import { calendar } from "./ics.ts";

const zone = z.string().max(60).refine((z) => {
  if (z !== "UTC" && !/^[A-Za-z_]+\/[A-Za-z_/+-]+$/.test(z)) return false;
  try { return Boolean(new Intl.DateTimeFormat("en", { timeZone: z })); } catch { return false; }
}, "Choose a time zone from the list");

export const EventInput = z.object({
  title: required(120, "Give your event a name"), summary: text(240), description: text(8000), category: required(40),
  format: z.enum(["in_person", "online", "hybrid"]), venue: text(160), address: text(240), city: text(80),
  onlineUrl: z.union([z.literal(""), z.url({ protocol: /^https?$/, error: "Enter a full web address, starting with https://" }).max(500)]),
  theme: z.enum(["cobalt", "marigold", "plum", "fern", "brick"]), timezone: zone, startsLocal: wallClock, endsLocal: wallClock,
  currency: z.enum(["INR", "USD", "EUR", "GBP", "AED", "SGD"]), taxPercent: z.number().min(0).max(60), contactEmail: email, listed: z.boolean(),
}).partial();
const EventCreate = EventInput.required({ title: true, timezone: true, startsLocal: true, endsLocal: true });

const COLUMNS: Record<keyof z.output<typeof EventInput>, string> = {
  title: "title", summary: "summary", description: "description", category: "category", format: "format", venue: "venue", address: "address", city: "city",
  onlineUrl: "online_url", theme: "theme", timezone: "timezone", startsLocal: "starts_local", endsLocal: "ends_local", currency: "currency",
  taxPercent: "tax_percent", contactEmail: "contact_email", listed: "listed",
};

const TierInput = z.object({
  name: required(80), description: text(300).default(""), priceMinor: z.number().int().min(0, "Price cannot be negative").max(1e10),
  capacity: z.number().int().min(0).max(1_000_000), maxPerOrder: z.number().int().min(1).max(50).default(10),
  salesEndLocal: wallClock.nullish(), hidden: z.boolean().default(false),
});
const QuestionInput = z.object({
  label: required(200), kind: z.enum(["text", "select", "checkbox"]), options: z.array(required(100)).max(30).default([]),
  required: z.boolean().default(false), tierIds: z.array(id).max(50).default([]),
}).refine((q) => q.kind !== "select" || q.options.length >= 2, { path: ["options"], message: "Add at least two options" });
const PromoInput = z.object({
  code: z.string().trim().toUpperCase().regex(/^[A-Z0-9-]{3,30}$/, "Use 3 to 30 letters, digits or dashes"),
  kind: z.enum(["percent", "fixed"]), amount: z.number().int().positive("Enter an amount above zero"), maxUses: z.number().int().min(1).max(1_000_000),
}).refine((p) => p.kind !== "percent" || p.amount <= 100, { path: ["amount"], message: "A percentage cannot be over 100" });

export async function loadEvent(tx: Tx, eventId: string): Promise<Row> {
  const e = await tx.one("SELECT * FROM events WHERE id = $1", [eventId]);
  if (!e) throw notFound("Event");
  return e;
}

/** Finds which organiser owns a public page. This table holds only what the page already shows. */
export async function directoryEntry(ctx: Ctx, params: unknown): Promise<Row> {
  const { slug } = parse(z.object({ slug: text(160) }), params);
  const entry = await ctx.db.platform((tx) => tx.one("SELECT * FROM event_directory WHERE slug = $1", [slug]));
  if (!entry) throw notFound("Event");
  return entry;
}

/** Keeps the public listing in step with the event. Runs in the same transaction as the change. */
export async function syncDirectory(tx: Tx, eventId: string) {
  await tx.q(
    `INSERT INTO event_directory (slug, event_id, status, listed, title, summary, category, format, city, theme, timezone, starts_local, starts_at, ends_at, organiser, currency, from_minor)
     SELECT e.slug, e.id, e.status, e.listed, e.title, e.summary, e.category, e.format, e.city, e.theme, e.timezone, e.starts_local, e.starts_at, e.ends_at, t.name, e.currency,
            (SELECT min(price_minor) FROM ticket_tiers WHERE event_id = e.id AND NOT hidden)
     FROM events e JOIN tenants t ON t.id = e.tenant_id WHERE e.id = $1 AND e.status <> 'draft'
     ON CONFLICT (event_id) DO UPDATE SET (status, listed, title, summary, category, format, city, theme, timezone, starts_local, starts_at, ends_at, organiser, currency, from_minor)
       = ROW(EXCLUDED.status, EXCLUDED.listed, EXCLUDED.title, EXCLUDED.summary, EXCLUDED.category, EXCLUDED.format, EXCLUDED.city, EXCLUDED.theme, EXCLUDED.timezone,
         EXCLUDED.starts_local, EXCLUDED.starts_at, EXCLUDED.ends_at, EXCLUDED.organiser, EXCLUDED.currency, EXCLUDED.from_minor)`, [eventId]);
}

export async function createEvent(tx: Tx, input: z.output<typeof EventCreate>, owner: { email: string }) {
  const startsAt = await toInstant(tx, input.startsLocal, input.timezone, "startsLocal");
  const endsAt = await toInstant(tx, input.endsLocal, input.timezone, "endsLocal");
  if (endsAt <= startsAt) throw new AppError(400, "invalid", "The event must end after it starts.", { fields: { endsLocal: "Must be after the start" } });
  const base = input.title.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60);
  const values: Record<string, unknown> = { contact_email: owner.email, slug: `${base || "event"}-${randomCode(5)}`, starts_at: startsAt, ends_at: endsAt };
  for (const [k, v] of Object.entries(input)) if (v !== undefined) values[COLUMNS[k as keyof typeof COLUMNS]] = v;
  const cols = Object.keys(values);
  return (await tx.one(`INSERT INTO events (${cols.join(", ")}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(", ")}) RETURNING *`, Object.values(values)))!;
}

export async function createTier(tx: Tx, event: Row, t: z.output<typeof TierInput>) {
  return (await tx.one(
    `INSERT INTO ticket_tiers (event_id, name, description, price_minor, capacity, max_per_order, hidden, sales_end_at, position)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,(SELECT count(*) FROM ticket_tiers WHERE event_id = $1)) RETURNING *`,
    [event.id, t.name, t.description, t.priceMinor, t.capacity, t.maxPerOrder, t.hidden,
      t.salesEndLocal ? await toInstant(tx, t.salesEndLocal, event.timezone, "salesEndLocal") : null]))!;
}

export async function publishEvent(tx: Tx, event: Row, actor: string) {
  if (event.status !== "draft") throw new AppError(409, "not_draft", "This event is already published.");
  if (new Date(event.starts_at) <= new Date()) throw new AppError(409, "in_past", "Choose a start time in the future before publishing.");
  if (!(await tx.one("SELECT 1 FROM ticket_tiers WHERE event_id = $1 LIMIT 1", [event.id]))) throw new AppError(409, "no_tickets", "Add at least one ticket type before publishing.");
  if (event.format !== "online" && !event.venue) throw new AppError(409, "no_venue", "Add a venue before publishing.");
  await tx.q("UPDATE events SET status = 'published', published_at = now() WHERE id = $1", [event.id]);
  await syncDirectory(tx, event.id);
  await scheduleReminder(tx, event);
  await audit(tx, actor, "event.published", event.title);
}

/** Moving the event moves its programme too, and re-derives every UTC instant from wall-clock time. */
async function realignSessions(tx: Tx, before: Row, after: Row) {
  await tx.q(
    `UPDATE sessions SET starts_local = starts_local + ($2::timestamp - $3::timestamp), ends_local = ends_local + ($2::timestamp - $3::timestamp),
       starts_at = (starts_local + ($2::timestamp - $3::timestamp)) AT TIME ZONE $4, ends_at = (ends_local + ($2::timestamp - $3::timestamp)) AT TIME ZONE $4,
       sequence = sequence + 1, updated_at = now() WHERE event_id = $1`, [after.id, after.starts_local, before.starts_local, after.timezone]);
  const outside = await tx.one("SELECT count(*) AS n FROM sessions WHERE event_id = $1 AND status = 'scheduled' AND (starts_at < $2 OR ends_at > $3)", [after.id, after.starts_at, after.ends_at]);
  if (outside!.n) throw new AppError(409, "sessions_outside", `${outside!.n} sessions would fall outside the new event times. Move them or extend the event.`);
}

export function eventRoutes(app: FastifyInstance, ctx: Ctx) {
  // ── Public ──
  app.get("/api/public/events", async (req, reply) => {
    const { q, category } = parse(z.object({ q: text(100).default(""), category: text(40).default("") }), req.query);
    reply.header("cache-control", "public, max-age=15");
    return ctx.db.platform((tx) => tx.q(
      `SELECT slug, title, summary, category, format, city, theme, timezone, starts_local, organiser, currency, from_minor FROM event_directory
       WHERE listed AND status = 'published' AND ends_at > now() AND ($1 = '' OR title ILIKE '%'||$1||'%' OR city ILIKE '%'||$1||'%' OR organiser ILIKE '%'||$1||'%')
         AND ($2 = '' OR category = $2) ORDER BY starts_at LIMIT 60`, [q, category]));
  });

  app.get("/api/public/events/:slug", async (req) => {
    const entry = await directoryEntry(ctx, req.params);
    return ctx.db.tenant(entry.tenant_id, async (tx) => {
      const { online_url, tenant_id, ...event } = await loadEvent(tx, entry.event_id);
      return {
        event: { ...event, organiser: entry.organiser },
        tiers: await tx.q(
          `SELECT id, name, description, price_minor, max_per_order, sales_end_at, (sales_end_at IS NOT NULL AND sales_end_at <= now()) AS closed,
                  LEAST(GREATEST(capacity - sold_qty - reserved_qty, 0), 50) AS available
           FROM ticket_tiers WHERE event_id = $1 AND NOT hidden ORDER BY position`, [event.id]),
        questions: await tx.q("SELECT id, label, kind, options, required, tier_ids FROM questions WHERE event_id = $1 ORDER BY position", [event.id]),
        sessions: await tx.q(
          `SELECT id, title, description, speaker, track, room, starts_local, ends_local, starts_at, ends_at, status, change_note, changed_at,
                  capacity, (capacity IS NOT NULL AND booked >= capacity) AS full FROM sessions WHERE event_id = $1 ORDER BY starts_at, track`, [event.id]),
        announcements: await tx.q("SELECT id, subject, body, created_at FROM announcements WHERE event_id = $1 AND category = 'operational' AND tier_id IS NULL ORDER BY created_at DESC LIMIT 10", [event.id]),
      };
    });
  });

  app.get("/api/public/events/:slug/offer/:token", async (req) => {
    const entry = await directoryEntry(ctx, req.params);
    const link = readLink(ctx.cfg.secret, "offer", parse(z.object({ token: text(200) }), req.params).token);
    if (link.tenantId !== entry.tenant_id) throw notFound("Offer");
    const offer = await ctx.db.tenant(link.tenantId, (tx) => tx.one(
      `SELECT w.name, w.email, w.tier_id, w.offer_expires_at, t.name AS tier_name, t.price_minor FROM waitlist w JOIN ticket_tiers t ON t.id = w.tier_id
       WHERE w.id = $1 AND w.event_id = $2 AND w.status = 'offered' AND w.offer_expires_at > now()`, [link.id, entry.event_id]));
    if (!offer) throw new AppError(410, "offer_over", "This offer has expired or was already used.");
    return offer;
  });

  app.get("/api/public/events/:slug/calendar.ics", async (req, reply) => {
    const entry = await directoryEntry(ctx, req.params);
    const ics = await ctx.db.tenant(entry.tenant_id, async (tx) =>
      calendar(await loadEvent(tx, entry.event_id), await tx.q("SELECT * FROM sessions WHERE event_id = $1 ORDER BY starts_at", [entry.event_id])));
    return reply.type("text/calendar; charset=utf-8").header("cache-control", "public, max-age=300").send(ics);
  });

  // ── Organiser ──
  app.get("/api/events", async (req) => {
    const user = await ctx.requireUser(req);
    return ctx.db.tenant(user.tenantId, (tx) => tx.q(
      `SELECT e.id, e.slug, e.title, e.status, e.theme, e.city, e.format, e.timezone, e.starts_local, e.starts_at, e.ends_at,
              COALESCE(sum(t.sold_qty), 0) AS sold, COALESCE(sum(t.capacity), 0) AS capacity
       FROM events e LEFT JOIN ticket_tiers t ON t.event_id = e.id GROUP BY e.tenant_id, e.id ORDER BY e.starts_at DESC`));
  });

  app.post("/api/events", async (req, reply) => {
    const user = await ctx.requireUser(req, "owner");
    const b = parse(EventCreate.extend({ tiers: z.array(TierInput).max(20).default([]) }), req.body);
    const { tiers, ...input } = b;
    const event = await ctx.db.tenant(user.tenantId, async (tx) => {
      const e = await createEvent(tx, input, user);
      for (const t of tiers) await createTier(tx, e, t);
      await audit(tx, user.email, "event.created", e.title);
      return e;
    });
    return reply.code(201).send(event);
  });

  app.get("/api/events/:id", async (req) => {
    const user = await ctx.requireUser(req);
    const { id } = parse(idParams, req.params);
    return ctx.db.tenant(user.tenantId, async (tx) => ({
      event: await loadEvent(tx, id),
      tiers: await tx.q("SELECT * FROM ticket_tiers WHERE event_id = $1 ORDER BY position", [id]),
      questions: await tx.q("SELECT * FROM questions WHERE event_id = $1 ORDER BY position", [id]),
      ...(user.role === "owner" ? { promos: await tx.q("SELECT * FROM promo_codes WHERE event_id = $1 ORDER BY code", [id]) } : {}),
    }));
  });

  app.patch("/api/events/:id", async (req) => {
    const user = await ctx.requireUser(req, "owner");
    const { id } = parse(idParams, req.params);
    const b = parse(EventInput, req.body);
    return ctx.db.tenant(user.tenantId, async (tx) => {
      const before = await tx.one("SELECT * FROM events WHERE id = $1 FOR UPDATE", [id]);
      if (!before) throw notFound("Event");
      if (before.status === "cancelled") throw new AppError(409, "cancelled", "A cancelled event cannot be edited.");
      const next = { ...before } as Row;
      for (const [k, v] of Object.entries(b)) if (v !== undefined) next[COLUMNS[k as keyof typeof COLUMNS]] = v;
      if ((next.currency !== before.currency) && (await tx.one("SELECT 1 FROM orders WHERE event_id = $1 LIMIT 1", [id])))
        throw new AppError(409, "currency_locked", "The currency cannot change once orders exist.");
      if (before.status === "published" && next.format !== "online" && !next.venue) throw new AppError(400, "invalid", "Add a venue.", { fields: { venue: "A published event needs a venue" } });
      next.starts_at = await toInstant(tx, next.starts_local, next.timezone, "startsLocal");
      next.ends_at = await toInstant(tx, next.ends_local, next.timezone, "endsLocal");
      if (next.ends_at <= next.starts_at) throw new AppError(400, "invalid", "The event must end after it starts.", { fields: { endsLocal: "Must be after the start" } });
      const cols = [...Object.values(COLUMNS), "starts_at", "ends_at"];
      const after = (await tx.one(`UPDATE events SET ${cols.map((c, i) => `${c} = $${i + 2}`).join(", ")} WHERE id = $1 RETURNING *`, [id, ...cols.map((c) => next[c])]))!;
      if (after.starts_local !== before.starts_local || after.timezone !== before.timezone || after.ends_local !== before.ends_local) await realignSessions(tx, before, after);
      await syncDirectory(tx, id);
      const moved = ["starts_at", "ends_at", "venue", "address", "online_url"].filter((c) => after[c] !== before[c]);
      if (before.status === "published" && moved.length) {
        await scheduleReminder(tx, after);
        for (const o of await tx.q("SELECT id, buyer_name, buyer_email FROM orders WHERE event_id = $1 AND status = 'paid' AND erased_at IS NULL", [id]))
          await queueEmail(tx, {
            eventId: id, orderId: o.id, to: o.buyer_email, category: "operational", subject: `Changed details: ${after.title}`,
            body: `Hi ${o.buyer_name},\n\nThe details of ${after.title} have changed. It is now:\n\n${formatLocal(after.starts_local, after.timezone)}\n${after.venue ? `${after.venue}, ${after.address}\n` : ""}\nYour tickets are still valid: ${orderLink(ctx, tx.tenantId, o.id)}`,
          });
      }
      await audit(tx, user.email, "event.updated", after.title);
      tx.afterCommit(() => publish(`event:${id}`, "event"));
      return after;
    });
  });

  app.post("/api/events/:id/publish", async (req) => {
    const user = await ctx.requireUser(req, "owner");
    const { id } = parse(idParams, req.params);
    return ctx.db.tenant(user.tenantId, async (tx) => { await publishEvent(tx, await loadEvent(tx, id), user.email); return loadEvent(tx, id); });
  });

  app.post("/api/events/:id/cancel", async (req) => {
    const user = await ctx.requireUser(req, "owner");
    const { id } = parse(idParams, req.params);
    const { confirmTitle } = parse(z.object({ confirmTitle: text(120) }), req.body);
    return ctx.db.tenant(user.tenantId, async (tx) => {
      const e = await loadEvent(tx, id);
      if (e.status !== "published") throw new AppError(409, "not_published", "Only a published event can be cancelled.");
      if (confirmTitle !== e.title) throw new AppError(400, "invalid", "Type the event name to confirm.", { fields: { confirmTitle: "This does not match the event name" } });
      await tx.q("UPDATE events SET status = 'cancelled' WHERE id = $1", [id]);
      await syncDirectory(tx, id);
      const orders = await tx.q("SELECT id FROM orders WHERE event_id = $1 AND status = 'paid'", [id]);
      for (const o of orders) await enqueue(tx, "refund_order", { orderId: o.id }, { dedupe: `refund:${o.id}` });
      await audit(tx, user.email, "event.cancelled", `${e.title}, ${orders.length} orders to refund`);
      tx.afterCommit(() => publish(`event:${id}`, "event"));
      return { refunding: orders.length };
    });
  });

  // ── Ticket types ──
  app.post("/api/events/:id/tiers", async (req, reply) => {
    const user = await ctx.requireUser(req, "owner");
    const { id } = parse(idParams, req.params);
    const b = parse(TierInput, req.body);
    return reply.code(201).send(await ctx.db.tenant(user.tenantId, async (tx) => {
      const t = await createTier(tx, await loadEvent(tx, id), b);
      await syncDirectory(tx, id);
      return t;
    }));
  });

  app.put("/api/tiers/:id", async (req) => {
    const user = await ctx.requireUser(req, "owner");
    const { id: tierId } = parse(idParams, req.params);
    const b = parse(TierInput, req.body);
    return ctx.db.tenant(user.tenantId, async (tx) => {
      const t = await tx.one("SELECT t.*, e.timezone FROM ticket_tiers t JOIN events e ON e.id = t.event_id WHERE t.id = $1 FOR UPDATE OF t", [tierId]);
      if (!t) throw notFound("Ticket type");
      if (b.capacity < t.sold_qty + t.reserved_qty)
        throw new AppError(400, "invalid", "Capacity is too low.", { fields: { capacity: `${t.sold_qty + t.reserved_qty} are already sold or on hold` } });
      const row = await tx.one(
        `UPDATE ticket_tiers SET name=$2, description=$3, price_minor=$4, capacity=$5, max_per_order=$6, hidden=$7, sales_end_at=$8 WHERE id = $1 RETURNING *`,
        [tierId, b.name, b.description, b.priceMinor, b.capacity, b.maxPerOrder, b.hidden, b.salesEndLocal ? await toInstant(tx, b.salesEndLocal, t.timezone, "salesEndLocal") : null]);
      await advanceWaitlist(ctx, tx, tierId); // added capacity goes to the people already waiting
      await syncDirectory(tx, t.event_id);
      return row;
    });
  });

  app.delete("/api/tiers/:id", async (req) => {
    const user = await ctx.requireUser(req, "owner");
    const { id: tierId } = parse(idParams, req.params);
    await ctx.db.tenant(user.tenantId, async (tx) => {
      if (await tx.one("SELECT 1 FROM tickets WHERE tier_id = $1 UNION ALL SELECT 1 FROM waitlist WHERE tier_id = $1 LIMIT 1", [tierId]))
        throw new AppError(409, "in_use", "People have ordered this ticket. Hide it instead.");
      const t = await tx.one("DELETE FROM ticket_tiers WHERE id = $1 RETURNING event_id", [tierId]);
      if (!t) throw notFound("Ticket type");
      await syncDirectory(tx, t.event_id);
    });
    return { ok: true };
  });

  // ── Registration questions ──
  app.post("/api/events/:id/questions", async (req, reply) => {
    const user = await ctx.requireUser(req, "owner");
    const { id } = parse(idParams, req.params);
    const b = parse(QuestionInput, req.body);
    return reply.code(201).send(await ctx.db.tenant(user.tenantId, async (tx) => {
      await loadEvent(tx, id);
      return tx.one(
        `INSERT INTO questions (event_id, label, kind, options, required, tier_ids, position)
         VALUES ($1,$2,$3,$4::jsonb,$5,$6::jsonb,(SELECT count(*) FROM questions WHERE event_id = $1)) RETURNING *`,
        [id, b.label, b.kind, JSON.stringify(b.options), b.required, JSON.stringify(b.tierIds)]);
    }));
  });
  app.delete("/api/questions/:id", async (req) => {
    const user = await ctx.requireUser(req, "owner");
    const { id: qid } = parse(idParams, req.params);
    if (!(await ctx.db.tenant(user.tenantId, (tx) => tx.one("DELETE FROM questions WHERE id = $1 RETURNING id", [qid])))) throw notFound("Question");
    return { ok: true };
  });

  // ── Promo codes ──
  app.post("/api/events/:id/promos", async (req, reply) => {
    const user = await ctx.requireUser(req, "owner");
    const { id } = parse(idParams, req.params);
    const b = parse(PromoInput, req.body);
    return reply.code(201).send(await ctx.db.tenant(user.tenantId, async (tx) => {
      await loadEvent(tx, id);
      const row = await tx.one("INSERT INTO promo_codes (event_id, code, kind, amount, max_uses) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING *", [id, b.code, b.kind, b.amount, b.maxUses]);
      if (!row) throw new AppError(409, "duplicate", "This event already has that code.");
      return row;
    }));
  });
  app.post("/api/promos/:id/toggle", async (req) => {
    const user = await ctx.requireUser(req, "owner");
    const { id: pid } = parse(idParams, req.params);
    const row = await ctx.db.tenant(user.tenantId, (tx) => tx.one("UPDATE promo_codes SET active = NOT active WHERE id = $1 RETURNING *", [pid]));
    if (!row) throw notFound("Promo code");
    return row;
  });
}
