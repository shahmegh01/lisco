# P0 IMPLEMENTATION PLAN — Security, Database Migrations, Data Integrity & Real WhatsApp Pipeline

**Phase Goal:** Harden security, enforce exhibition-level access control, eliminate fake/simulated WhatsApp delivery, add non-destructive additive database migrations (SQLite + MySQL compatible), and protect enquiry data integrity (snapshots, idempotency, concurrency-safe IDs, duplicate detection).

---

## 1. Exact Files to Create / Modify

### New Files
- `server/migrations/index.js` — Idempotent, versioned migration runner (`schema_migrations` table) supporting both SQLite and MySQL, plus `rollbackLastMigration()` support.
- `server/migrations/001_p0_enterprise_integrity.js` — Non-destructive additive schema migration + backfill of historical `enquiry_products` snapshots and `roles` seed.
- `server/migrations/rollback_001.sql` — Documented rollback SQL for MySQL and backup-restore procedure for SQLite.
- `tests/p0_integrity.test.js` — Comprehensive P0 positive, negative, boundary, authorization, concurrency, and failure test suite.

### Modified Files
- `server/config.js` — Production JWT secret check, `whatsapp.webhookVerifyToken`, `whatsapp.appSecret`, `nodeEnv`.
- `server/db.js` — Add `transaction(fn)` helper (supporting both SQLite `BEGIN/COMMIT/ROLLBACK` and MySQL dedicated connection transactions), wire `runMigrations()` inside `initDb()`.
- `database/schema.sql` — Keep canonical MySQL 8.0+ schema synchronized with Migration `001`.
- `server/middleware/auth.js` — Validate active `authentication_sessions` (`jti` session ID not revoked/expired) in addition to `users.is_active`.
- `server/routes/auth.js` — Record `authentication_sessions` & `users.last_login_at` on login, add `POST /api/auth/logout`, remove fallback that exposed unassigned exhibitions to salespeople.
- `server/routes/exhibitions.js` — Enforce `start_date <= end_date`, support `country`, `hall_stall`, `cancelled` status, soft-delete/archival (`archived_at`), and salesperson-scoped `GET /api/exhibitions`.
- `server/routes/enquiries.js` — Enforce salesperson-to-exhibition assignment (`403` otherwise), reject `completed`/`cancelled`/`archived` exhibitions, validate `idempotency_key`, detect duplicates (`409` unless `confirm_duplicate: true`), wrap `enquiry_code` + `enquiry_products` snapshot insert in `db.transaction()`, record `customer_consents` & `activity_logs`.
- `server/utils/whatsapp.js` — Remove fake `setTimeout` delivery promotion; enforce template `approval_status === 'approved'` for automated sends; support `{{customer_name}}` + legacy `[Customer Name]` syntax; record explicit provider errors (`failed`) without losing the enquiry; add `retryWhatsAppLog()` preventing duplicate sends on already-delivered/sent logs; add webhook signature/status processor.
- `server/routes/whatsapp.js` — Replace simulation override endpoint with real `GET/POST /api/whatsapp/webhook` (Meta Cloud API verification + delivery status callbacks) and `POST /api/whatsapp/logs/:id/retry` (admin retry for failed messages), plus provider connection health check.
- `public/js/app.js` & `public/js/admin.js` — Pass `idempotency_key` on enquiry submission, handle duplicate confirmation (`409`), call `POST /api/auth/logout` on logout, remove `"Simulate Webhook"` buttons in Admin UI and replace with `"Retry Failed"` action + truthful error display.

---

## 2. Database Migration Plan (`001_p0_enterprise_integrity`)

All changes are **purely additive** (existing records preserved; zero column drops):
1. **New Tables:**
   - `schema_migrations (version PK, name, applied_at)`
   - `roles (id PK, name UNIQUE, description)` — seeded with `admin`, `salesperson`
   - `authentication_sessions (id PK, jti UNIQUE, user_id FK, ip_address, user_agent, expires_at, revoked_at, created_at)`
   - `customer_consents (id PK, enquiry_id FK, phone, consent_granted, consent_source, captured_by FK, captured_at)`
   - `activity_logs (id PK, actor_user_id FK, entity_type, entity_id, action, details_json, ip_address, created_at)`
