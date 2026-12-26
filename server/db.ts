import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import pg from "pg";

export type Row = Record<string, any>;

/** One open transaction. Handlers never see a raw connection, so no query can run outside a tenant scope. */
export interface Tx {
  tenantId: string;
  q<T extends Row = Row>(sql: string, params?: unknown[]): Promise<T[]>;
  one<T extends Row = Row>(sql: string, params?: unknown[]): Promise<T | undefined>;
  /** Runs only once the transaction has committed: live updates, waking the worker. */
  afterCommit(fn: () => void): void;
}

export interface Db {
  kind: "postgres" | "embedded";
  /** Runs fn with row-level security scoped to one organiser. */
  tenant<T>(tenantId: string, fn: (tx: Tx) => Promise<T>): Promise<T>;
  /** Platform tables only. No tenant is set, so every tenant table reads as empty. */
  platform<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Wall-clock timestamps stay as text: converting them to a Date would apply this machine's zone.
const wallClock = (v: string) => v.replace(" ", "T").slice(0, 16);
const instant = (v: string) => new Date(v.replace(" ", "T").replace(/([+-]\d\d)$/, "$1:00")).toISOString();
const PARSERS: Record<number, (v: string) => any> = { 20: Number, 1700: Number, 1114: wallClock, 1184: instant };

type RunQuery = (sql: string, params?: unknown[]) => Promise<{ rows: Row[] }>;

async function runScoped<T>(run: RunQuery, tenantId: string | null, callbacks: (() => void)[], fn: (tx: Tx) => Promise<T>) {
  // Drop to the restricted role first: it cannot bypass row-level security.
  await run("SET LOCAL ROLE app_user");
  await run("SELECT set_config('app.tenant_id', $1, true), set_config('lock_timeout', '5s', true)", [tenantId ?? ""]);
  const tx: Tx = {
    tenantId: tenantId ?? "",
    q: async (sql, params) => (await run(sql, params)).rows as any,
    one: async (sql, params) => (await run(sql, params)).rows[0] as any,
    afterCommit: (cb) => callbacks.push(cb),
  };
  return fn(tx);
}

function makeDb(kind: Db["kind"], transact: <T>(fn: (run: RunQuery) => Promise<T>) => Promise<T>, close: () => Promise<void>): Db {
  const scoped = async <T>(tenantId: string | null, fn: (tx: Tx) => Promise<T>) => {
    const callbacks: (() => void)[] = [];
    const result = await transact((run) => runScoped(run, tenantId, callbacks, fn));
    for (const cb of callbacks) cb();
    return result;
  };
  return {
    kind,
    close,
    platform: (fn) => scoped(null, fn),
    tenant: (tenantId, fn) => {
      if (!UUID.test(tenantId)) throw new Error("A valid tenant id is required");
      return scoped(tenantId, fn);
    },
  };
}

const schema = () => readFileSync(new URL("./schema.sql", import.meta.url), "utf8");
const HAS_SCHEMA = "SELECT to_regclass('public.outbox_jobs') IS NOT NULL AS ready";

async function openPostgres(url: string): Promise<Db> {
  const pool = new pg.Pool({
    connectionString: url,
    max: Number(process.env.DB_POOL ?? 12),
    types: { getTypeParser: ((oid: number, format: any) => PARSERS[oid] ?? pg.types.getTypeParser(oid, format)) as any },
  });
  pool.on("error", (err) => console.error("Idle database connection failed:", err.message));
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(727274)"); // two servers starting together
    if (!(await client.query(HAS_SCHEMA)).rows[0].ready) await client.query(schema());
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
  return makeDb(
    "postgres",
    async (fn) => {
      const c = await pool.connect();
      let broken: Error | undefined;
      try {
        await c.query("BEGIN");
        const result = await fn((sql, params) => c.query(sql, params as any[]));
        await c.query("COMMIT");
        return result;
      } catch (err) {
        await c.query("ROLLBACK").catch((e) => (broken = e));
        throw err;
      } finally {
        c.release(broken);
      }
    },
    () => pool.end(),
  );
}

async function openEmbedded(dataDir: string | null): Promise<Db> {
  const lite = await PGlite.create({ dataDir: dataDir ? join(dataDir, "db") : undefined, parsers: PARSERS });
  if (!(await lite.query<Row>(HAS_SCHEMA)).rows[0]!.ready) {
    await lite.transaction(async (t) => { await t.exec(schema()); });
  }
  return makeDb(
    "embedded",
    (fn) => lite.transaction((t) => fn((sql, params) => t.query<Row>(sql, params as any[]))) as any,
    () => lite.close(),
  );
}

export const openDb = (o: { databaseUrl: string | null; dataDir: string | null }) =>
  o.databaseUrl ? openPostgres(o.databaseUrl) : openEmbedded(o.dataDir);

export const isUniqueViolation = (err: unknown) => (err as any)?.code === "23505";
