import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { audit, email, id, parse, required, text, type Ctx, type User } from "../context.ts";
import { AppError, hashPassword, notFound, randomToken, sha256, verifyPassword } from "../lib.ts";
import { isUniqueViolation, type Tx } from "../db.ts";

const COOKIE = "lanyard_session";
const DAYS = 14;
const password = z.string().min(10, "Use at least 10 characters").max(200);

export async function findUser(ctx: Pick<Ctx, "db">, req: FastifyRequest): Promise<User | null> {
  const token = req.cookies[COOKIE];
  if (!token) return null;
  const row = await ctx.db.platform((tx) => tx.one(
    `SELECT u.id, u.tenant_id AS "tenantId", u.role, u.name, u.email, t.name AS organiser FROM user_sessions s
     JOIN users u ON u.id = s.user_id JOIN tenants t ON t.id = u.tenant_id WHERE s.token_hash = $1 AND s.expires_at > now()`, [sha256(token)]));
  return (row as User) ?? null;
}

export async function createOrganiser(ctx: Pick<Ctx, "db">, o: { organiser: string; name: string; email: string; password: string }) {
  const hash = await hashPassword(o.password);
  const ids = await ctx.db.platform(async (tx) => {
    const t = await tx.one("INSERT INTO tenants (name) VALUES ($1) RETURNING id", [o.organiser]);
    const u = await tx.one("INSERT INTO users (tenant_id, email, name, password_hash, role) VALUES ($1,$2,$3,$4,'owner') RETURNING id", [t!.id, o.email, o.name, hash]);
    return { tenantId: t!.id as string, userId: u!.id as string };
  });
  await ctx.db.tenant(ids.tenantId, (tx) => tx.q("INSERT INTO tenant_profiles (legal_name) VALUES ($1)", [o.organiser]));
  return ids;
}

export function authRoutes(app: FastifyInstance, ctx: Ctx) {
  const slow = { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } };
  const signIn = async (tx: Tx, reply: FastifyReply, userId: string) => {
    const token = randomToken();
    await tx.q("DELETE FROM user_sessions WHERE expires_at < now()");
    await tx.q("INSERT INTO user_sessions (token_hash, user_id, expires_at) VALUES ($1, $2, now() + make_interval(days => $3))", [sha256(token), userId, DAYS]);
    reply.setCookie(COOKIE, token, { httpOnly: true, sameSite: "lax", secure: ctx.cfg.secureCookies, path: "/", maxAge: DAYS * 86400 });
  };
  let decoy: Promise<string> | undefined;

  app.post("/api/auth/signup", slow, async (req, reply) => {
    const b = parse(z.object({ organiser: required(120), name: required(120), email, password }), req.body);
    try {
      const { userId } = await createOrganiser(ctx, b);
      await ctx.db.platform((tx) => signIn(tx, reply, userId));
    } catch (err) {
      if (isUniqueViolation(err)) throw new AppError(409, "email_taken", "An account with that email already exists. Sign in instead.");
      throw err;
    }
    return reply.code(201).send({ ok: true });
  });

  app.post("/api/auth/login", slow, async (req, reply) => {
    const b = parse(z.object({ email, password: z.string().max(200) }), req.body);
    const user = await ctx.db.platform((tx) => tx.one("SELECT id, password_hash FROM users WHERE lower(email) = $1", [b.email]));
    // Unknown addresses take as long as wrong passwords, so timing does not reveal who has an account.
    const ok = await verifyPassword(b.password, user?.password_hash ?? (await (decoy ??= hashPassword(randomToken()))));
    if (!user || !ok) throw new AppError(401, "bad_login", "That email and password do not match.");
    await ctx.db.platform((tx) => signIn(tx, reply, user.id));
    return { ok: true };
  });

  app.post("/api/auth/logout", async (req, reply) => {
    const token = req.cookies[COOKIE];
    if (token) await ctx.db.platform((tx) => tx.q("DELETE FROM user_sessions WHERE token_hash = $1", [sha256(token)]));
    reply.clearCookie(COOKIE, { path: "/" });
    return { ok: true };
  });

  app.get("/api/auth/me", async (req) => ({ user: await findUser(ctx, req) }));

  // ── Organisation settings and team ──
  app.get("/api/organisation", async (req) => {
    const user = await ctx.requireUser(req, "owner");
    return ctx.db.tenant(user.tenantId, async (tx) => ({
      profile: await tx.one("SELECT t.name, p.legal_name, p.tax_id, p.address, p.invoice_prefix FROM tenant_profiles p JOIN tenants t ON t.id = p.tenant_id"),
      // users is a platform table without row-level security, so the filter here is what scopes it.
      team: await tx.q("SELECT id, name, email, role FROM users WHERE tenant_id = $1 ORDER BY created_at", [user.tenantId]),
      audit: await tx.q("SELECT actor, action, subject, at FROM audit_log ORDER BY at DESC LIMIT 30"),
    }));
  });

  app.patch("/api/organisation", async (req) => {
    const user = await ctx.requireUser(req, "owner");
    const b = parse(z.object({
      name: required(120), legalName: text(200), taxId: text(30), address: text(400),
      invoicePrefix: z.string().trim().toUpperCase().regex(/^[A-Z0-9]{2,6}$/, "Use 2 to 6 letters or digits"),
    }), req.body);
    await ctx.db.tenant(user.tenantId, async (tx) => {
      await tx.q("UPDATE tenants SET name = $2 WHERE id = $1", [user.tenantId, b.name]);
      await tx.q("UPDATE event_directory SET organiser = $2 WHERE tenant_id = $1", [user.tenantId, b.name]);
      await tx.q("UPDATE tenant_profiles SET legal_name = $1, tax_id = $2, address = $3, invoice_prefix = $4", [b.legalName, b.taxId, b.address, b.invoicePrefix]);
      await audit(tx, user.email, "organisation.updated", b.name);
    });
    return { ok: true };
  });

  app.post("/api/organisation/team", async (req, reply) => {
    const user = await ctx.requireUser(req, "owner");
    const b = parse(z.object({ name: required(120), email, password, role: z.enum(["owner", "staff"]) }), req.body);
    const hash = await hashPassword(b.password);
    try {
      await ctx.db.tenant(user.tenantId, async (tx) => {
        await tx.q("INSERT INTO users (tenant_id, email, name, password_hash, role) VALUES ($1,$2,$3,$4,$5)", [user.tenantId, b.email, b.name, hash, b.role]);
        await audit(tx, user.email, "team.added", `${b.email} (${b.role})`);
      });
    } catch (err) {
      if (isUniqueViolation(err)) throw new AppError(409, "email_taken", "That email already has an account.");
      throw err;
    }
    return reply.code(201).send({ ok: true });
  });

  app.delete("/api/organisation/team/:id", async (req) => {
    const user = await ctx.requireUser(req, "owner");
    const target = parse(z.object({ id }), req.params).id;
    if (target === user.id) throw new AppError(409, "self", "You cannot remove yourself.");
    await ctx.db.tenant(user.tenantId, async (tx) => {
      const gone = await tx.one("DELETE FROM users WHERE id = $1 AND tenant_id = $2 RETURNING email", [target, user.tenantId]);
      if (!gone) throw notFound("Team member");
      await audit(tx, user.email, "team.removed", gone.email);
    });
    return { ok: true };
  });
}
