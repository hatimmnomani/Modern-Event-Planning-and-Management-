import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { idParams, parse, type Ctx } from "../context.ts";
import { bus, type LiveChannel } from "../lib.ts";
import { directoryEntry, loadEvent } from "./events.ts";

/** Server-sent events: one long HTTP response, with a comment every 20 seconds to keep proxies from closing it. */
function stream(req: FastifyRequest, reply: FastifyReply, channels: LiveChannel[]) {
  reply.hijack();
  const res = reply.raw;
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache, no-transform", connection: "keep-alive", "x-accel-buffering": "no" });
  res.write("retry: 3000\n\n");
  const send = (m: { type: string; data: unknown }) => res.write(`event: ${m.type}\ndata: ${JSON.stringify(m.data)}\n\n`);
  for (const c of channels) bus.on(c, send);
  const beat = setInterval(() => res.write(": keep-alive\n\n"), 20_000);
  const end = () => { clearInterval(beat); for (const c of channels) bus.off(c, send); };
  req.raw.on("close", end);
  bus.once("shutdown", () => { end(); res.end(); });
}

export function reportRoutes(app: FastifyInstance, ctx: Ctx) {
  app.get("/api/public/events/:slug/live", async (req, reply) => {
    const entry = await directoryEntry(ctx, req.params);
    stream(req, reply, [`event:${entry.event_id}`]);
  });
  app.get("/api/events/:id/live", async (req, reply) => {
    const user = await ctx.requireUser(req);
    const { id } = parse(idParams, req.params);
    await ctx.db.tenant(user.tenantId, (tx) => loadEvent(tx, id)); // proves the event is theirs
    stream(req, reply, [`event:${id}`, `staff:${id}`]);
  });

  app.get("/api/events/:id/overview", async (req) => {
    const user = await ctx.requireUser(req, "owner");
    const { id } = parse(idParams, req.params);
    return ctx.db.tenant(user.tenantId, async (tx) => {
      const event = await loadEvent(tx, id);
      return {
        totals: await tx.one(
          `SELECT COALESCE(sum(total_minor) FILTER (WHERE status IN ('paid','refunded')), 0) AS gross, COALESCE(sum(refunded_minor), 0) AS refunded,
                  count(*) FILTER (WHERE status = 'paid') AS orders, count(*) FILTER (WHERE status = 'refund_required') AS refunds_due,
                  count(*) FILTER (WHERE status IN ('paid','refunded')) AS completed, count(*) FILTER (WHERE status = 'expired') AS abandoned
           FROM orders WHERE event_id = $1`, [id]),
        attendance: await tx.one("SELECT count(*) AS expected, count(checked_in_at) AS arrived FROM tickets WHERE event_id = $1 AND status = 'valid'", [id]),
        tiers: await tx.q("SELECT id, name, price_minor, capacity, sold_qty, reserved_qty FROM ticket_tiers WHERE event_id = $1 ORDER BY position", [id]),
        waiting: (await tx.one("SELECT count(*) AS n FROM waitlist WHERE event_id = $1 AND status = 'waiting'", [id]))!.n,
        daily: await tx.q(
          `SELECT to_char(o.paid_at AT TIME ZONE $2, 'YYYY-MM-DD') AS day, count(*) AS tickets FROM tickets t JOIN orders o ON o.id = t.order_id
           WHERE t.event_id = $1 AND t.status = 'valid' GROUP BY 1 ORDER BY 1`, [id, event.timezone]),
        popular: await tx.q("SELECT id, title, booked, capacity FROM sessions WHERE event_id = $1 AND status = 'scheduled' AND booked > 0 ORDER BY booked DESC LIMIT 5", [id]),
      };
    });
  });
}
