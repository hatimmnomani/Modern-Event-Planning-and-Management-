import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Row, Tx } from "../db.ts";
import { audit, id, idParams, parse, required, text, toInstant, wallClock, type Ctx } from "../context.ts";
import { AppError, formatLocal, notFound, publish } from "../lib.ts";
import { orderLink, queueEmail } from "./comms.ts";
import { loadEvent } from "./events.ts";
import { withOrder } from "./orders.ts";

export const SessionInput = z.object({
  title: required(160, "Give the session a title"), description: text(3000).default(""), speaker: text(200).default(""),
  track: required(60).default("Main"), room: text(80).default(""), startsLocal: wallClock, endsLocal: wallClock,
  capacity: z.number().int().min(1).max(100_000).nullish(),
});
type SessionData = z.output<typeof SessionInput>;

/** Checks one session against the event's hours and against rooms and speakers already in use. */
async function place(tx: Tx, event: Row, s: SessionData, ignoreId: string | null) {
  const startsAt = await toInstant(tx, s.startsLocal, event.timezone, "startsLocal");
  const endsAt = await toInstant(tx, s.endsLocal, event.timezone, "endsLocal");
  const fail = (field: string, message: string) => new AppError(400, "invalid", message, { fields: { [field]: message } });
  if (endsAt <= startsAt) throw fail("endsLocal", "Must be after the start");
  if (startsAt < event.starts_at || endsAt > event.ends_at) throw fail("startsLocal", "This is outside the event's own start and end times");
  // Half-open ranges: a session may start the moment another ends.
  const clash = await tx.one(
    `SELECT title, room, speaker, starts_local, ends_local, (room <> '' AND lower(room) = lower($4)) AS same_room FROM sessions
     WHERE event_id = $1 AND status = 'scheduled' AND id IS DISTINCT FROM $6 AND starts_at < $3 AND ends_at > $2
       AND ((room <> '' AND lower(room) = lower($4)) OR (speaker <> '' AND lower(speaker) = lower($5))) LIMIT 1`,
    [event.id, startsAt, endsAt, s.room, s.speaker, ignoreId]);
  if (clash) {
    const when = `${clash.starts_local.slice(11)} to ${clash.ends_local.slice(11)}`;
    throw new AppError(409, "clash", clash.same_room ? `${clash.room} is already used by "${clash.title}", ${when}.` : `${clash.speaker} is already speaking in "${clash.title}", ${when}.`,
      { fields: { [clash.same_room ? "room" : "speaker"]: "Already booked at this time" } });
  }
  return { startsAt, endsAt };
}

/** Adding sessions takes the event's row lock, so two editors cannot book one room at once. */
const lockEvent = async (tx: Tx, eventId: string) => {
  await tx.q("SELECT id FROM events WHERE id = $1 FOR UPDATE", [eventId]);
  return loadEvent(tx, eventId);
};

