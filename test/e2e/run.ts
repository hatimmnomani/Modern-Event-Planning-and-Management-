/** Drives the real app in a real browser. Start with: npm run build && npm run test:e2e */
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import AxeBuilder from "@axe-core/playwright";
import { chromium, type BrowserContext, type Page } from "playwright";
import { buildApp } from "../../server/app.ts";
import { loadConfig } from "../../server/config.ts";
import { DEMO_LOGIN, seedIfEmpty } from "../../server/seed.ts";

const PORT = 3111, URL_ = `http://localhost:${PORT}`, SHOTS = process.env.SHOTS;
if (SHOTS) mkdirSync(SHOTS, { recursive: true });
const { app, ctx, worker } = await buildApp(loadConfig({ port: PORT, dataDir: null, databaseUrl: null, publicUrl: URL_, rateLimit: false }));
await seedIfEmpty(ctx, worker);
worker.start();
await app.listen({ port: PORT, host: "localhost" });
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || undefined });

let failed = 0;
const problems: string[] = [];
const watch = (p: Page) => { p.on("pageerror", (e) => problems.push(`${p.url()}: ${e.message}`)); p.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource|ERR_INTERNET/.test(m.text())) problems.push(m.text()); }); return p; };
const step = async (name: string, page: Page, fn: () => Promise<void>) => {
  try { await fn(); console.log(`ok    ${name}`); }
  catch (e) { failed++; console.log(`FAIL  ${name}\n      ${(e as Error).message.split("\n").slice(0, 6).join("\n      ")}`); if (SHOTS) await page.screenshot({ path: `${SHOTS}/fail-${failed}.png` }); }
};
const look = async (page: Page, name: string, full = false) => {
  await page.waitForTimeout(450);
  const { violations } = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
  const wide = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: full });
  assert.deepEqual(violations.map((v) => `${v.id}: ${v.nodes.slice(0, 3).map((n) => n.target).join(" | ")}`), [], `accessibility on ${name}`);
  assert.ok(wide <= 0, `${name} scrolls sideways by ${wide}px`);
};

const attendeeFlow = async (guest: Page) => {
  await step("guest browses and opens an event on a phone", guest, async () => {
    await guest.goto(URL_);
    await guest.getByRole("link", { name: "Product & People Summit" }).waitFor();
    await look(guest, "m-home");
    await guest.getByRole("link", { name: "Product & People Summit" }).click();
    await guest.getByRole("heading", { name: "Programme" }).waitFor();
    await look(guest, "m-event", true);
  });
  await step("guest sees field errors, keeps typed values, then reaches payment", guest, async () => {
    await guest.getByRole("button", { name: "More: Student" }).click();
    await guest.getByRole("button", { name: "Continue" }).click();
    await guest.getByLabel("Name", { exact: true }).fill("Asha Nair");
    await guest.getByLabel(/^Email/).first().fill("not-an-email");
    await guest.getByRole("button", { name: "Continue to payment" }).click();
    await guest.getByText("Enter a valid email address").waitFor();
    assert.equal(await guest.getByLabel("Name", { exact: true }).inputValue(), "Asha Nair");
    await look(guest, "m-checkout-error");
    await guest.getByLabel(/^Email/).first().fill("asha@example.com");
    await guest.getByRole("button", { name: "Continue to payment" }).click();
    await guest.getByText("This is required").waitFor();
    await guest.getByLabel("College or university").fill("Symbiosis");
    await guest.getByRole("button", { name: "Continue to payment" }).click();
    await guest.getByRole("heading", { name: "Pay for your tickets" }).waitFor();
    await look(guest, "m-pay");
  });
  await step("guest is declined, retries, and gets a QR ticket", guest, async () => {
    await guest.getByRole("button", { name: "Try a declined payment" }).click();
    await guest.getByText("The payment was declined").waitFor();
    await guest.getByRole("button", { name: /^Pay ₹800/ }).click();
    await guest.getByRole("img", { name: "Entry QR code for Asha Nair" }).waitFor();
    await look(guest, "m-ticket", true);
  });
  await step("guest saves two overlapping sessions and is warned", guest, async () => {
    await guest.getByRole("button", { name: "Save Hiring for the second year" }).click();
    await guest.getByRole("button", { name: "Save Roadmaps without dates" }).click();
    await guest.locator(".tag", { hasText: "Overlaps with Hiring for the second year" }).waitFor();
  });
};

