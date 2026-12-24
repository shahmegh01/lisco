# LeadPro — Digital Exhibition Lead Management System

An enterprise exhibition and trade-fair enquiry capture platform built with **Node.js + Express**, **SQLite or PostgreSQL**, a **dark-slate enterprise Admin CRM Dashboard**, and a **7-screen mobile-first Salesperson PWA** featuring QR/OCR business card extraction, URL card crawling, WhatsApp Business API integration, CRM follow-ups, and Excel/CSV exports.

---

## Key Capabilities

### 1. Salesperson Mobile PWA (`/app`)
- **7-Screen Mobile Workflow:** Login (`sessionStorage` or persistent token) -> Home (today/total metrics, active exhibition selector scoped to assigned events, draft resume) -> Capture (`Camera OCR`, `QR Scan`, `Manual`) -> Visitor Review with **Extracted / Manual / Verified / Missing** field provenance -> Active Product Catalogue Selection (multi-select, quantities, requirement notes) -> Final Idempotent Review (`idempotency_key`, duplicate detection `409`) & WhatsApp Delivery Confirmation -> Filterable **My Enquiries** & Detail Modal.
- **QR & Business Card Scanning:** Supports `vCard`, `MECARD`, JSON, `tel:`, `mailto:`, WhatsApp links, and printed visiting card OCR via `tesseract.js` + `jsQR`.
- **Safe Public URL Auto-Crawl:** Extracts structured contact details from digital card URLs using a Python 3 standard-library crawler (`server/utils/py_crawler.py`) with Node fetch & optional Chromium fallback, protected by strict private-IP/SSRF checks.
- **Draft Preservation:** Active visitor & product drafts persist in browser `sessionStorage` across navigation and offline submit retries without false success states.

### 2. Admin Enterprise CRM (`/admin`)
- **Dashboard & Analytics:** Unified SQL-backed KPIs (`Total`, `Today`, `Active Salespeople`, `Active Exhibitions`, `WhatsApp Sent`, `WhatsApp Failed`), capture source breakdown (`QR` / `OCR` / `Manual`), exhibition/date filters, clickable drill-downs, and multi-sheet `.xlsx` export.
- **Enquiry Management:** Server-side search, sorting, pagination (max `limit=100`), status chips, CSV/Excel exports with formula-injection neutralization, and a **Slide-Over Detail Drawer** (`Overview & Edit Visitor Details`, `Follow-ups & Notes`, `Audit History` tabs).
- **Salespeople, Exhibitions & Catalogue:** Role-based user management, exhibition-level isolation, invalid-date & archive protection (`archived_at`), product/category activation, image uploads (`JPG`/`PNG`/`WEBP`/`GIF`), and historical enquiry price/product snapshots.
- **WhatsApp Center:** Approved template management (`{{customer_name}}`, `{{enquiry_id}}`, etc.) with live preview, paginated delivery logs, manual retry guard (`409` on already-sent), Meta Cloud API `v20.0` transport, and HMAC-SHA256 raw-body webhook receiver (`/api/whatsapp/webhook`).

---

## Project Structure

```text
├── android/                  # Kotlin Android WebView wrapper source scaffold
├── database/
│   └── schema.postgres.sql   # Starting tables for a new PostgreSQL database
├── public/
│   ├── assets/               # App icons & SVG catalog graphics
│   ├── css/theme.css         # Shared enterprise design system tokens & responsive styles
│   ├── js/                   # admin.js, app.js, icons.js (monochrome SVG icons)
│   ├── admin.html            # Admin CRM Dashboard
│   ├── app.html              # 7-Screen Salesperson Mobile PWA
│   ├── index.html            # Landing Portal
│   ├── manifest.json         # PWA manifest
│   └── sw.js                 # Network-first shell asset caching worker
├── server/
│   ├── middleware/auth.js    # JWT + session table revocation + active user check
│   ├── migrations/           # Additive migrations (001, 002) & rollback SQL scripts
│   ├── routes/               # auth, scan, exhibitions, salespeople, catalog, enquiries, whatsapp, reports
│   ├── utils/                # cardParser, urlCrawler, py_crawler.py, whatsapp, activity
│   ├── config.js             # Environment & security configuration
│   ├── db.js                 # SQLite (node:sqlite) & PostgreSQL (pg) adapter
│   ├── index.js              # Express app, trust proxy, rawBody capture, /api/health
│   └── seed.js               # Explicit CLI database seeder (npm run seed)
├── tests/                    # Automated API, security, CRM, OCR, accessibility & Playwright E2E suites
├── .env.example              # Environment template (copy to .env locally; .env is gitignored)
├── API_DOCUMENTATION.md      # REST endpoint reference
├── QA_TEST_CASES.md          # Verification matrix across Modules A–O
└── PROJECT_COMPLETION_REPORT.md
```

