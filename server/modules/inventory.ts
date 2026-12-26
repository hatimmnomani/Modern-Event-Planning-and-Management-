import type { Tx } from "../db.ts";
import type { Ctx } from "../context.ts";
import { AppError, makeLink } from "../lib.ts";
import { enqueue } from "../outbox.ts";
import { queueEmail } from "./comms.ts";

export type Lines = Map<string, number>; // tier id → quantity
/** Every code path locks tiers in the same order, which is what rules out deadlocks. */
const ordered = (lines: Lines) => [...lines].sort(([a], [b]) => (a < b ? -1 : 1));

/** Takes stock with one guarded UPDATE per tier. There is no read-then-write gap for another buyer to slip into. */
export async function claimStock(tx: Tx, lines: Lines, as: "reserved" | "sold") {
  const column = as === "sold" ? "sold_qty" : "reserved_qty";
  for (const [tierId, qty] of ordered(lines)) {
    const ok = await tx.one(
      `UPDATE ticket_tiers SET ${column} = ${column} + $2
       WHERE id = $1 AND capacity - sold_qty - reserved_qty >= $2 RETURNING id`,
      [tierId, qty],
    );
    if (!ok) throw new AppError(409, "sold_out", "Those tickets have just sold out.", { tierId });
  }
}

export async function sellHeldStock(tx: Tx, lines: Lines) {
  for (const [tierId, qty] of ordered(lines))
    await tx.q("UPDATE ticket_tiers SET reserved_qty = reserved_qty - $2, sold_qty = sold_qty + $2 WHERE id = $1", [tierId, qty]);
}

/** Returns stock and offers it to the waitlist in the same transaction, so nobody can jump the queue. */
export async function releaseStock(ctx: Ctx, tx: Tx, lines: Lines, from: "reserved" | "sold") {
  const column = from === "sold" ? "sold_qty" : "reserved_qty";
  for (const [tierId, qty] of ordered(lines)) {
    await tx.q(`UPDATE ticket_tiers SET ${column} = ${column} - $2 WHERE id = $1`, [tierId, qty]);
    await advanceWaitlist(ctx, tx, tierId);
  }
}

/** Offers each free place to the person who has waited longest. The caller must hold the tier's row lock. */
export async function advanceWaitlist(ctx: Ctx, tx: Tx, tierId: string) {
  const tier = await tx.one(
    `SELECT t.name, t.capacity - t.sold_qty - t.reserved_qty AS free, e.title, e.slug, e.id AS event_id
     FROM ticket_tiers t JOIN events e ON e.id = t.event_id
     WHERE t.id = $1 AND e.status = 'published' AND e.ends_at > now()`,
    [tierId],
  );
  if (!tier) return;
  for (let free = tier.free; free > 0; free--) {
    const next = await tx.one(
      `UPDATE waitlist SET status = 'offered', offer_expires_at = now() + make_interval(mins => $2)
       WHERE id = (SELECT id FROM waitlist WHERE tier_id = $1 AND status = 'waiting'
                   ORDER BY created_at, id LIMIT 1 FOR UPDATE SKIP LOCKED)
       RETURNING id, name, email, offer_expires_at`,
      [tierId, ctx.cfg.offerMinutes],
    );
    if (!next) return;
    await tx.q("UPDATE ticket_tiers SET reserved_qty = reserved_qty + 1 WHERE id = $1", [tierId]);
    await enqueue(tx, "expire_offer", { waitlistId: next.id }, { runAt: next.offer_expires_at });
    const link = `${ctx.cfg.publicUrl}/e/${tier.slug}?offer=${makeLink(ctx.cfg.secret, "offer", tx.tenantId, next.id)}`;
    await queueEmail(tx, {
      eventId: tier.event_id, to: next.email, category: "operational",
      subject: `A place opened up: ${tier.title}`,
      body: `Hi ${next.name},\n\nA ${tier.name} ticket for ${tier.title} is being held for you. Claim it within ${ctx.cfg.offerMinutes} minutes:\n\n${link}\n\nAfter that it goes to the next person in line.`,
    });
  }
}

export async function expireOffer(ctx: Ctx, tx: Tx, waitlistId: string) {
  // Lock the tier before the waitlist row, the same order as everywhere else.
  const entry = await tx.one("SELECT tier_id FROM waitlist WHERE id = $1", [waitlistId]);
  if (!entry) return;
  await tx.q("SELECT id FROM ticket_tiers WHERE id = $1 FOR UPDATE", [entry.tier_id]);
  const expired = await tx.one(
    "UPDATE waitlist SET status = 'expired' WHERE id = $1 AND status = 'offered' AND offer_expires_at <= now() RETURNING id", [waitlistId]);
  if (expired) await releaseStock(ctx, tx, new Map([[entry.tier_id, 1]]), "reserved");
}
