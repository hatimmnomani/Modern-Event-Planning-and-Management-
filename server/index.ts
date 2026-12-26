import { buildApp } from "./app.ts";
import { loadConfig } from "./config.ts";
import { DEMO_LOGIN, seedIfEmpty } from "./seed.ts";

const cfg = loadConfig();
const { app, ctx, worker } = await buildApp(cfg);
const seeded = process.env.SEED === "off" ? false : await seedIfEmpty(ctx, worker);
worker.start();
await app.listen({ port: cfg.port, host: cfg.host });

console.log(`\n  Lanyard is running at ${cfg.publicUrl}`);
console.log(`  Database: ${ctx.db.kind === "embedded" ? `built in, stored in ${cfg.dataDir}` : "PostgreSQL"}`);
console.log(`  Email: ${cfg.smtpUrl ? "sent by SMTP" : "demo mode, shown in the studio under Mailbox"}`);
if (seeded) console.log(`\n  Demo organiser: ${DEMO_LOGIN.email} / ${DEMO_LOGIN.password}`);
console.log("\n  Press Ctrl+C to stop.\n");

for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, async () => { await app.close(); process.exit(0); });