export async function addSession(tx: Tx, event: Row, s: SessionData) {
  const { startsAt, endsAt } = await place(tx, event, s, null);
  return (await tx.one(
    `INSERT INTO sessions (event_id, title, description, speaker, track, room, starts_local, ends_local, starts_at, ends_at, capacity)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
    [event.id, s.title, s.description, s.speaker, s.track, s.room, s.startsLocal, s.endsLocal, startsAt, endsAt, s.capacity ?? null]))!;
}

/** Tells everyone who saved the session, by live update and by email. */
async function notifyChange(ctx: Ctx, tx: Tx, event: Row, session: Row, note: string) {
  const people = await tx.q(
    `SELECT DISTINCT ON (lower(o.buyer_email)) o.id, o.buyer_name, o.buyer_email FROM bookmarks b
     JOIN tickets t ON t.id = b.ticket_id JOIN orders o ON o.id = t.order_id WHERE b.session_id = $1 AND o.erased_at IS NULL ORDER BY lower(o.buyer_email)`, [session.id]);
  for (const p of people)
    await queueEmail(tx, {
      eventId: event.id, orderId: p.id, to: p.buyer_email, category: "operational", dedupe: `session:${session.id}:${session.sequence}:${p.id}`,
      subject: `Schedule change: ${session.title}`,
      body: `Hi ${p.buyer_name},\n\nA session in your schedule for ${event.title} has changed.\n\n${session.title}\n${note}\n\nNow: ${session.status === "cancelled" ? "cancelled" : `${formatLocal(session.starts_local, event.timezone)}${session.room ? `, ${session.room}` : ""}`}\n\nYour schedule: ${orderLink(ctx, tx.tenantId, p.id)}`,
    });
}

export function scheduleRoutes(app: FastifyInstance, ctx: Ctx) {
  app.get("/api/events/:id/sessions", async (req) => {
    const user = await ctx.requireUser(req);
    const { id } = parse(idParams, req.params);
    return ctx.db.tenant(user.tenantId, (tx) => tx.q("SELECT * FROM sessions WHERE event_id = $1 ORDER BY starts_at, track", [id]));
  });

  /** Takes one session or a whole spreadsheet. A problem in any row rejects them all, so nothing is half-imported. */
  app.post("/api/events/:id/sessions", async (req, reply) => {
    const user = await ctx.requireUser(req, "owner");
    const { id } = parse(idParams, req.params);
    const { sessions } = parse(z.object({ sessions: z.array(SessionInput).min(1).max(300) }), req.body);
    const rows = await ctx.db.tenant(user.tenantId, async (tx) => {
      const event = await lockEvent(tx, id);
      const out: Row[] = [];
      for (const [i, s] of sessions.entries()) {
        try { out.push(await addSession(tx, event, s)); }
        catch (err) {
          if (sessions.length > 1 && err instanceof AppError) throw new AppError(err.status, err.code, `Row ${i + 1}, "${s.title}": ${err.message}`, err.details);
          throw err;
        }
      }
      await audit(tx, user.email, "sessions.added", `${out.length} in ${event.title}`);
      tx.afterCommit(() => publish(`event:${id}`, "schedule"));
      return out;
    });
    return reply.code(201).send(rows);
  });

  app.put("/api/sessions/:id", async (req) => {
    const user = await ctx.requireUser(req, "owner");
    const { id: sid } = parse(idParams, req.params);
    const b = parse(SessionInput, req.body);
    return ctx.db.tenant(user.tenantId, async (tx) => {
      const found = await tx.one("SELECT event_id FROM sessions WHERE id = $1", [sid]);
      if (!found) throw notFound("Session");
      const event = await lockEvent(tx, found.event_id);
      const s = (await tx.one("SELECT * FROM sessions WHERE id = $1 FOR UPDATE", [sid]))!;
      if (s.status === "cancelled") throw new AppError(409, "cancelled", "A cancelled session cannot be edited.");
      if (b.capacity && b.capacity < s.booked) throw new AppError(400, "invalid", "Capacity is too low.", { fields: { capacity: `${s.booked} people have saved a place` } });
      const { startsAt, endsAt } = await place(tx, event, b, sid);
      const changes: string[] = [];
      if (s.starts_at !== startsAt || s.ends_at !== endsAt) changes.push(`Time moved from ${s.starts_local.slice(11)} to ${b.startsLocal.slice(11)}`);
      if (s.room !== b.room) changes.push(`Room changed from ${s.room || "unassigned"} to ${b.room || "unassigned"}`);
      const matters = changes.length > 0 && event.status === "published";
      const row = (await tx.one(
        `UPDATE sessions SET title=$2, description=$3, speaker=$4, track=$5, room=$6, starts_local=$7, ends_local=$8, starts_at=$9, ends_at=$10, capacity=$11,
           sequence = sequence + 1, updated_at = now(), change_note = CASE WHEN $12 THEN $13 ELSE change_note END, changed_at = CASE WHEN $12 THEN now() ELSE changed_at END
         WHERE id = $1 RETURNING *`,
        [sid, b.title, b.description, b.speaker, b.track, b.room, b.startsLocal, b.endsLocal, startsAt, endsAt, b.capacity ?? null, matters, changes.join(". ")]))!;
      if (matters) await notifyChange(ctx, tx, event, row, changes.join(". "));
      tx.afterCommit(() => publish(`event:${event.id}`, "schedule", { sessionId: sid }));
      return row;
    });
  });

  app.post("/api/sessions/:id/cancel", async (req) => {
    const user = await ctx.requireUser(req, "owner");
    const { id: sid } = parse(idParams, req.params);
    return ctx.db.tenant(user.tenantId, async (tx) => {
      const row = await tx.one(
        `UPDATE sessions SET status='cancelled', sequence=sequence+1, updated_at=now(), changed_at=now(), change_note='Cancelled' WHERE id=$1 AND status='scheduled' RETURNING *`, [sid]);
      if (!row) throw notFound("Session");
      const event = await loadEvent(tx, row.event_id);
      if (event.status === "published") await notifyChange(ctx, tx, event, row, "This session has been cancelled.");
      await audit(tx, user.email, "session.cancelled", row.title);
      tx.afterCommit(() => publish(`event:${event.id}`, "schedule", { sessionId: sid }));
      return row;
    });
  });

  // ── Personal schedules ──
  const params = z.object({ token: text(200), ticketId: id, sessionId: id });

  app.put("/api/orders/:token/tickets/:ticketId/sessions/:sessionId", (req) => {
    const p = parse(params, req.params);
    return withOrder(ctx, p.token, async (tx, orderId) => {
      const t = await tx.one("SELECT event_id FROM tickets WHERE id = $1 AND order_id = $2 AND status = 'valid'", [p.ticketId, orderId]);
      if (!t) throw notFound("Ticket");
      const s = await tx.one("SELECT * FROM sessions WHERE id = $1 AND event_id = $2 AND status = 'scheduled' FOR UPDATE", [p.sessionId, t.event_id]);
      if (!s) throw notFound("Session");
      const added = await tx.one("INSERT INTO bookmarks (ticket_id, session_id) VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING ticket_id", [p.ticketId, p.sessionId]);
      if (added && !(await tx.one("UPDATE sessions SET booked = booked + 1 WHERE id = $1 AND (capacity IS NULL OR booked < capacity) RETURNING id", [p.sessionId])))
        throw new AppError(409, "session_full", "This session is full.");
      // Overlaps are allowed but reported: people often hold two options until the day.
      const conflicts = await tx.q(
        `SELECT s.id, s.title FROM bookmarks b JOIN sessions s ON s.id = b.session_id
         WHERE b.ticket_id = $1 AND s.id <> $2 AND s.status = 'scheduled' AND s.starts_at < $4 AND s.ends_at > $3`, [p.ticketId, p.sessionId, s.starts_at, s.ends_at]);
      return { saved: true, conflicts };
    });
  });

  app.delete("/api/orders/:token/tickets/:ticketId/sessions/:sessionId", (req) => {
    const p = parse(params, req.params);
    return withOrder(ctx, p.token, async (tx, orderId) => {
      const gone = await tx.one(
        "DELETE FROM bookmarks b USING tickets t WHERE b.ticket_id = t.id AND t.id = $1 AND t.order_id = $2 AND b.session_id = $3 RETURNING b.session_id", [p.ticketId, orderId, p.sessionId]);
      if (gone) await tx.q("UPDATE sessions SET booked = booked - 1 WHERE id = $1", [p.sessionId]);
      return { saved: false, conflicts: [] };
    });
  });
}
