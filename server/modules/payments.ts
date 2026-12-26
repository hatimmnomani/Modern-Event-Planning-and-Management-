import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { id, parse, text, type Ctx } from "../context.ts";
import { AppError, hmac, notFound, randomCode, safeEqual } from "../lib.ts";
import { confirmOrder, withOrder } from "./orders.ts";

/**
 * Payment confirmation has one entrance: a signed webhook. The demo gateway stands in for Stripe or
 * Razorpay and calls that same entrance, so replacing it means writing one adapter that verifies the
 * provider's signature and maps its payload to PaymentEvent.
 */
const PaymentEvent = z.object({
  id: text(100), type: z.enum(["payment.captured", "payment.failed"]),
  tenantId: id, orderId: id, paymentRef: text(100), amountMinor: z.number().int(), currency: z.string().length(3),
});

export const webhookKey = (ctx: Ctx) => hmac(ctx.cfg.secret, "webhook-signing-key");
const TOLERANCE_MS = 5 * 60_000;

export function signWebhook(ctx: Ctx, raw: string, at = Date.now()) {
  return `t=${at},v1=${hmac(webhookKey(ctx), `${at}.${raw}`)}`;
}

export function paymentRoutes(app: FastifyInstance, ctx: Ctx) {
  // This scope keeps the body as raw bytes: parsing JSON first could change what was signed.
  app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser("application/json", { parseAs: "buffer" }, (_req, body, done) => done(null, body));

    scope.post("/api/webhooks/payments", { config: { rateLimit: false } }, async (req) => {
      const raw = req.body as Buffer;
      const [, at, given] = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(String(req.headers["x-signature"] ?? "")) ?? [];
      if (!at || !given || !safeEqual(given, hmac(webhookKey(ctx), Buffer.concat([Buffer.from(`${at}.`), raw]))))
        throw new AppError(401, "bad_signature", "Signature check failed.");
      if (Math.abs(Date.now() - Number(at)) > TOLERANCE_MS) throw new AppError(401, "stale", "This webhook is too old.");
      const e = parse(PaymentEvent, JSON.parse(raw.toString("utf8")));
      return ctx.db.tenant(e.tenantId, async (tx) => {
        // Recording the event and acting on it commit together. A redelivery finds the row and stops.
        const fresh = await tx.one("INSERT INTO processed_webhooks (provider, event_id) VALUES ('demo', $1) ON CONFLICT DO NOTHING RETURNING event_id", [e.id]);
        if (!fresh) return { received: true, duplicate: true };
        if (e.type === "payment.failed") return { received: true };
        const o = await tx.one("SELECT total_minor, currency FROM orders WHERE id = $1", [e.orderId]);
        if (!o) throw notFound("Order");
        if (o.total_minor !== e.amountMinor || o.currency !== e.currency) throw new AppError(422, "amount_mismatch", "The amount paid does not match the order.");
        const order = await confirmOrder(ctx, tx, e.orderId, e.paymentRef);
        return { received: true, status: order.status };
      });
    });
  });

  app.post("/api/orders/:token/demo-pay", async (req) => {
    if (!ctx.cfg.demoPayments) throw notFound("Demo payments");
    const token = parse(z.object({ token: text(200) }), req.params).token;
    const { outcome } = parse(z.object({ outcome: z.enum(["success", "failure"]) }), req.body);
    const o = await withOrder(ctx, token, async (tx, oid) => ({ tenantId: tx.tenantId, ...(await tx.one("SELECT * FROM orders WHERE id = $1", [oid])) })) as any;
    if (!o.id) throw notFound("Order");
    if (o.status !== "pending" || new Date(o.hold_expires_at) <= new Date()) throw new AppError(409, "not_payable", "The hold on these tickets has ended. Start again to get new ones.");
    const raw = JSON.stringify({
      id: `demo_${randomUUID()}`, type: outcome === "success" ? "payment.captured" : "payment.failed",
      tenantId: o.tenantId, orderId: o.id, paymentRef: `demo_${randomCode(12)}`, amountMinor: o.total_minor, currency: o.currency,
    });
    const res = await app.inject({ method: "POST", url: "/api/webhooks/payments", headers: { "content-type": "application/json", "x-signature": signWebhook(ctx, raw) }, payload: raw });
    if (res.statusCode !== 200) throw new AppError(502, "payment_error", "The payment could not be confirmed. You have not been charged.");
    if (outcome === "failure") throw new AppError(402, "declined", "The payment was declined. Your tickets are still held, so you can try again.");
    return { status: res.json().status };
  });
}
