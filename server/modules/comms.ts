import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Row, Tx } from "../db.ts";
import { audit, id, idParams, parse, required, type Ctx } from "../context.ts";
import { AppError, formatLocal, makeLink, notFound, publish } from "../lib.ts";
import { enqueue } from "../outbox.ts";

interface Email {
  eventId?: string; orderId?: string; to: string; subject: string; body: string;
  category: "operational" | "marketing"; dedupe?: string; runAt?: Date;
}
export async function queueEmail(tx: Tx, e: Email) {
  const row = await tx.one(
    `INSERT INTO messages (event_id, order_id, recipient, subject, body, category, dedupe) VALUES ($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT (tenant_id, dedupe) DO NOTHING RETURNING id`,
    [e.eventId ?? null, e.orderId ?? null, e.to, e.subject, e.body, e.category, e.dedupe ?? null]);
  if (row) await enqueue(tx, "send_message", { messageId: row.id }, { runAt: e.runAt });
}

export const orderLink = (ctx: Ctx, tenantId: string, orderId: string) =>
  `${ctx.cfg.publicUrl}/t/${makeLink(ctx.cfg.secret, "order", tenantId, orderId)}`;

const PROMOTIONAL = /\b(discount|% ?off|sale|limited[- ]time|hurry|buy now|special offer|exclusive offer|upgrade now|early[- ]bird|coupon|promo code|last chance)\b/gi;
/** Finds sales language in a service message, which must not reach people who declined marketing. */
export const promotionalWords = (s: string) => [...new Set((s.match(PROMOTIONAL) ?? []).map((w) => w.toLowerCase()))];

/** Marketing waits until 8 a.m. at the venue if it would land between 10 p.m. and 8 a.m. */
export function outsideQuietHours(now: Date, zone: string): Date | undefined {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: zone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
    .formatToParts(now).map((p) => [p.type, Number(p.value)]));
  const minutes = parts.hour! * 60 + parts.minute!;
  const wait = minutes >= 22 * 60 ? 32 * 60 - minutes : minutes < 8 * 60 ? 8 * 60 - minutes : 0;
  return wait ? new Date(now.getTime() + wait * 60_000) : undefined;
}

/** One message per order, addressed to the buyer, who holds the link to every ticket in it. */
const recipients = (tx: Tx, a: Row) =>
  tx.q(
    `SELECT DISTINCT ON (lower(o.buyer_email)) o.id, o.buyer_email, o.buyer_name FROM orders o
     WHERE o.event_id = $1 AND o.status = 'paid' AND o.erased_at IS NULL
       AND ($2::boolean = false OR o.marketing_opt_in)
       AND EXISTS (SELECT 1 FROM tickets t WHERE t.order_id = o.id AND t.status = 'valid' AND ($3::uuid IS NULL OR t.tier_id = $3))
     ORDER BY lower(o.buyer_email), o.created_at DESC`,
    [a.event_id, a.category === "marketing", a.tier_id]);

export async function fanOut(ctx: Ctx, tx: Tx, payload: Row) {
  const a = await tx.one(
    `SELECT a.*, e.title, e.timezone FROM announcements a JOIN events e ON e.id = a.event_id WHERE a.id = $1`, [payload.announcementId]);
  if (!a) return;
  const marketing = a.category === "marketing";
  const runAt = marketing ? outsideQuietHours(new Date(), a.timezone) : undefined;
  let sent = 0;
  for (const r of await recipients(tx, a)) {
    // At most one marketing message per person in any 24 hours.
    if (marketing && (await tx.one(
      "SELECT 1 FROM messages WHERE lower(recipient) = lower($1) AND category = 'marketing' AND created_at > now() - interval '1 day' LIMIT 1", [r.buyer_email]))) continue;
    const link = orderLink(ctx, tx.tenantId, r.id);
    await queueEmail(tx, {
      eventId: a.event_id, orderId: r.id, to: r.buyer_email, subject: a.subject, category: a.category, dedupe: `ann:${a.id}:${r.id}`, runAt,
      body: `${a.body}\n\n${a.title}\nYour tickets: ${link}${marketing ? `\nStop marketing emails: ${link}#privacy` : ""}`,
    });
    sent++;
  }
  await tx.q("UPDATE announcements SET recipients = $2 WHERE id = $1", [a.id, sent]);
}

