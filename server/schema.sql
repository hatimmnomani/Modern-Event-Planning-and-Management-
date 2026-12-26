-- Lanyard database schema (PostgreSQL 16+; also runs on the embedded PGlite engine).
-- Conventions
--   * Every organiser-owned table leads its primary key with tenant_id and has FORCED row-level security.
--   * Money is an integer number of minor units (paise, cents).
--   * Future events and sessions store wall-clock time plus an IANA zone; *_at columns are derived UTC instants.

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_user') THEN
    CREATE ROLE app_user NOLOGIN NOSUPERUSER NOBYPASSRLS;
  END IF;
  -- Hosted databases do not give you a superuser. Since PostgreSQL 16, creating a role no longer
  -- lets its creator switch to it, so that has to be granted.
  IF NOT pg_has_role(current_user, 'app_user', 'SET') THEN
    EXECUTE format('GRANT app_user TO %I WITH SET TRUE', current_user);
  END IF;
END $$;

-- ───────────── Platform tables (no tenant data beyond routing) ─────────────
CREATE TABLE tenants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  email text NOT NULL,
  name text NOT NULL,
  password_hash text NOT NULL,
  role text NOT NULL CHECK (role IN ('owner','staff')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX users_email ON users (lower(email));
CREATE INDEX users_tenant ON users (tenant_id);
CREATE TABLE user_sessions (
  token_hash text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL
);
-- Public projection of published events: lets visitors browse and resolve a slug
-- without ever opening another organiser's rows.
CREATE TABLE event_directory (
  slug text PRIMARY KEY,
  tenant_id uuid NOT NULL,
  event_id uuid NOT NULL UNIQUE,
  status text NOT NULL,
  listed boolean NOT NULL,
  title text NOT NULL,
  summary text NOT NULL,
  category text NOT NULL,
  format text NOT NULL,
  city text NOT NULL,
  theme text NOT NULL,
  timezone text NOT NULL,
  starts_local timestamp NOT NULL,
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  organiser text NOT NULL,
  currency text NOT NULL,
  from_minor bigint
);
CREATE INDEX event_directory_browse ON event_directory (starts_at) WHERE listed AND status = 'published';
-- Transactional outbox: jobs are written in the same transaction as the change that needs them.
CREATE TABLE outbox_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  type text NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}',
  dedupe_key text UNIQUE,
  run_at timestamptz NOT NULL DEFAULT now(),
  locked_until timestamptz,
  attempts int NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','done','dead')),
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX outbox_ready ON outbox_jobs (run_at) WHERE status = 'queued';
CREATE TABLE processed_webhooks (
  provider text NOT NULL,
  event_id text NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (provider, event_id)
);

