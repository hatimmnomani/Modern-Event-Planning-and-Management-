# Lanyard: backend system and key features

Dec 26, 2026 · @Hatim Nomani

Lanyard is a working event platform covering registration, ticketing, scheduling, check-in and messaging. Payments are simulated and email stays in a demo mailbox until a mail server is connected. “Lanyard” is a working name.

## What is built

Every must-have and should-have feature in the project’s [review of existing systems](https://claude.ai/artifact/9DMdk1vH9DWkVZXhb1YVPh) is working, plus offline check-in. The blueprint describes a production service, so some of its parts were left as design.

| Area | Working in the app | In the blueprint, not built |
| --- | --- | --- |
| Registration | Guest checkout, questions by ticket type, promo codes, first-come waitlist | Approval-only tickets, timed entry |
| Ticketing | Timed holds, QR tickets, name changes, full and partial refunds, invoices and credit notes | Real payment gateways, wallet passes, seat maps, organiser payouts |
| Scheduling | Tracks, rooms, clash prevention, CSV import, personal schedules, calendar files, live changes | Recurring series, two-way Google Calendar sync |
| Check-in | Camera, typed or USB scanning, offline use, desk calculator | Badge printing, network proxy between gates, native apps |
| Communication | Automatic emails, announcements, consent rules, quiet hours | WhatsApp, SMS, push notifications |
| Scale | Tested on one server | Virtual waiting room, several servers |

## Backend architecture

The backend is a modular monolith: one server process and one database, with a separate module for each business area.

![Diagram: Every request reaches the data through one organiser-scoped transaction (backend architecture)](images/chart-e25ee368ea7b4e55.png)

+ Attendee pages · Browse, register, pay, tickets, schedule · No account: a signed private link opens an order
+ Organiser studio · Events, orders, schedule, messages, check-in · Check-in keeps its own list and works offline
+ JSON requests and live updates
+ One Node.js server, split into modules · Checks every request: input rules, sign-in, role, rate limit, same-site origin
  + Accounts
  + Events
  + Ticket stock
  + Orders
  + Payments
  + Schedule
  + Check-in
  + Messages
+ Organiser-scoped transaction (highlighted) · Restricted database role, organiser set for this transaction only
+ Background worker · Emails, expiries, reminders
+ PostgreSQL, or the built-in PGlite engine · 23 tables. Row-level security on all 17 that hold organiser data. The job queue is a table here too.
+ Attendee pages → One Node.js server, split into modules
+ Organiser studio → One Node.js server, split into modules
+ One Node.js server, split into modules → Organiser-scoped transaction
+ Organiser-scoped transaction → PostgreSQL, or the built-in PGlite engine
+ Background worker → One Node.js server, split into modules
+ Background worker → Organiser-scoped transaction

Modules never receive a raw database connection. They get a transaction that is already limited to one organiser, so no query can run outside that limit by mistake. The worker runs in the same process and uses the same scoped transactions.

## Technology choices

| Part | Choice | Reason | Blueprint |
| --- | --- | --- | --- |
| Language | TypeScript on Node.js 22.18 or newer | One language for server and browser. Node runs the server’s TypeScript directly, with no build step | Same |
| Web framework | Fastify 5 | Request handling and security plugins without a second framework on top | NestJS on Fastify |
| Database | PostgreSQL 16 or newer | Transactions, row locks and row-level security carry the hardest guarantees | Same |
| Demo database | PGlite, PostgreSQL built into the app | Anyone can run the project without installing a database. The SQL is identical | Not covered |
| Background jobs | A table in the same database | A job is saved with the change that needs it, so neither can be lost alone | Same |
| Live updates | Server-sent events | Updates flow one way, over ordinary HTTP | Same |
| Web app | React with plain CSS | Accessible components written for this app | React, Tailwind, shadcn/ui |

NestJS was left out because its structure pays off with several teams. Here, eight route modules and one shared context do the same job with less code.

## Data model

The database enforces the rules that matter most, so a mistake in the application code cannot break them.

| Group | Tables | Rule the database enforces |
| --- | --- | --- |
| Accounts | tenants, users, user\_sessions, tenant\_profiles | One account per email. Session tokens are stored only as hashes |
| Events | events, event\_directory, questions, promo\_codes | A promo code cannot be used more than its limit |
| Stock and sales | ticket\_tiers, orders, tickets, waitlist | Sold plus held tickets can never exceed capacity |
| Money records | invoices, invoice\_counters, processed\_webhooks | Invoices cannot be edited or deleted. Each payment notice counts once |
| Programme | sessions, bookmarks | Saved places cannot exceed a session’s capacity |
| Door | checkins | Each scan is recorded once, even if sent twice |
| Messages | announcements, messages, consents, outbox\_jobs | One copy of each automatic email |
| Accountability | audit\_log | Entries can be added but not changed |

### Keeping organisers apart

Each organiser’s rows carry an organiser ID, and PostgreSQL row-level security hides every other organiser’s rows. Each transaction switches to a restricted role and sets the organiser before running anything else. If no organiser is set, those tables read as empty.

The users table and the public event directory sit outside this protection, because sign-in and browsing happen before the organiser is known. The directory holds only what public pages already show.

### Money and time

- Amounts are whole numbers of paise or cents, so nothing is lost to rounding. Discounts are split across tickets to match the exact total.
- Prices include tax. The tax share is calculated from the total for the invoice.
- Events store the local time and the time zone name, such as 10:00 in Asia/Kolkata. The exact instant is worked out from both.
- A time that a clock change skips is refused. Where clocks go back and a time happens twice, the database’s standard-time reading is used.

## API and security

The API has 57 endpoints in three groups: public pages, private order links, and the signed-in studio.

| Group | Example | Who can use it |
| --- | --- | --- |
| Public | `POST /api/public/events/{slug}/orders` | Anyone, with a rate limit |
| Order link | `GET /api/orders/{token}` | Whoever holds the signed link |
| Studio | `PATCH /api/events/{id}` | Owners of that organisation |
| Door | `POST /api/events/{id}/checkins` | Owners and check-in staff |
| Payment notice | `POST /api/webhooks/payments` | A sender with a valid signature |

| Threat | Control |
| --- | --- |
| Reading another organiser’s data | Row-level security. Another organiser’s record answers “not found” |
| Stolen password database | scrypt hashes with a separate salt for each user |
| Forged tickets | 32-character random codes, checked against the database |
| Altered ticket links | A signature over the link’s contents |
| Fake or repeated payment notices | Signature, 5-minute age limit, amount check, and a once-only record |
| Requests from other websites | Same-site cookies and an origin check on every change |
| Injected scripts | A content security policy that allows only the app’s own scripts |
| Formulas hidden in names | Exported spreadsheet cells are made safe |
| Leaked internals | Unexpected errors return a general message. Details stay in the server log |

Anyone who holds an order link can use that order, as with a paper ticket. The confirmation email says so.

## Registration and ticketing

Guests register with a name and an email, and never need an account. Extra questions appear only for the ticket types they belong to.

![Diagram: A place is either paid for or offered to the next person (life of a ticket order)](images/chart-945bc9960060c692.png)

+ Checkout · Name, email and any questions for that ticket
+ Held for 10 minutes · Counted against capacity · Free tickets skip this
+ Tickets issued (highlighted) · QR code, email, invoice saved in one transaction
+ Hold expires · Place and promo code are given back
+ Refunded · QR code stops working, credit note issued
+ Place is free again · Waitlist first, in order · Then back on public sale
+ Checkout → Held for 10 minutes
+ Held for 10 minutes → Tickets issued: paid
+ Held for 10 minutes → Hold expires: not paid in time
+ Tickets issued → Refunded: cancelled
+ Hold expires → Place is free again
+ Refunded → Place is free again
+ Place is free again → Checkout: offer lasts 2 hours

### How overselling is prevented

One database statement checks what is left and takes the tickets together. There is no gap between checking and taking for another buyer to use:

```sql
UPDATE ticket_tiers SET reserved_qty = reserved_qty + $2
WHERE id = $1 AND capacity - sold_qty - reserved_qty >= $2
RETURNING id
```

If no row comes back, the tickets have sold out. A table constraint repeats the rule as a second barrier.

### Difficult cases

- **Double click or lost connection:** each checkout carries a unique key, so a repeated request returns the first order.
- **Payment after the hold ends:** the order is honoured if places remain. Otherwise it is marked for refund and shown to the organiser.
- **Returned ticket:** the waitlist offer is made in the same transaction that frees the place, so nobody else can take it first.
- **Change of attendee:** a new QR code is made and the old one stops working.
- **Cancelled event:** every paid order is refunded by a background job. The organiser must type the event’s name first.

## Scheduling

Organisers cannot double-book a room or a speaker. Attendees can save overlapping sessions, and the app warns them.

- A CSV import adds the whole programme or none of it, and names the row with the problem.
- Moving a session updates open pages at once and emails everyone who saved it.
- Moving the event moves its sessions by the same amount.
- Calendar files follow RFC 5545, with a rising sequence number so calendar apps recognise changes.

## Check-in

The door screen decides from a list saved on the device, so it keeps working without a connection.

1. The device downloads names, ticket types and hashed codes while online.
2. A scan shows green, amber or red at once and joins a queue on the device.
3. The queue is sent when the connection returns. Each scan has its own ID, so sending it twice changes nothing.
4. The server makes the final decision, and the earliest scan in each batch wins.

Two offline devices cannot see each other’s scans, so both could admit one ticket. The duplicate shows up when they reconnect.

The desk calculator uses the Erlang C queueing formula to estimate how many check-in desks keep the average wait under a target.

## Communication

The app sends confirmations, a reminder 24 hours before, schedule changes, waitlist offers and refund notices automatically.

| Rule | Event updates | Marketing |
| --- | --- | --- |
| Who receives it | Everyone with a ticket | Only people who opted in |
| Limit | None | One a day for each person |
| Quiet hours | None | Held from 10 p.m. to 8 a.m. at the venue |
| Check | Sales wording is flagged before sending | Opt-out link in every email |

From the ticket page, attendees can download their data, change their marketing choice, and erase their details once their tickets are no longer in use. Each consent choice is recorded with its date and notice version.

## Test results

All automated tests passed on 26 December 2026. No real users have tested the app yet.

| Test | What it covers | Result |
| --- | --- | --- |
| Backend | 35 tests, run on PostgreSQL 16 and on the built-in database | All passed on both |
| Overselling | 200 buyers at once for 25 places | Exactly 25 sold |
| Organiser isolation | 200 parallel requests from two organisers | No data crossed over |
| Browser journeys | 12 journeys on phone and desktop sizes, including offline check-in | All passed |
| Accessibility | axe-core against WCAG 2.2 A and AA rules, on 21 screens | No violations found |
| Known vulnerabilities | npm audit of the libraries the server uses | None found |

Automated checks find only some accessibility problems, so testing with a keyboard and a screen reader is still needed.

### Flash sale

The load test sold 500 places while buyers arrived at a fixed rate. Each buyer also opened the event page once.

| Buyers a second | Duration | Places held | Errors | Checkout, median | Checkout, 95th percentile |
| --- | --- | --- | --- | --- | --- |
| 150 | 15 s | 500 of 500 | 0 | 3 ms | 6 ms |
| 400 | 10 s | 500 of 500 | 0 | 5 ms | 327 ms |

At 400 buyers a second the slowest checkouts pass the blueprint’s 300 ms target, so one server is near its limit there. The app, database and test ran together on one four-core machine with no network delay. Real hosting will give different figures.

## Running and hosting it

The app needs only Node.js 24 to run on a laptop. Unzip it, then double-click `start.bat` on Windows or run `sh start.sh` on Mac or Linux. Sample events and a demo organiser are created at first start, and the README has the login and a five-step demonstration.

To host it, set these values:

| Setting | Value |
| --- | --- |
| `DATABASE_URL` | A PostgreSQL 16 or newer database |
| `HOST` | `0.0.0.0` |
| `PUBLIC_URL` | The site’s https address |
| `APP_SECRET` | At least 32 random characters, kept the same between restarts |
| `TRUST_PROXY` | `on` |
| `SMTP_URL` | A mail server, when real email is wanted |

The tests also pass with a database login that is not an administrator, which is what hosted databases usually provide. No hosting service has been tried yet. On a service that sleeps when idle, reminders and expired holds wait until the next visit wakes it.

## Limits to know about

- **Payments are simulated.** A real gateway needs an adapter that checks the provider’s signature and passes on the payment. Refunds would also need a call to the provider.
- **One server only.** Live updates travel inside a single process. A second server would need a shared message channel.
- **Tax is basic.** Invoices show one tax rate. They do not split Indian GST into its parts or apply exemptions, so an accountant should review them before real use.
- **Privacy tools are a start.** Waitlist entries are not covered by download or erasure, and nothing is deleted automatically after an event.
- **Accounts are simple.** There is no password reset, email verification or two-step sign-in.