export async function scheduleReminder(tx: Tx, event: Row) {
  const runAt = new Date(new Date(event.starts_at).getTime() - 24 * 3600_000);
  if (runAt.getTime() > Date.now())
    await enqueue(tx, "remind", { eventId: event.id, startsAt: event.starts_at }, { runAt, dedupe: `remind:${event.id}:${event.starts_at}` });
}
export async function remind(ctx: Ctx, tx: Tx, payload: Row) {
  const e = await tx.one("SELECT * FROM events WHERE id = $1 AND status = 'published'", [payload.eventId]);
  if (!e || e.starts_at !== payload.startsAt) return; // moved or cancelled since: a newer reminder covers it
  for (const r of await recipients(tx, { event_id: e.id, category: "operational", tier_id: null }))
    await queueEmail(tx, {
      eventId: e.id, orderId: r.id, to: r.buyer_email, category: "operational", dedupe: `remind:${e.id}:${e.starts_at}:${r.id}`,
      subject: `Tomorrow: ${e.title}`,
      body: `Hi ${r.buyer_name},\n\n${e.title} starts ${formatLocal(e.starts_local, e.timezone)}.\n${e.venue ? `Venue: ${e.venue}, ${e.address}\n` : ""}\nHave your QR code ready: ${orderLink(ctx, tx.tenantId, r.id)}`,
    });
}

const Announcement = z.object({
  subject: required(150), body: required(5000), category: z.enum(["operational", "marketing"]),
  tierId: id.nullish(), confirmOperational: z.boolean().default(false),
});

export function commsRoutes(app: FastifyInstance, ctx: Ctx) {
  app.get("/api/events/:id/announcements", async (req) => {
    const user = await ctx.requireUser(req, "owner");
    const { id } = parse(idParams, req.params);
    return ctx.db.tenant(user.tenantId, async (tx) => ({
      announcements: await tx.q(
        `SELECT a.*, t.name AS tier_name FROM announcements a LEFT JOIN ticket_tiers t ON t.id = a.tier_id
         WHERE a.event_id = $1 ORDER BY a.created_at DESC`, [id]),
      audience: await tx.one(
        `SELECT count(DISTINCT lower(buyer_email)) AS operational,
                count(DISTINCT lower(buyer_email)) FILTER (WHERE marketing_opt_in) AS marketing
         FROM orders WHERE event_id = $1 AND status = 'paid' AND erased_at IS NULL`, [id]),
    }));
  });

  app.post("/api/events/:id/announcements", async (req, reply) => {
    const user = await ctx.requireUser(req, "owner");
    const { id } = parse(idParams, req.params);
    const b = parse(Announcement, req.body);
    const words = b.category === "operational" && !b.confirmOperational ? promotionalWords(`${b.subject} ${b.body}`) : [];
    if (words.length)
      throw new AppError(422, "looks_promotional",
        `This reads like marketing (${words.join(", ")}). Send it as marketing so it only reaches people who opted in.`, { words });
    const row = await ctx.db.tenant(user.tenantId, async (tx) => {
      const event = await tx.one("SELECT slug, status FROM events WHERE id = $1", [id]);
      if (!event) throw notFound("Event");
      if (event.status === "draft") throw new AppError(409, "not_published", "Publish the event before messaging attendees.");
      const a = await tx.one(
        "INSERT INTO announcements (event_id, subject, body, category, tier_id) VALUES ($1,$2,$3,$4,$5) RETURNING *",
        [id, b.subject, b.body, b.category, b.tierId ?? null]);
      await enqueue(tx, "fan_out", { announcementId: a!.id });
      await audit(tx, user.email, "announcement.sent", b.subject);
      if (b.category === "operational" && !b.tierId) tx.afterCommit(() => publish(`event:${id}`, "announcement"));
      return a;
    });
    return reply.code(201).send(row);
  });

  app.get("/api/messages", async (req) => {
    const user = await ctx.requireUser(req, "owner");
    return ctx.db.tenant(user.tenantId, async (tx) => ({
      live: Boolean(ctx.cfg.smtpUrl),
      messages: await tx.q("SELECT * FROM messages ORDER BY created_at DESC LIMIT 200"),
    }));
  });
}
