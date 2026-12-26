import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import cookie from "@fastify/cookie";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import fastifyStatic from "@fastify/static";
import Fastify from "fastify";
import type { Config } from "./config.ts";
import type { Ctx } from "./context.ts";
import { openDb } from "./db.ts";
import { AppError, bus } from "./lib.ts";
import { authRoutes, findUser } from "./modules/auth.ts";
import { checkinRoutes } from "./modules/checkin.ts";
import { commsRoutes, fanOut, remind } from "./modules/comms.ts";
import { eventRoutes } from "./modules/events.ts";
import { expireOffer } from "./modules/inventory.ts";
import { expireOrder, orderRoutes, refundTickets } from "./modules/orders.ts";
import { paymentRoutes } from "./modules/payments.ts";
import { reportRoutes } from "./modules/reports.ts";
import { scheduleRoutes } from "./modules/schedule.ts";
import { createWorker } from "./outbox.ts";

export async function buildApp(cfg: Config) {
  const db = await openDb(cfg);
  const ctx: Ctx = {
    cfg, db,
    async requireUser(req, role) {
      const user = await findUser(ctx, req);
      if (!user) throw new AppError(401, "signed_out", "Sign in to continue.");
      if (role === "owner" && user.role !== "owner") throw new AppError(403, "forbidden", "Your account can only check people in.");
      return user;
    },
  };
  const app = Fastify({ bodyLimit: 1024 * 1024, trustProxy: process.env.TRUST_PROXY === "on", logger: false });

  await app.register(cookie);
  await app.register(helmet, {
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'self'"], scriptSrc: ["'self'"], styleSrc: ["'self'", "'unsafe-inline'"], imgSrc: ["'self'", "data:"], fontSrc: ["'self'", "data:"],
        connectSrc: ["'self'"], workerSrc: ["'self'"], objectSrc: ["'none'"], baseUri: ["'none'"], formAction: ["'self'"], frameAncestors: ["'none'"],
      },
    },
    hsts: cfg.secureCookies,
    referrerPolicy: { policy: "same-origin" }, // private ticket links must not leak to other sites
  });
  if (cfg.rateLimit) await app.register(rateLimit, { max: 600, timeWindow: "1 minute" });

  // Cookies are SameSite=Lax; refusing foreign origins on writes as well closes cross-site request forgery.
  app.addHook("onRequest", async (req) => {
    const origin = req.headers.origin;
    if (req.method === "GET" || req.method === "HEAD" || !origin) return;
    if (!URL.canParse(origin) || new URL(origin).host !== req.headers.host) throw new AppError(403, "bad_origin", "This request came from another site.");
  });
  app.addHook("onSend", async (req, reply) => {
    if (req.url.startsWith("/api/") && !reply.hasHeader("cache-control")) reply.header("cache-control", "no-store");
  });

  app.setErrorHandler((err: any, req, reply) => {
    if (err instanceof AppError) return reply.code(err.status).send({ error: err.code, message: err.message, ...((err.details as object) ?? {}) });
    if (err.code === "22007" || err.code === "22008") return reply.code(400).send({ error: "invalid", message: "That date does not exist." });
    if (err.code === "55P03") return reply.code(503).send({ error: "busy", message: "The system is busy. Try again in a moment." });
    if (err.statusCode === 429) return reply.code(429).send({ error: "slow_down", message: "Too many attempts. Wait a minute and try again." });
    if (err.statusCode && err.statusCode < 500) return reply.code(err.statusCode).send({ error: "bad_request", message: "The request could not be read." });
    // Details go to the server log only; the visitor gets nothing about the internals.
    console.error(`${req.method} ${req.routeOptions.url}:`, err);
    return reply.code(500).send({ error: "server_error", message: "Something went wrong on our side. Nothing was changed." });
  });

  app.get("/api/health", async () => { await db.platform((tx) => tx.q("SELECT 1")); return { ok: true, database: db.kind }; });
  for (const routes of [authRoutes, eventRoutes, orderRoutes, paymentRoutes, scheduleRoutes, checkinRoutes, commsRoutes, reportRoutes]) routes(app, ctx);

  const dist = fileURLToPath(new URL("../web/dist", import.meta.url));
  if (existsSync(dist)) await app.register(fastifyStatic, { root: dist, setHeaders: (res, path) => { res.header("cache-control", path.includes("/assets/") || path.includes("\\assets\\") ? "public, max-age=31536000, immutable" : "no-cache"); } });
  app.setNotFoundHandler((req, reply) => {
    if (req.method === "GET" && !req.url.startsWith("/api/") && existsSync(dist)) return reply.header("cache-control", "no-cache").sendFile("index.html");
    return reply.code(404).send({ error: "not_found", message: "Not found" });
  });

  const worker = createWorker(db, cfg, {
    expire_order: (tx, p) => expireOrder(ctx, tx, p.orderId),
    expire_offer: (tx, p) => expireOffer(ctx, tx, p.waitlistId),
    refund_order: (tx, p) => refundTickets(ctx, tx, p.orderId, null, "system", "The organiser has cancelled this event. We're sorry for the change of plan."),
    fan_out: (tx, p) => fanOut(ctx, tx, p),
    remind: (tx, p) => remind(ctx, tx, p),
  });
  app.addHook("preClose", async () => { bus.emit("shutdown"); });
  app.addHook("onClose", async () => { await worker.stop(); await db.close(); });
  return { app, ctx, worker };
}
