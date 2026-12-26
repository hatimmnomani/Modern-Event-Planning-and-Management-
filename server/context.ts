import type { FastifyRequest } from "fastify";
import { z } from "zod";
import type { Config } from "./config.ts";
import type { Db, Tx } from "./db.ts";
import { AppError } from "./lib.ts";

export interface User { id: string; tenantId: string; role: "owner" | "staff"; name: string; email: string; organiser: string }
export interface Ctx {
  cfg: Config;
  db: Db;
  requireUser(req: FastifyRequest, role?: "owner"): Promise<User>;
}

export function parse<S extends z.ZodType>(schema: S, data: unknown): z.output<S> {
  const r = schema.safeParse(data);
  if (r.success) return r.data;
  const fields: Record<string, string> = {};
  for (const issue of r.error.issues) fields[issue.path.join(".")] ??= issue.message;
  throw new AppError(400, "invalid", "Check the highlighted fields.", { fields });
}

export const text = (max: number) => z.string().trim().max(max, `Keep this under ${max} characters`);
export const required = (max: number, message = "This is required") => text(max).min(1, message);
export const email = z.string().trim().toLowerCase().max(200).pipe(z.email("Enter a valid email address"));
export const id = z.uuid();
export const wallClock = z.string().regex(/^\d{4}-\d\d-\d\dT\d\d:\d\d$/, "Choose a date and time");
export const idParams = z.object({ id });

/** Turns wall-clock time in a zone into an instant, refusing times that a clock change skips. */
export async function toInstant(tx: Tx, local: string, zone: string, field: string): Promise<string> {
  const r = await tx.one(
    `SELECT $1::timestamp AT TIME ZONE $2 AS at,
            (($1::timestamp AT TIME ZONE $2) AT TIME ZONE $2) = $1::timestamp AS real`, [local, zone]);
  if (!r!.real) {
    const message = "Clocks go forward at that moment, so this time does not exist. Choose another.";
    throw new AppError(400, "invalid", message, { fields: { [field]: message } });
  }
  return r!.at;
}

export const audit = (tx: Tx, actor: string, action: string, subject: string) =>
  tx.q("INSERT INTO audit_log (actor, action, subject) VALUES ($1, $2, $3)", [actor, action, subject]);
