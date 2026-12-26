import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

export interface Config {
  port: number;
  host: string;
  databaseUrl: string | null; // null: use the embedded database in dataDir
  dataDir: string | null; // null: keep everything in memory (tests)
  publicUrl: string;
  secret: string;
  smtpUrl: string | null;
  mailFrom: string;
  secureCookies: boolean;
  rateLimit: boolean;
  demoPayments: boolean;
  holdMinutes: number;
  offerMinutes: number;
}

/** Signing key for ticket links and webhooks. Generated once and kept beside the data. */
function loadSecret(dataDir: string | null): string {
  if (process.env.APP_SECRET) {
    if (process.env.APP_SECRET.length < 32) throw new Error("APP_SECRET must be at least 32 characters");
    return process.env.APP_SECRET;
  }
  if (!dataDir) return randomBytes(32).toString("hex");
  mkdirSync(dataDir, { recursive: true });
  const file = join(dataDir, "secret.key");
  if (!existsSync(file)) writeFileSync(file, randomBytes(32).toString("hex"), { mode: 0o600 });
  return readFileSync(file, "utf8").trim();
}

export function loadConfig(overrides: Partial<Config> = {}): Config {
  const env = process.env;
  const port = overrides.port ?? Number(env.PORT ?? 3000);
  const dataDir = overrides.dataDir !== undefined ? overrides.dataDir : resolve(env.DATA_DIR ?? "data");
  const publicUrl = (overrides.publicUrl ?? env.PUBLIC_URL ?? `http://localhost:${port}`).replace(/\/$/, "");
  return {
    port,
    host: env.HOST ?? "127.0.0.1",
    databaseUrl: env.DATABASE_URL ?? null,
    dataDir,
    publicUrl,
    secret: overrides.secret ?? loadSecret(dataDir),
    smtpUrl: env.SMTP_URL ?? null,
    mailFrom: env.MAIL_FROM ?? "Lanyard <tickets@example.com>",
    secureCookies: publicUrl.startsWith("https://"),
    rateLimit: env.RATE_LIMIT !== "off",
    demoPayments: env.DEMO_PAYMENTS !== "off",
    holdMinutes: Number(env.HOLD_MINUTES ?? 10),
    offerMinutes: Number(env.OFFER_MINUTES ?? 120),
    ...overrides,
  };
}