---

## Quick Start (Local Development)

### Prerequisites
- **Node.js `>= 22`** (includes built-in `node:sqlite` & `node:test`; tested on Node `v26.13.0`)
- **Python 3.11+** *(optional — enables `server/utils/py_crawler.py`; falls back cleanly to Node fetch if absent)*
- **Google Chrome / Microsoft Edge** *(optional — required for headless Playwright E2E tests `npm run test:ui`)*

### Setup & Run
1. Install dependencies:
   ```bash
   npm install
   ```
   *(For minimal production servers without browser tests, use `npm ci --omit=optional`.)*

2. Create your environment file from `.env.example`:
   ```bash
   cp .env.example .env
   ```
   On Windows PowerShell:
   ```powershell
   Copy-Item .env.example .env
   ```

3. *(Optional, local/demo only)* Populate sample exhibitions, catalog products, and demo accounts (normal startup with `AUTO_SEED=false` leaves a blank database untouched and never overwrites existing records):
   ```bash
   npm run seed
   ```

4. Start the server:
   ```bash
   npm start
   ```
   Open in browser:
   - **Portal:** `http://localhost:3000/`
   - **Admin CRM:** `http://localhost:3000/admin`
   - **Salesperson PWA:** `http://localhost:3000/app`
   - **Health / Readiness:** `http://localhost:3000/api/health`

*(Seeded accounts never ship with a known password. `npm run seed` generates a random password for the admin account and one for the four salespeople (`rahul`, `priya`, `arjun`, `neha`), prints them once in the terminal, and every one of those accounts must set its own password at first sign-in. Set `INITIAL_ADMIN_PASSWORD` and `INITIAL_SALES_PASSWORD` to choose the first passwords yourself; accounts created that way keep them. Production refuses to start with the placeholder `JWT_SECRET`, and refuses to seed demo data unless `ALLOW_DEMO_SEED=true`.)*

---

## Testing & Verification

Run the complete test suite (`node --test` across 8 suites):

```bash
npm test
```

Individual test commands:
```bash
npm run test:api   # Backend API, security, migrations, CRM, seeding, OCR/QR, hardening tests
npm run test:ui    # Headless Chromium E2E tests (Portal, 7-Screen PWA, Admin CRM)
```

- **Latest Verified Local Suite:** `42 / 42` passing (`0` failed, `0` skipped) against SQLite + sandbox WhatsApp + headless Chromium.
- See [QA_TEST_CASES.md](QA_TEST_CASES.md) and [PROJECT_COMPLETION_REPORT.md](PROJECT_COMPLETION_REPORT.md) for measured OCR corpus accuracy, concurrency timings, and explicitly unverified target-environment items.

---

## Moving to PostgreSQL

LISCO runs on SQLite (one file) or PostgreSQL. Everything works the same on both; the automated
tests run on both.

**A new, empty installation:** set `DB_CLIENT=postgres` and `DATABASE_URL` in `.env` and start
LISCO. On an empty database it creates every table and the starting data (GST rates, currencies,
default PDF designs) by itself, from `database/schema.postgres.sql`.

**PostgreSQL on your own computer, with Docker:** `docker-compose.yml` runs one PostgreSQL 17 for
LISCO. Its data is kept in the `lisco-pgdata` Docker volume, and it starts by itself whenever Docker
Desktop is open. LISCO itself still runs with `npm start`.

1. In `.env` set `LISCO_PG_PASSWORD` to a long random password (`openssl rand -hex 24`). The port
   is `LISCO_PG_PORT`, default 5435.
2. Start it: `docker compose up -d`.
3. In `.env` set `DB_CLIENT=postgres` and
   `DATABASE_URL=postgres://lisco:<LISCO_PG_PASSWORD>@127.0.0.1:5435/lisco`.
4. Start LISCO. To bring your SQLite data along, run the copy command below before this step.

`docker compose stop` stops PostgreSQL and keeps the data; `docker compose down` removes the
container and still keeps the data. Only `docker volume rm lisco-pgdata` deletes it.

**Moving an existing SQLite installation, with its data:**