-- ───────────── Tenant tables ─────────────
CREATE TABLE tenant_profiles (
  tenant_id uuid PRIMARY KEY REFERENCES tenants(id),
  legal_name text NOT NULL DEFAULT '',
  tax_id text NOT NULL DEFAULT '',
  address text NOT NULL DEFAULT '',
  invoice_prefix text NOT NULL DEFAULT 'EVT'
);
CREATE TABLE events (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  slug text NOT NULL,
  title text NOT NULL,
  summary text NOT NULL DEFAULT '',
  description text NOT NULL DEFAULT '',
  category text NOT NULL DEFAULT 'Conference',
  format text NOT NULL DEFAULT 'in_person' CHECK (format IN ('in_person','online','hybrid')),
  venue text NOT NULL DEFAULT '',
  address text NOT NULL DEFAULT '',
  city text NOT NULL DEFAULT '',
  online_url text NOT NULL DEFAULT '',
  theme text NOT NULL DEFAULT 'cobalt',
  timezone text NOT NULL,
  starts_local timestamp NOT NULL,
  ends_local timestamp NOT NULL,
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  currency text NOT NULL DEFAULT 'INR' CHECK (currency ~ '^[A-Z]{3}$'),
  tax_percent numeric(5,2) NOT NULL DEFAULT 0 CHECK (tax_percent BETWEEN 0 AND 60),
  contact_email text NOT NULL,
  listed boolean NOT NULL DEFAULT true,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published','cancelled')),
  published_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  CHECK (ends_at > starts_at)
);
CREATE TABLE ticket_tiers (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  event_id uuid NOT NULL,
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  price_minor bigint NOT NULL CHECK (price_minor >= 0),
  capacity int NOT NULL CHECK (capacity >= 0),
  reserved_qty int NOT NULL DEFAULT 0 CHECK (reserved_qty >= 0),
  sold_qty int NOT NULL DEFAULT 0 CHECK (sold_qty >= 0),
  max_per_order int NOT NULL DEFAULT 10 CHECK (max_per_order BETWEEN 1 AND 50),
  sales_end_at timestamptz,
  hidden boolean NOT NULL DEFAULT false,
  position int NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, event_id) REFERENCES events (tenant_id, id),
  -- The database itself refuses to oversell, whatever the application does.
  CONSTRAINT no_oversell CHECK (sold_qty + reserved_qty <= capacity)
);
CREATE INDEX tiers_event ON ticket_tiers (tenant_id, event_id, position);
CREATE TABLE questions (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  event_id uuid NOT NULL,
  label text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('text','select','checkbox')),
  options jsonb NOT NULL DEFAULT '[]',
  required boolean NOT NULL DEFAULT false,
  tier_ids jsonb NOT NULL DEFAULT '[]', -- empty: ask every attendee
  position int NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, event_id) REFERENCES events (tenant_id, id)
);
CREATE INDEX questions_event ON questions (tenant_id, event_id);
CREATE TABLE promo_codes (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  event_id uuid NOT NULL,
  code text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('percent','fixed')),
  amount bigint NOT NULL CHECK (amount > 0),
  max_uses int NOT NULL CHECK (max_uses > 0),
  used int NOT NULL DEFAULT 0 CHECK (used >= 0 AND used <= max_uses),
  active boolean NOT NULL DEFAULT true,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, event_id, code),
  FOREIGN KEY (tenant_id, event_id) REFERENCES events (tenant_id, id),
  CHECK (kind <> 'percent' OR amount <= 100)
);
CREATE TABLE orders (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  event_id uuid NOT NULL,
  reference text NOT NULL,
  idempotency_key text NOT NULL,
  request_hash text NOT NULL,
  status text NOT NULL CHECK (status IN ('pending','paid','expired','refunded','refund_required')),
  buyer_name text NOT NULL,
  buyer_email text NOT NULL,
  company text NOT NULL DEFAULT '',
  buyer_tax_id text NOT NULL DEFAULT '',
  currency text NOT NULL,
  subtotal_minor bigint NOT NULL,
  discount_minor bigint NOT NULL DEFAULT 0,
  total_minor bigint NOT NULL,
  tax_percent numeric(5,2) NOT NULL,
  refunded_minor bigint NOT NULL DEFAULT 0,
  promo_id uuid,
  payment_ref text,
  marketing_opt_in boolean NOT NULL DEFAULT false,
  hold_expires_at timestamptz,
  paid_at timestamptz,
  erased_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, idempotency_key),
  UNIQUE (tenant_id, reference),
  FOREIGN KEY (tenant_id, event_id) REFERENCES events (tenant_id, id),
  CHECK (total_minor = subtotal_minor - discount_minor AND total_minor >= 0),
  CHECK (refunded_minor BETWEEN 0 AND total_minor)
);
CREATE INDEX orders_event ON orders (tenant_id, event_id, status, created_at);
CREATE TABLE tickets (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  event_id uuid NOT NULL,
  order_id uuid NOT NULL,
  tier_id uuid NOT NULL,
  code text NOT NULL,
  status text NOT NULL CHECK (status IN ('pending','valid','cancelled','void')),
  attendee_name text NOT NULL,
  attendee_email text NOT NULL,
  answers jsonb NOT NULL DEFAULT '{}',
  paid_minor bigint NOT NULL,
  checked_in_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, code),
  FOREIGN KEY (tenant_id, order_id) REFERENCES orders (tenant_id, id),
  FOREIGN KEY (tenant_id, tier_id) REFERENCES ticket_tiers (tenant_id, id)
);
CREATE INDEX tickets_event ON tickets (tenant_id, event_id, status);
CREATE INDEX tickets_order ON tickets (tenant_id, order_id);
CREATE TABLE checkins (
  tenant_id uuid NOT NULL,
  nonce text NOT NULL, -- generated on the scanning device; makes re-sent batches harmless
  event_id uuid NOT NULL,
  ticket_id uuid,
  result text NOT NULL CHECK (result IN ('ok','duplicate','invalid','cancelled')),
  device text NOT NULL DEFAULT '',
  scanned_at timestamptz NOT NULL,
  synced_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, nonce)
);
CREATE INDEX checkins_event ON checkins (tenant_id, event_id, scanned_at DESC);
CREATE TABLE sessions (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  event_id uuid NOT NULL,
  title text NOT NULL,
  description text NOT NULL DEFAULT '',
  speaker text NOT NULL DEFAULT '',
  track text NOT NULL DEFAULT 'Main',
  room text NOT NULL DEFAULT '',
  starts_local timestamp NOT NULL,
  ends_local timestamp NOT NULL,
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  capacity int CHECK (capacity IS NULL OR capacity > 0),
  booked int NOT NULL DEFAULT 0 CHECK (booked >= 0 AND (capacity IS NULL OR booked <= capacity)),
  status text NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled','cancelled')),
  sequence int NOT NULL DEFAULT 0, -- RFC 5545 SEQUENCE, raised on every change
  change_note text NOT NULL DEFAULT '',
  changed_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, event_id) REFERENCES events (tenant_id, id),
  CHECK (ends_at > starts_at)
);
CREATE INDEX sessions_event ON sessions (tenant_id, event_id, starts_at);
CREATE TABLE bookmarks (
  tenant_id uuid NOT NULL,
  ticket_id uuid NOT NULL,
  session_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, ticket_id, session_id),
  FOREIGN KEY (tenant_id, ticket_id) REFERENCES tickets (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, session_id) REFERENCES sessions (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX bookmarks_session ON bookmarks (tenant_id, session_id);
CREATE TABLE waitlist (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  event_id uuid NOT NULL,
  tier_id uuid NOT NULL,
  name text NOT NULL,
  email text NOT NULL,
  status text NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting','offered','claimed','expired','left')),
  offer_expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, tier_id) REFERENCES ticket_tiers (tenant_id, id)
);
CREATE INDEX waitlist_fifo ON waitlist (tenant_id, tier_id, created_at) WHERE status = 'waiting';
CREATE UNIQUE INDEX waitlist_once ON waitlist (tenant_id, tier_id, lower(email)) WHERE status IN ('waiting','offered');
CREATE TABLE announcements (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  event_id uuid NOT NULL,
  subject text NOT NULL,
  body text NOT NULL,
  category text NOT NULL CHECK (category IN ('operational','marketing')),
  tier_id uuid,
  recipients int NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, event_id) REFERENCES events (tenant_id, id)
);
CREATE INDEX announcements_event ON announcements (tenant_id, event_id, created_at DESC);
CREATE TABLE messages (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  event_id uuid,
  order_id uuid,
  dedupe text,
  recipient text NOT NULL,
  subject text NOT NULL,
  body text NOT NULL,
  category text NOT NULL CHECK (category IN ('operational','marketing')),
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','sent','demo','skipped')),
  created_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, dedupe)
);
CREATE INDEX messages_recent ON messages (tenant_id, created_at DESC);
CREATE TABLE consents (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL,
  purpose text NOT NULL,
  granted boolean NOT NULL,
  notice_version text NOT NULL,
  at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX consents_order ON consents (tenant_id, order_id);
CREATE TABLE invoice_counters (
  tenant_id uuid NOT NULL,
  series text NOT NULL,
  last_no int NOT NULL,
  PRIMARY KEY (tenant_id, series)
);
CREATE TABLE invoices (
  tenant_id uuid NOT NULL,
  number text NOT NULL,
  order_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('invoice','credit_note')),
  net_minor bigint NOT NULL,
  tax_minor bigint NOT NULL,
  total_minor bigint NOT NULL,
  issued_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, number),
  CHECK (total_minor = net_minor + tax_minor)
);
CREATE INDEX invoices_order ON invoices (tenant_id, order_id);
CREATE TABLE audit_log (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  actor text NOT NULL,
  action text NOT NULL,
  subject text NOT NULL,
  at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX audit_recent ON audit_log (tenant_id, at DESC);

ALTER TABLE outbox_jobs ALTER COLUMN tenant_id SET DEFAULT NULLIF(current_setting('app.tenant_id', true), '')::uuid;
ALTER TABLE event_directory ALTER COLUMN tenant_id SET DEFAULT NULLIF(current_setting('app.tenant_id', true), '')::uuid;

-- ───────────── Isolation ─────────────
GRANT USAGE ON SCHEMA public TO app_user;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO app_user;
REVOKE UPDATE, DELETE ON audit_log, invoices FROM app_user; -- append-only

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['tenant_profiles','events','ticket_tiers','questions','promo_codes','orders','tickets',
    'checkins','sessions','bookmarks','waitlist','announcements','messages','consents','invoice_counters','invoices','audit_log']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    -- New rows take the current organiser automatically, so no query has to spell it out.
    EXECUTE format($d$ALTER TABLE %I ALTER COLUMN tenant_id
      SET DEFAULT NULLIF(current_setting('app.tenant_id', true), '')::uuid$d$, t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I
      USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
      WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)$p$, t);
  END LOOP;
END $$;
