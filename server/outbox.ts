import nodemailer from "nodemailer";
import type { Config } from "./config.ts";
import type { Db, Row, Tx } from "./db.ts";
import { bus } from "./lib.ts";

export type JobType = "send_message" | "expire_order" | "expire_offer" | "fan_out" | "remind" | "refund_order";
export type JobHandler = (tx: Tx, payload: Row) => Promise<void>;

/** Queues work in the caller's transaction: both commit, or neither does. */
export async function enqueue(tx: Tx, type: JobType, payload: Row, opts: { runAt?: string | Date; dedupe?: string } = {}) {
  const runAt = opts.runAt ? new Date(opts.runAt) : null;
  await tx.q(
    `INSERT INTO outbox_jobs (type, payload, run_at, dedupe_key) VALUES ($1, $2::jsonb, COALESCE($3::timestamptz, now()), $4)
     ON CONFLICT (dedupe_key) DO NOTHING`,
    [type, JSON.stringify(payload), runAt?.toISOString() ?? null, opts.dedupe ?? null],
  );
  if (!runAt || runAt.getTime() <= Date.now()) tx.afterCommit(() => bus.emit("job"));
}

const MAX_ATTEMPTS = 8;

export function createWorker(db: Db, cfg: Config, handlers: Record<Exclude<JobType, "send_message">, JobHandler>) {
  const smtp = cfg.smtpUrl ? nodemailer.createTransport(cfg.smtpUrl) : null;

  const claim = () =>
    db.platform((tx) =>
      tx.q(
        `UPDATE outbox_jobs SET locked_until = now() + interval '60 seconds', attempts = attempts + 1
         WHERE id IN (SELECT id FROM outbox_jobs
                      WHERE status = 'queued' AND run_at <= now() AND (locked_until IS NULL OR locked_until < now())
                      ORDER BY run_at LIMIT 20 FOR NO KEY UPDATE SKIP LOCKED)
         RETURNING id, tenant_id, type, payload, attempts`,
      ));
  const finish = (tx: Tx, id: string) => tx.q("UPDATE outbox_jobs SET status = 'done', locked_until = NULL WHERE id = $1", [id]);

  /** Mail goes out between two short transactions, so a slow mail server never holds a database lock. */
  async function sendMessage(job: Row) {
    const m = await db.tenant(job.tenant_id, (tx) =>
      tx.one("SELECT * FROM messages WHERE id = $1 AND status = 'queued'", [job.payload.messageId]));
    if (m && smtp) await smtp.sendMail({ from: cfg.mailFrom, to: m.recipient, subject: m.subject, text: m.body, messageId: `<${m.id}@lanyard>` });
    await db.tenant(job.tenant_id, async (tx) => {
      if (m) await tx.q("UPDATE messages SET status = $2, sent_at = now() WHERE id = $1", [m.id, smtp ? "sent" : "demo"]);
      await finish(tx, job.id);
    });
  }

  async function run(job: Row) {
    try {
      if (job.type === "send_message") return await sendMessage(job);
      // The job's effect and its "done" mark commit together, so a crash cannot apply it twice.
      await db.tenant(job.tenant_id, async (tx) => {
        await handlers[job.type as keyof typeof handlers](tx, job.payload);
        await finish(tx, job.id);
      });
    } catch (err) {
      const dead = job.attempts >= MAX_ATTEMPTS;
      console.error(`Job ${job.type} ${job.id} failed (attempt ${job.attempts}${dead ? ", giving up" : ""}):`, (err as Error).message);
      await db.platform((tx) =>
        tx.q(
          `UPDATE outbox_jobs SET status = $2, last_error = $3, locked_until = NULL,
             run_at = now() + make_interval(secs => LEAST(3600, 5 * power(2, attempts))) WHERE id = $1`,
          [job.id, dead ? "dead" : "queued", String((err as Error).message).slice(0, 500)],
        ));
    }
  }

  /** Runs every job that is due. Returns how many ran. */
  async function drain() {
    let count = 0;
    for (;;) {
      const jobs = await claim();
      if (!jobs.length) return count;
      for (const job of jobs) await run(job);
      count += jobs.length;
    }
  }

  let timer: NodeJS.Timeout | undefined, active: Promise<unknown> | null = null, again = false, stopped = false;
  const kick = () => {
    if (stopped) return;
    if (active) return void (again = true);
    active = drain()
      .catch((err) => console.error("Worker pass failed:", err.message))
      .finally(() => { active = null; if (again) { again = false; kick(); } });
  };
  return {
    drain,
    start() { bus.on("job", kick); timer = setInterval(kick, 5000); kick(); },
    async stop() { stopped = true; clearInterval(timer); bus.off("job", kick); await active; },
  };
}