1. Create an empty PostgreSQL database (on your server, or a hosted one such as Supabase, Neon or
   AWS RDS) and note its connection address.
2. Start LISCO once on the current version with SQLite, so the SQLite file is up to date, then
   stop it. Nothing may be saved to SQLite while it copies.
3. Copy the data. This only reads the SQLite file:
   ```bash
   DATABASE_URL=postgres://user:password@host:5432/lisco npm run db:copy-to-postgres
   ```
   It creates the tables, copies every row in one go, and compares every row and value with the
   SQLite file before keeping anything. If anything differs, nothing is kept. It refuses to copy
   into a database that already has LISCO data.
4. In `.env` set `DB_CLIENT=postgres` and `DATABASE_URL=...`, and start LISCO.

Keep the SQLite file as your backup. Uploaded files (logos, signatures, attachments) stay in their
folders and need no copying. To go back, set `DB_CLIENT=sqlite` again (anything saved in
PostgreSQL after the move stays there).

**Tests never use the database in `.env`.** Under `npm test` LISCO ignores `DB_CLIENT` and
`DATABASE_URL` from `.env`, so the tests run on their own temporary SQLite files even when your
`.env` points at PostgreSQL.

**Running the tests against PostgreSQL:** point `TEST_DATABASE_URL` at a throwaway database whose
name contains `test` (it is wiped) and run `npm test`; `tests/p17_postgres.test.js` then checks
that a new PostgreSQL database has exactly the tables, columns, keys and starting rows SQLite has,
and that the copy command works.

**Writing a migration:** it must work on both databases. Use the helpers in
`server/migrations/helpers.js` instead of SQLite-only `PRAGMA` queries.

---

## Environment Variables & Production Notes

| Variable | Description | Default / Production Guidance |
| --- | --- | --- |
| `NODE_ENV` | Runtime environment | Set `production` (enforces `JWT_SECRET >= 32` chars) |
| `PORT` | HTTP listening port | `3000` (run behind HTTPS Nginx/Caddy reverse proxy) |
| `JWT_SECRET` | JWT signing key | **Required** random secret (`>= 64` chars in production) |
| `TRUST_PROXY` | Express proxy IP trust | `loopback` (use `1` or trusted CIDR if proxy isn't loopback) |
| `AUTO_SEED` | Seed demo data on startup | `false` (keep `false` in production) |
| `DB_CLIENT` | Database | `sqlite` (default) or `postgres` |
| `SQLITE_PATH` | SQLite database path | `./data/exhibition.db` |
| `DATABASE_URL` | PostgreSQL connection | Required when `DB_CLIENT=postgres`, e.g. `postgres://user:password@host:5432/lisco` (add `?sslmode=require` for hosted databases) |
| `PG_POOL_SIZE` | PostgreSQL connections kept open | `10` |
| `WHATSAPP_MODE` | Messaging transport | `sandbox` (local queue) or `cloud` (Meta Graph API) |
| `WHATSAPP_PHONE_NUMBER_ID` | Meta Cloud phone ID | Required for `cloud` mode |
| `WHATSAPP_ACCESS_TOKEN` | Meta Cloud System User token | Required for `cloud` mode (server-side only) |
| `WHATSAPP_WEBHOOK_VERIFY_TOKEN` | Webhook challenge secret | Required for Meta webhook setup |
| `WHATSAPP_APP_SECRET` | Meta App Secret | Strongly recommended for `X-Hub-Signature-256` verification |

### Before Deploying to Production
1. **TLS / HTTPS Required for Mobile Camera:** Browsers block live embedded camera access (`getUserMedia`) on non-localhost HTTP URLs. Serve `/app` and `/admin` over HTTPS via Caddy or Nginx.
2. **Live Cloud WhatsApp / Android APK Status:** End-to-end **Meta WhatsApp Cloud API** delivery to handsets, and **Android APK** packaging (`android/`) remain unverified until configured and tested in their target environments.
3. **GitHub Safety:** `.gitignore` already excludes `.env`, `node_modules/`, `data/`, `*.db`, `public/uploads/`, and `eng.traineddata` so local secrets and test databases are not committed.

---

## Documentation
- [API Documentation](API_DOCUMENTATION.md)
- [QA Test Cases (Modules A–O)](QA_TEST_CASES.md)
- [Project Completion Report](PROJECT_COMPLETION_REPORT.md)
- [Functional Gaps Analysis](FUNCTIONAL_GAPS.md)
- [Testing Strategy](TESTING_STRATEGY.md)