const organiserFlow = async (org: Page, desk: BrowserContext) => {
  await step("organiser signs up and publishes an event in three steps", org, async () => {
    await org.goto(`${URL_}/signup`);
    await org.getByLabel("Organisation").fill("Test Collective");
    await org.getByLabel("Your name").fill("Noor");
    await org.getByLabel("Email").fill("noor@example.com");
    await org.getByLabel("Password").fill("a-long-password");
    await org.getByRole("button", { name: "Create account" }).click();
    await org.getByLabel("Event name").fill("Launch Night");
    await org.getByLabel("Starts").fill("2031-05-05T18:00");
    await org.getByLabel("Ends").fill("2031-05-05T21:00");
    await org.getByLabel("Venue").fill("The Shed");
    await look(org, "d-wizard");
    await org.getByRole("button", { name: "Save and add tickets" }).click();
    await org.getByLabel("Places").fill("1");
    await org.getByRole("button", { name: "Save ticket" }).click();
    await org.getByRole("button", { name: "Continue" }).click();
    await org.getByRole("button", { name: "Publish event" }).click();
    await org.getByLabel("Share your event page").waitFor();
  });
  await step("sold-out event offers its waitlist", org, async () => {
    const url = await org.getByLabel("Share your event page").inputValue();
    const p = watch(await desk.newPage());
    await p.goto(url);
    await p.getByRole("button", { name: "Continue" }).click();
    await p.getByLabel("Name", { exact: true }).fill("First Guest");
    await p.getByLabel("Email", { exact: true }).fill("first@example.com");
    await p.getByRole("button", { name: "Complete registration" }).click();
    await p.getByRole("img", { name: /Entry QR code/ }).waitFor();
    await p.goto(url);
    await p.getByRole("button", { name: "Join waitlist" }).click();
    await look(p, "d-waitlist");
    await p.getByLabel("Name").fill("Second Guest");
    await p.getByLabel("Email").fill("second@example.com");
    await p.getByRole("dialog").getByRole("button", { name: "Join waitlist" }).click();
    await p.getByText("You're on the waitlist").waitFor();
    await p.close();
  });
  await step("cancelling a ticket sends the offer, and the emailed link works", org, async () => {
    await org.getByRole("link", { name: "Orders" }).click();
    await org.getByRole("button", { name: /^Cancel order/ }).click();
    await org.getByRole("button", { name: "Cancel selected tickets" }).click();
    await org.getByText("The buyer has been emailed").waitFor();
    await org.getByRole("link", { name: "Mailbox" }).click();
    await org.getByRole("button", { name: /A place opened up/ }).click();
    const link = await org.getByRole("link", { name: /offer=/ }).getAttribute("href");
    const p = watch(await desk.newPage());
    await p.goto(link!);
    await p.getByRole("button", { name: "Complete registration" }).click();
    await p.getByRole("img", { name: "Entry QR code for Second Guest" }).waitFor();
    await p.close();
  });
};