2. **Additive Columns & Backfill:**
   - `exhibitions`: `country`, `hall_stall`, `archived_at` (and MySQL ENUM updated to include `'cancelled'`)
   - `users`: `last_login_at`, `updated_at`
   - `enquiries`: `whatsapp_number`, `city`, `state`, `country`, `pincode`, `field_sources`, `idempotency_key` (`UNIQUE`), `updated_at`
   - `enquiry_products`: `product_name`, `sku`, `unit_price`, `unit_label`, `category_name` — **backfilled** from current `products` & `categories` for existing rows so historical enquiries retain snapshots
   - `whatsapp_logs`: `retry_count`, `last_retry_at`, `updated_at`
3. **Indexes:** `idx_sessions_jti`, `idx_sessions_user`, `idx_enquiries_mobile_exh`, `idx_enquiries_idempotency`, `idx_activity_entity`.

---

## 3. API & Security Changes

- **Auth:** `POST /api/auth/login` creates `authentication_sessions` row with `jti` embedded in JWT and updates `users.last_login_at`. `POST /api/auth/logout` revokes `jti` in DB (`revoked_at`). `requireAuth` rejects revoked/expired sessions (`401`).
- **Exhibition Isolation:** Salespeople only see exhibitions in `exhibition_salespeople` (or `users.assigned_exhibition_id`). `POST /api/enquiries` verifies salesperson assignment (`403` if unassigned) and exhibition status (`active` only).
- **Enquiry Integrity:** `POST /api/enquiries` accepts optional `idempotency_key` (returns existing `200` on duplicate submission retry), checks duplicate mobile/email within the same exhibition (`409` with matching `enquiry_code` unless `confirm_duplicate: true`), and generates `ENQ-YYYY-XXXX` inside `db.transaction()`.
- **Real WhatsApp Behavior:** Removes fake `setTimeout` `"delivered"` simulation. When `whatsapp_mode = 'cloud'` without valid Meta credentials, logs `delivery_status = 'failed'` with explicit error `'WhatsApp Cloud API credentials not configured'` instead of faking `'sent'`/`'delivered'`. In `'sandbox'` mode (explicitly labeled gateway test mode), logs `'queued'`/`'sandbox_recorded'` honestly without pretending Meta delivered it. Enforces `approval_status === 'approved'`. `POST /api/whatsapp/logs/:id/retry` retries only `'failed'` logs (`409` if already `sent`/`delivered`/`read`). `GET/POST /api/whatsapp/webhook` handles Meta verification challenge and status updates (`sent`/`delivered`/`read`/`failed`) idempotently.

---

## 4. P0 Test Cases & Expected Results

1. **Migration & Rollback:** Existing 9 enquiries + 17 `enquiry_products` preserved; `enquiry_products` snapshots backfilled; editing/deactivating a product afterwards does not alter historical enquiry product name/SKU; repeated migration run is idempotent.
2. **Auth Sessions:** Login records `last_login_at` + session row -> `POST /api/auth/logout` revokes token -> subsequent request with same JWT returns `401`.
3. **Exhibition Isolation:** Salesperson assigned only to Exhibition 2 gets `403` when submitting enquiry to Exhibition 1 or listing unassigned exhibitions.
4. **Concurrency & Idempotency:** 5 simultaneous `POST /api/enquiries` requests produce 5 distinct `ENQ-YYYY-XXXX` codes with 0 collisions; repeated submit with same `idempotency_key` returns original enquiry without creating duplicates.
5. **Duplicate Detection:** Submitting a second enquiry with same mobile & exhibition returns `409` with existing `enquiry_code`; resubmitting with `confirm_duplicate: true` succeeds (`201`).
6. **WhatsApp Truthfulness & Retry:** Unapproved template is blocked; Cloud API failure/missing creds saves enquiry (`201`) and logs WA `'failed'` (never fake `'delivered'`); retry on `'failed'` works; retry on `'sent'`/`'delivered'` returns `409` (no duplicate send); Meta webhook updates status idempotently.

---

## 5. Rollback Strategy

1. Pre-migration SQLite snapshot already saved to `data/backups/exhibition-pre-p0-*.db`.
2. In SQLite, rollback restores the pre-migration backup snapshot cleanly (`Copy-Item data/backups/exhibition-pre-p0-*.db data/exhibition.db -Force`).
3. For MySQL, `server/migrations/rollback_001.sql` drops the newly added tables (`roles`, `authentication_sessions`, `customer_consents`, `activity_logs`, `schema_migrations`) and drops the added columns without touching pre-existing data.
