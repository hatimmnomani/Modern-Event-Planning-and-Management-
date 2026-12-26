import { createHash, createHmac, randomBytes, randomInt, scrypt, timingSafeEqual } from "node:crypto";
import { EventEmitter } from "node:events";

/** An error the person can act on. Anything else becomes a generic 500. */
export class AppError extends Error {
  status: number;
  code: string;
  details?: unknown;
  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}
export const notFound = (what: string) => new AppError(404, "not_found", `${what} not found`);

export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
export const hmac = (key: string, data: string | Buffer) => createHmac("sha256", key).update(data).digest("hex");
export function safeEqual(a: string, b: string) {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
export const randomToken = () => randomBytes(32).toString("base64url");

// No o, 0, 1, i or l: codes can be read aloud or typed at the door.
const UNAMBIGUOUS = "abcdefghjkmnpqrstuvwxyz23456789";
export const randomCode = (length: number) =>
  Array.from({ length }, () => UNAMBIGUOUS[randomInt(UNAMBIGUOUS.length)]).join("");

const derive = (password: string, salt: Buffer) =>
  new Promise<Buffer>((ok, fail) =>
    scrypt(password, salt, 32, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }, (e, k) => (e ? fail(e) : ok(k))));
export async function hashPassword(password: string) {
  const salt = randomBytes(16);
  return `${salt.toString("hex")}:${(await derive(password, salt)).toString("hex")}`;
}
export async function verifyPassword(password: string, stored: string) {
  const [salt, key] = stored.split(":");
  return timingSafeEqual(await derive(password, Buffer.from(salt!, "hex")), Buffer.from(key!, "hex"));
}

/**
 * Signed links let guests open their tickets with no account. The link names the organiser and the
 * record, and an HMAC over both plus the purpose stops anyone from altering it.
 */
type Purpose = "order" | "offer";
const bytes = (uuid: string) => Buffer.from(uuid.replaceAll("-", ""), "hex");
const uuid = (b: Buffer) => b.toString("hex").replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
const sign = (secret: string, purpose: Purpose, body: Buffer) =>
  createHmac("sha256", secret).update(purpose).update(body).digest().subarray(0, 24);
export function makeLink(secret: string, purpose: Purpose, tenantId: string, id: string) {
  const body = Buffer.concat([bytes(tenantId), bytes(id)]);
  return Buffer.concat([body, sign(secret, purpose, body)]).toString("base64url");
}
export function readLink(secret: string, purpose: Purpose, token: string) {
  const raw = Buffer.from(token, "base64url");
  const body = raw.subarray(0, 32);
  if (raw.length !== 56 || !timingSafeEqual(raw.subarray(32), sign(secret, purpose, body)))
    throw new AppError(404, "bad_link", "This link is not valid. Open the most recent link in your email.");
  return { tenantId: uuid(body.subarray(0, 16)), id: uuid(body.subarray(16)) };
}

/** Live updates inside this process. Several servers would need Redis or LISTEN/NOTIFY here. */
export const bus = new EventEmitter().setMaxListeners(0);
export type LiveChannel = `event:${string}` | `staff:${string}`;
export const publish = (channel: LiveChannel, type: string, data: unknown = {}) => bus.emit(channel, { type, data });

export function money(minor: number, currency: string) {
  const digits = new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits ?? 2;
  return new Intl.NumberFormat(currency === "INR" ? "en-IN" : "en", { style: "currency", currency }).format(minor / 10 ** digits);
}
export const formatLocal = (local: string, zone: string) =>
  `${new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "UTC" }).format(new Date(`${local}Z`))} (${zone})`;

/** Splits a discount across tickets so the parts always add up to the exact total. */
export function allocate(prices: number[], discount: number): number[] {
  const total = prices.reduce((a, b) => a + b, 0);
  let left = discount, base = total;
  return prices.map((p) => {
    const cut = base === 0 ? 0 : Math.round((left * p) / base);
    left -= cut;
    base -= p;
    return p - cut;
  });
}
/** Prices include tax, so tax is carved out of the total rather than added at the end. */
export function splitTax(total: number, percent: number) {
  const tax = Math.round((total * percent) / (100 + percent));
  return { net: total - tax, tax };
}
/** Indian financial year label, April to March: 26-27. */
export function financialYear(d: Date) {
  const y = d.getUTCMonth() >= 3 ? d.getUTCFullYear() : d.getUTCFullYear() - 1;
  return `${String(y % 100).padStart(2, "0")}-${String((y + 1) % 100).padStart(2, "0")}`;
}
/** Stops spreadsheet programs from running an attendee's name as a formula. */
export const csvCell = (v: unknown) => {
  let s = String(v ?? "");
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
};
