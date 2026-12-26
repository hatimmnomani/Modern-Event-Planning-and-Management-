import type { Ctx } from "./context.ts";
import type { Row } from "./db.ts";
import { hmac, sha256 } from "./lib.ts";
import { createOrganiser } from "./modules/auth.ts";
import { queueEmail } from "./modules/comms.ts";
import { createEvent, createTier, publishEvent, syncDirectory } from "./modules/events.ts";
import { addSession } from "./modules/schedule.ts";

/** Invented sample data, so every screen has something on it the first time the app opens. */
export const DEMO_LOGIN = { email: "demo@lanyard.test", password: "demo-password" };

const FIRST = ["Aarav", "Diya", "Kabir", "Meera", "Rohan", "Sara", "Vikram", "Zoya", "Neel", "Priya", "Imran", "Tara", "Dev", "Leela", "Omar", "Nisha"];
const LAST = ["Shah", "Iyer", "Khan", "Patel", "Rao", "Fernandes", "Gupta", "Menon", "Das", "Kapoor"];

export async function seedIfEmpty(ctx: Ctx, worker: { drain(): Promise<number> }) {
  if ((await ctx.db.platform((tx) => tx.one("SELECT 1 FROM users LIMIT 1")))) return false;
  const { tenantId } = await createOrganiser(ctx, { organiser: "Riverside Events", name: "Demo Organiser", ...DEMO_LOGIN });
  const owner = { email: DEMO_LOGIN.email };
  const day = (n: number) => new Date(Date.now() + n * 86400_000).toISOString().slice(0, 10);
  const tier = (name: string, description: string, priceMinor: number, capacity: number, maxPerOrder = 10) => ({ name, description, priceMinor, capacity, maxPerOrder, hidden: false });

  await ctx.db.tenant(tenantId, async (tx) => {
    await tx.q("UPDATE tenant_profiles SET address = '14 Sample Road, Pune 411001'");

    // Conference: two tracks, paid tiers, questions, codes, sales history.
    const d = day(38);
    const conf = await createEvent(tx, {
      title: "Product & People Summit", summary: "One day on building teams and products that last.",
      description: "Talks and workshops for people leads and product leads, with long breaks so you can actually talk to people.\n\nYour ticket covers every session, lunch and the evening reception.",
      category: "Conference", format: "in_person", venue: "Riverside Convention Centre", address: "14 Sample Road", city: "Pune", theme: "cobalt",
      timezone: "Asia/Kolkata", startsLocal: `${d}T09:00`, endsLocal: `${d}T18:30`, currency: "INR", taxPercent: 18,
    }, owner);
    const general = await createTier(tx, conf, tier("General", "All sessions, lunch and reception", 250000, 220));
    const student = await createTier(tx, conf, tier("Student", "Bring a valid student ID", 80000, 40, 2));
    const vip = await createTier(tx, conf, tier("VIP", "Front-row seats and the speakers' dinner", 750000, 20, 4));
    await tx.q("INSERT INTO questions (event_id, label, kind, options, required, tier_ids, position) VALUES ($1,'Dietary needs','select',$2::jsonb,false,'[]',0), ($1,'College or university','text','[]',true,$3::jsonb,1)",
      [conf.id, JSON.stringify(["None", "Vegetarian", "Vegan", "Jain", "Halal", "Gluten-free"]), JSON.stringify([student.id])]);
    await tx.q("INSERT INTO promo_codes (event_id, code, kind, amount, max_uses) VALUES ($1,'WELCOME10','percent',10,100), ($1,'ALUMNI500','fixed',50000,25)", [conf.id]);
    await publishEvent(tx, conf, owner.email);
    const programme: [string, string, string, string, string, string, number | null][] = [
      ["09:30", "10:15", "Opening: what lasting teams do differently", "Anita Rao", "Main stage", "Hall A", null],
      ["10:30", "11:15", "Hiring for the second year, not the first week", "Marcus Lee", "People", "Hall A", null],
      ["10:30", "11:15", "Roadmaps without dates", "Farah Siddiqui", "Product", "Hall B", null],
      ["11:30", "12:30", "Workshop: running a useful one-to-one", "Joan Pinto", "People", "Studio 1", 24],
      ["11:30", "12:15", "Reading usage data without fooling yourself", "Sanjay Kulkarni", "Product", "Hall B", null],
      ["13:30", "14:15", "Pay transparency in practice", "Helen Osei", "People", "Hall A", null],
      ["13:30", "14:15", "When to delete a feature", "Ravi Menon", "Product", "Hall B", null],
      ["14:30", "15:30", "Workshop: customer interviews", "Farah Siddiqui", "Product", "Studio 1", 24],
      ["14:30", "15:15", "Managing former peers", "Marcus Lee", "People", "Hall A", null],
      ["16:00", "17:00", "Panel: the first ten hires", "Anita Rao", "Main stage", "Hall A", null],
      ["17:00", "18:30", "Evening reception", "", "Main stage", "Riverside Terrace", null],
    ];
    const sessions: Row[] = [];
    for (const [from, to, title, speaker, track, room, capacity] of programme)
      sessions.push(await addSession(tx, conf, { title, speaker, track, room, startsLocal: `${d}T${from}`, endsLocal: `${d}T${to}`, capacity, description: "" }));

    // Fixed pseudo-random picks keep the sample identical on every machine.
    let n = 0;
    const pick = (max: number) => parseInt(sha256(`seed${n++}`).slice(0, 8), 16) % max;
    for (let i = 0; i < 74; i++) {
      const t = [general, general, general, student, vip, general][pick(6)]!;
      if (t === vip && i % 3) continue;
      const qty = t === general ? 1 + pick(3) : 1;
      const name = `${FIRST[pick(16)]} ${LAST[pick(10)]}`, mail = `${name.toLowerCase().replace(" ", ".")}${i}@example.com`;
      const paidAt = new Date(Date.now() - (20 - Math.floor(i / 4)) * 86400_000 - pick(36000) * 1000).toISOString();
      const o = (await tx.one(
        `INSERT INTO orders (event_id, reference, idempotency_key, request_hash, status, buyer_name, buyer_email, currency, subtotal_minor, total_minor, tax_percent, payment_ref, marketing_opt_in, paid_at, created_at)
         VALUES ($1,$2,$3,'seed','paid',$4,$5,'INR',$6,$6,18,'demo_seed',$7,$8,$8) RETURNING id`,
        [conf.id, `DEMO${String(i).padStart(4, "0")}`, `seed-order-${i}`, name, mail, t.price_minor * qty, pick(3) === 0, paidAt]))!;
      for (let k = 0; k < qty; k++) {
        const ticket = (await tx.one(
          `INSERT INTO tickets (event_id, order_id, tier_id, code, status, attendee_name, attendee_email, answers, paid_minor) VALUES ($1,$2,$3,$4,'valid',$5,$6,$7::jsonb,$8) RETURNING id`,
          [conf.id, o.id, t.id, hmac(ctx.cfg.secret, `seed-ticket-${i}-${k}`).slice(0, 32), k ? `${FIRST[pick(16)]} ${LAST[pick(10)]}` : name, mail, "{}", t.price_minor]))!;
        for (const s of new Set([sessions[pick(11)]!, sessions[pick(11)]!, sessions[pick(11)]!]))
          if (await tx.one("UPDATE sessions SET booked = booked + 1 WHERE id = $1 AND (capacity IS NULL OR booked < capacity) RETURNING id", [s.id]))
            await tx.q("INSERT INTO bookmarks (ticket_id, session_id) VALUES ($1,$2)", [ticket.id, s.id]);
      }
      await tx.q("UPDATE ticket_tiers SET sold_qty = sold_qty + $2 WHERE id = $1", [t.id, qty]);
    }

    // Free online event.
    const m = day(12);
    const meet = await createEvent(tx, {
      title: "Accessible Forms: a working session", summary: "Bring a form you own. Leave with a better one.", category: "Workshop", format: "online",
      description: "A free two-hour online session. We review real forms together and fix the most common barriers.", onlineUrl: "https://example.com/meeting-room",
      theme: "fern", timezone: "Asia/Kolkata", startsLocal: `${m}T18:00`, endsLocal: `${m}T20:00`, currency: "INR",
    }, owner);
    await createTier(tx, meet, tier("Free place", "The joining link appears on your ticket", 0, 60, 4));
    await publishEvent(tx, meet, owner.email);

    // Sold-out show, to demonstrate the waitlist.
    const c = day(20);
    const gig = await createEvent(tx, {
      title: "Monsoon Strings, Live", summary: "An evening of new chamber music.", category: "Concert", format: "in_person", venue: "Old Mill Theatre", address: "3 Mill Lane", city: "Mumbai",
      description: "Four new pieces for string quartet, followed by a conversation with the players.", theme: "plum", timezone: "Asia/Kolkata", startsLocal: `${c}T19:30`, endsLocal: `${c}T21:30`, currency: "INR", taxPercent: 18,
    }, owner);
    const seat = await createTier(tx, gig, tier("Seat", "Unreserved seating", 60000, 2, 2));
    await publishEvent(tx, gig, owner.email);
    const g = (await tx.one(
      `INSERT INTO orders (event_id, reference, idempotency_key, request_hash, status, buyer_name, buyer_email, currency, subtotal_minor, total_minor, tax_percent, payment_ref, paid_at)
       VALUES ($1,'DEMOGIG1','seed-gig','seed','paid','Tara Menon','tara.menon@example.com','INR',120000,120000,18,'demo_seed',now()) RETURNING id`, [gig.id]))!;
    for (const [k, name] of ["Tara Menon", "Dev Menon"].entries())
      await tx.q("INSERT INTO tickets (event_id, order_id, tier_id, code, status, attendee_name, attendee_email, paid_minor) VALUES ($1,$2,$3,$4,'valid',$5,'tara.menon@example.com',60000)",
        [gig.id, g.id, seat.id, hmac(ctx.cfg.secret, `seed-gig-${k}`).slice(0, 32), name]);
    await tx.q("UPDATE ticket_tiers SET sold_qty = 2 WHERE id = $1", [seat.id]);
    await tx.q("INSERT INTO waitlist (event_id, tier_id, name, email) VALUES ($1,$2,'Omar Khan','omar.khan@example.com')", [gig.id, seat.id]);
    await tx.q("INSERT INTO waitlist (event_id, tier_id, name, email) VALUES ($1,$2,'Leela Das','leela.das@example.com')", [gig.id, seat.id]);
    for (const e of [conf, meet, gig]) await syncDirectory(tx, e.id);
    await queueEmail(tx, { to: DEMO_LOGIN.email, subject: "Welcome to the demo mailbox", category: "operational", body: "No email leaves this computer in demo mode. Everything the platform would have sent appears here instead." });
  });
  await worker.drain();
  return true;
}