const demoFlow = async (org: Page, context: BrowserContext, guest: Page) => {
  await step("demo organiser signs in and every studio page is accessible", org, async () => {
    await org.goto(`${URL_}/login`);
    await org.getByLabel("Email").fill(DEMO_LOGIN.email);
    await org.getByLabel("Password").fill(DEMO_LOGIN.password);
    await org.getByRole("button", { name: "Sign in" }).click();
    await org.getByRole("heading", { name: "My events" }).waitFor();
    await look(org, "d-events");
    await org.getByRole("link", { name: "Product & People Summit" }).click();
    await org.getByRole("heading", { name: "Tickets by day" }).waitFor();
    await look(org, "d-overview", true);
    for (const [tab, wait] of [["Tickets", "Promo codes"], ["Messages", "New message"], ["Details", "Cancel event"]] as const) {
      await org.getByRole("navigation", { name: "Event sections" }).getByRole("link", { name: tab, exact: true }).click();
      await org.getByRole("heading", { name: wait }).waitFor();
      await look(org, `d-${tab.toLowerCase()}`, true);
    }
    await org.getByRole("link", { name: "Orders" }).click();
    await org.getByText("Asha Nair").first().waitFor();
    await look(org, "d-orders");
    await org.getByRole("link", { name: "Organisation" }).click();
    await org.getByRole("heading", { name: "Recent activity" }).waitFor();
    await look(org, "d-organisation");
    await org.goBack();
  });
  await step("organiser is stopped from double-booking, then a room change reaches the guest live", org, async () => {
    await org.getByRole("link", { name: "Schedule" }).click();
    await org.getByRole("button", { name: "Edit Roadmaps without dates" }).click();
    const box = org.getByRole("dialog");
    await box.getByLabel("Room").fill("Hall A");
    await box.getByRole("button", { name: "Save session" }).click();
    await box.getByText("Already booked at this time").waitFor();
    await look(org, "d-clash");
    await box.getByLabel("Room").fill("Studio 2");
    await box.getByRole("button", { name: "Save session" }).click();
    await guest.getByText("Room changed from Hall B to Studio 2").waitFor({ timeout: 5000 });
    await org.getByRole("button", { name: "Show side by side" }).click();
    await look(org, "d-schedule");
  });
  await step("door keeps working offline, survives a reload, and syncs once", org, async () => {
    const code = (await guest.locator("code").first().textContent())!;
    await org.getByRole("link", { name: "Check-in" }).click();
    await org.getByText("At the door").waitFor();
    await org.waitForTimeout(800);
    await context.setOffline(true);
    await org.getByLabel("Ticket code").fill(code);
    await org.getByRole("button", { name: "Check in", exact: true }).click();
    await org.getByText("Welcome").waitFor();
    await org.getByText("1 waiting to send").waitFor();
    await look(org, "d-door-offline");
    await org.reload();
    await org.getByText("1 waiting to send").waitFor();
    await org.getByLabel("Ticket code").fill(code);
    await org.getByRole("button", { name: "Check in", exact: true }).click();
    await org.getByText("Already checked in").first().waitFor();
    await context.setOffline(false);
    await org.getByText("Online", { exact: true }).waitFor({ timeout: 8000 });
    await org.getByText("waiting to send").waitFor({ state: "detached", timeout: 8000 });
    await org.getByText("How many check-in desks do I need?").click();
    await org.waitForTimeout(600);
    await look(org, "d-door-online");
    const stats = await org.evaluate(async () => { const id = location.pathname.split("/")[3]; return (await fetch(`/api/events/${id}/checkin-stats`)).json(); });
    assert.equal(stats.arrived, 1);
    assert.deepEqual(stats.recent.map((r: any) => r.result), ["duplicate", "ok"]);
  });
  await step("a mistyped marketing message is caught", org, async () => {
    await org.getByRole("link", { name: "Messages" }).click();
    await org.getByLabel("Subject").fill("Special offer");
    await org.getByLabel("Message").fill("20% off next year");
    await org.getByRole("button", { name: "Send message" }).click();
    await org.getByText("This reads like marketing").waitFor();
  });
  await step("guest's invoice and the desktop event page look right", guest, async () => {
    await guest.getByRole("link", { name: "Receipt and invoice" }).click();
    await guest.getByRole("heading", { name: "Tax invoice" }).waitFor();
    await look(guest, "m-invoice", true);
    await org.goto(URL_);
    await org.getByRole("link", { name: "Product & People Summit" }).waitFor();
    await look(org, "d-home");
    await org.getByRole("link", { name: "Product & People Summit" }).click();
    await org.getByRole("heading", { name: "Programme" }).waitFor();
    await look(org, "d-event");
  });
};

const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });
const one = await browser.newContext({ viewport: { width: 1280, height: 860 } }), two = await browser.newContext({ viewport: { width: 1280, height: 860 } });
for (const c of [phone, one, two]) c.setDefaultTimeout(10_000);
const guest = watch(await phone.newPage()), newOrg = watch(await one.newPage()), demo = watch(await two.newPage());
await Promise.all([attendeeFlow(guest).then(() => demoFlow(demo, two, guest)), organiserFlow(newOrg, one)]);
if (problems.length) { failed++; console.log("FAIL  browser errors\n     ", [...new Set(problems)].join("\n      ")); }
await browser.close();
await app.close();
console.log(failed ? `\n${failed} failed` : "\nAll journeys passed");
process.exit(failed ? 1 : 0);
