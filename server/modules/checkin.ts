import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { idParams, parse, text, type Ctx } from "../context.ts";
import { publish, sha256 } from "../lib.ts";
import { loadEvent } from "./events.ts";

const Scans = z.object({
  device: text(60).default(""),
  scans: z.array(z.object({ nonce: z.uuid(), code: z.string().trim().toLowerCase().min(1).max(200), scannedAt: z.iso.datetime() })).min(1).max(500),
});

export function checkinRoutes(app: FastifyInstance, ctx: Ctx) {
  /** The list a device keeps for offline use. Codes are hashed, so a lost device cannot be used to print tickets. */
  app.get("/api/events/:id/checkin-list", async (req) => {
    const user = await ctx.requireUser(req);
    const { id } = parse(idParams, req.params);
    return ctx.db.tenant(user.tenantId, async (tx) => {
      const event = await loadEvent(tx, id);
      const rows = await tx.q(
        `SELECT t.code, t.status, t.attendee_name, t.checked_in_at, r.name AS tier FROM tickets t JOIN ticket_tiers r ON r.id = t.tier_id
         WHERE t.event_id = $1 AND t.status IN ('valid','cancelled')`, [id]);
      return {
        event: { id: event.id, title: event.title, timezone: event.timezone }, generatedAt: new Date().toISOString(),
        tickets: rows.map((t) => ({ h: sha256(t.code), s: t.status, n: t.attendee_name, t: t.tier, c: t.checked_in_at })),
      };
    });
  });

  /**
   * Accepts live scans and batches saved while offline. Each scan carries an id made on the device,
   * so sending the same batch again returns the first answers and changes nothing.
   */
  app.post("/api/events/:id/checkins", async (req) => {
    const user = await ctx.requireUser(req);
    const { id } = parse(idParams, req.params);
    const b = parse(Scans, req.body);
    return ctx.db.tenant(user.tenantId, async (tx) => {
      await loadEvent(tx, id);
      const results = [];
      // Two gates may send overlapping batches: locking tickets in one fixed order first prevents a deadlock.
      await tx.q("SELECT id FROM tickets WHERE event_id = $1 AND code = ANY($2::text[]) ORDER BY id FOR UPDATE", [id, b.scans.map((s) => s.code)]);
      for (const scan of [...b.scans].sort((x, y) => x.scannedAt.localeCompare(y.scannedAt))) {
        const t = await tx.one(
          `SELECT t.*, r.name AS tier FROM tickets t JOIN ticket_tiers r ON r.id = t.tier_id WHERE t.code = $1 AND t.event_id = $2 FOR UPDATE OF t`, [scan.code, id]);
        const seen = await tx.one("SELECT result FROM checkins WHERE nonce = $1", [scan.nonce]);
        let result: string;
        if (seen) result = seen.result;
        else {
          result = !t || t.status === "pending" || t.status === "void" ? "invalid" : t.status === "cancelled" ? "cancelled" : t.checked_in_at ? "duplicate" : "ok";
          // A device clock that runs fast must not record an arrival in the future.
          const at = new Date(Math.min(Date.now(), new Date(scan.scannedAt).getTime())).toISOString();
          await tx.q("INSERT INTO checkins (nonce, event_id, ticket_id, result, device, scanned_at) VALUES ($1,$2,$3,$4,$5,$6)", [scan.nonce, id, t?.id ?? null, result, b.device, at]);
          if (result === "ok") {
            await tx.q("UPDATE tickets SET checked_in_at = $2 WHERE id = $1", [t!.id, at]);
            t!.checked_in_at = at;
          }
        }
        results.push({ nonce: scan.nonce, result, ...(t && result !== "invalid" ? { name: t.attendee_name, tier: t.tier, checkedInAt: t.checked_in_at } : {}) });
      }
      if (results.some((r) => r.result === "ok")) tx.afterCommit(() => publish(`staff:${id}`, "checkin"));
      return { results };
    });
  });

  app.get("/api/events/:id/checkin-stats", async (req) => {
    const user = await ctx.requireUser(req);
    const { id } = parse(idParams, req.params);
    return ctx.db.tenant(user.tenantId, async (tx) => ({
      ...(await tx.one("SELECT count(*) AS expected, count(checked_in_at) AS arrived FROM tickets WHERE event_id = $1 AND status = 'valid'", [id])),
      recent: await tx.q(
        `SELECT c.result, c.scanned_at, c.device, t.attendee_name AS name FROM checkins c LEFT JOIN tickets t ON t.id = c.ticket_id
         WHERE c.event_id = $1 ORDER BY c.scanned_at DESC LIMIT 12`, [id]),
    }));
  });
}
