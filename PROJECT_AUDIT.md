# PROJECT AUDIT — Digital Exhibition Lead Management System

**Audit Date:** 2026-12-09  
**Workspace:** `d:\neww`  
**Note on Screenshots:** No screenshot attachments were included in the request payload; all findings below are verified directly from source inspection, live SQLite database inspection (`data/exhibition.db`), and automated test execution.

---

## 1. Technology Stack & Architecture

| Layer | Technology / Library | Version | Notes |
| --- | --- | --- | --- |
| **Runtime** | Node.js | `v26.13.0` | Uses built-in `node:sqlite` (`DatabaseSync`) & `node:test` |
| **Backend Framework** | Express | `^4.21.2` | Modular routers in `server/routes/*.js` |
| **Database** | SQLite (default) / MySQL (optional) | `node:sqlite` / `mysql2 ^3.11.5` | Dual-mode wrapper in `server/db.js`; MySQL schema in `database/schema.sql` |
| **Authentication** | JWT + bcryptjs | `jsonwebtoken ^9.0.2`, `bcryptjs ^2.4.3` | Stateless 24h Bearer tokens stored in browser `localStorage` |
| **Frontend** | Vanilla HTML5 / CSS3 / ES6 JS | — | Static MPA (`index.html`, `admin.html`, `app.html`) + PWA (`manifest.json`, `sw.js`) |
| **QR / OCR** | `jsqr`, `tesseract.js` | `^1.4.0`, `^5.1.1` | Browser `jsQR` + server-side `tesseract.js` (`eng.traineddata`) |
| **Website Crawler** | Python stdlib (`py_crawler.py`) + Node/Playwright fallback | Python `3.12.10` / `playwright-core ^1.65.2` | Uses Python `urllib.request` + `html.parser` + `ThreadPoolExecutor` |
| **File Uploads & Export** | `multer`, `exceljs` | `^1.4.5-lts.1`, `^4.4.0` | Disk storage for product images; memory storage for OCR; `.xlsx` export |
| **Mobile / Android** | Kotlin WebView wrapper (`android/`) | `compileSdk 34` | Uncompiled Android Studio scaffold pointing to `/app` |

---

## 2. Project Structure & Pages

- **Pages & Static Assets (`public/`):**
  - `/` (`public/index.html`) — Marketing/portal selector page linking to `/app` and `/admin`.
  - `/app`, `/sales` (`public/app.html`, `public/js/app.js`) — Salesperson mobile PWA (login + 4-step enquiry capture + history tab).
  - `/admin` (`public/admin.html`, `public/js/admin.js`) — Admin control center (7 views: Dashboard, Enquiries, Salespeople, Exhibitions, Products, WhatsApp, Reports).
  - `/css/theme.css` — Shared Red & White stylesheet (`398` lines).
  - `/manifest.json`, `/sw.js`, `/assets/icon-192.svg`, `/assets/products/*.svg` — PWA assets and 8 seeded SVG product thumbnails.
  - `/vendor/jsqr/`, `/vendor/tesseract/` — Served directly from `node_modules`.
- **Backend (`server/`):**
  - `server/index.js` — Express app setup, security headers, static routes, error handler.
  - `server/config.js` — Environment configuration loader.
  - `server/db.js` — SQLite/MySQL connection wrapper, schema DDL, and automatic seed logic.
  - `server/middleware/auth.js` — `requireAuth` and `requireAdmin`.
  - `server/routes/` — `auth.js`, `scan.js`, `exhibitions.js`, `salespeople.js`, `catalog.js`, `enquiries.js`, `whatsapp.js`, `reports.js`.
  - `server/utils/` — `cardParser.js`, `urlCrawler.js`, `py_crawler.py`, `whatsapp.js`.

---

## 3. Database Inspection (`data/exhibition.db` & `database/schema.sql`)

| Table | Live Rows | Key Columns & Relationships | Audit Findings |
| --- | --- | --- | --- |
| `exhibitions` | `3` | `id`, `name`, `code (UNIQUE)`, `venue`, `city`, `start_date`, `end_date`, `status` | Missing `country`, `hall_stall`, `cancelled` status, soft-delete flag |
| `users` | `5` | `id`, `name`, `email (UNIQUE)`, `username (UNIQUE)`, `password_hash`, `role`, `is_active`, `assigned_exhibition_id` | Roles hardcoded (`admin`/`salesperson`); lacks `last_login_at`, `updated_at`; mixes `assigned_exhibition_id` with junction table |
| `exhibition_salespeople` | `5` | PK `(exhibition_id, user_id)` -> `exhibitions`, `users` | Properly models M:N assignment |
| `categories` | `5` | `id`, `name (UNIQUE)`, `description` | Missing `is_active` / soft delete |
| `products` | `8` | `id`, `category_id`, `sku (UNIQUE)`, `name`, `unit_price`, `unit_label`, `image_url`, `is_active` | Missing `updated_at` |
| `enquiries` | `9` | `id`, `enquiry_code (UNIQUE)`, `exhibition_id`, `salesperson_id`, `company_name`, `contact_name`, `mobile`, `email`, `designation`, `website`, `address`, `notes`, `scan_method`, `raw_scan_text`, `whatsapp_consent`, `status`, `created_at` | Missing `whatsapp_number`, `city`, `state`, `country`, `pincode`, `idempotency_key`, `updated_at`; `ENQ-2026-1009` has `contact_name: "Start"` from QR crawl |
| `enquiry_products` | `17` | `id`, `enquiry_id`, `product_id`, `quantity`, `requirement_notes` | **No snapshot fields** (`product_name`, `sku`, `unit_price`) — editing a product mutates historical enquiry display |
| `whatsapp_templates` | `2` | `id`, `name`, `meta_template_name`, `language_code`, `body`, `approval_status`, `is_default`, `is_active` | Uses `[Bracket]` variables instead of `{{snake_case}}`; `approval_status` not enforced at send time |
| `whatsapp_logs` | `9` | `id`, `enquiry_id`, `template_id`, `recipient_phone`, `recipient_name`, `message_body`, `provider_message_id`, `delivery_status`, `error_message`, `mode`, `sent_at`, `delivered_at`, `read_at` | Sandbox mode simulates `"delivered"` via `setTimeout`; lacks retry tracking / deduplication |
| `app_settings` | `4` | `setting_key (PK)`, `setting_value` | Stores `company_name`, `whatsapp_mode`, `whatsapp_phone_number_id`, `whatsapp_auto_send` |

**Missing Logical Entities (Phase 5):** `roles`, `enquiry_followups`, `enquiry_notes`, `customer_consents` (audit log), `activity_logs`, `authentication_sessions`.

---

## 4. API Endpoints Audit

- **Auth (`/api/auth`):** `POST /login` (rate-limited, bcrypt + JWT), `GET /me`. Missing `POST /logout`, session validation/revocation, and `last_login_at`.
- **Scan (`/api/scan`):** `POST /parse-text` (card parser + Python/Node/Playwright URL crawler), `POST /ocr-image` (`multer` memory + `tesseract.js`).
- **Exhibitions (`/api/exhibitions`):** `GET /`, `POST /`, `PUT /:id`, `DELETE /:id`. Missing salesperson-scoped filtering on `GET /` and date validation (`start_date <= end_date`).
- **Salespeople (`/api/salespeople`):** `GET /`, `POST /`, `PUT /:id`, `PATCH /:id/toggle`. Missing individual performance metrics, activity history, and last login.
- **Catalog (`/api`):** `GET/POST/PUT/DELETE /categories`, `GET/POST/PUT/DELETE /products`. Missing `GET /products/:id`; `PUT /products/:id` skips non-negative price validation present in `POST`.
- **Enquiries (`/api/enquiries`):** `GET /`, `GET /export/excel`, `GET /:id`, `POST /`, `PATCH /:id/status`. Missing pagination, sorting, CSV export, duplicate detection, idempotency key, exhibition-level assignment enforcement, and follow-up/note endpoints.
- **WhatsApp (`/api/whatsapp`):** `GET/POST/PUT/DELETE /templates`, `GET /logs`, `POST /logs/:id/status` (simulation endpoint), `GET/PUT /settings`. Missing Meta Cloud `GET/POST /webhook`, retry failed message endpoint (`POST /logs/:id/retry`), and connection verification.
- **Reports (`/api/reports`):** `GET /dashboard`, `GET /analytics`, `GET /export/excel`. Dashboard lacks date/exhibition filters and several breakdowns; analytics `byProduct` filter turns `LEFT JOIN` into inner-like filter when active, and `byExhibition` ignores date filters.

---

## 5. Hardcoded / Mock / Redundant / Dependency Findings

1. **WhatsApp Sandbox Simulation (`server/utils/whatsapp.js`, `server/routes/whatsapp.js`):** Auto-transitions `sent` -> `delivered` via `setTimeout(..., 2500)` and exposes `POST /api/whatsapp/logs/:id/status` ("Simulate Webhook" buttons in Admin UI). Must be replaced/separated from real provider status truthfulness.
2. **Runtime Seed Injection (`server/db.js`):** `seedInitialData()` runs automatically inside `initDb()` whenever no admin exists, seeding demo company/users/enquiries into production DBs if empty.
3. **Unused Client Script (`public/app.html`):** Loads `/vendor/tesseract/tesseract.min.js` in `<script>` even though `public/js/app.js` sends OCR images exclusively to `/api/scan/ocr-image`.
4. **Misplaced Dependency (`package.json`):** `playwright-core` is under `devDependencies` while `server/utils/urlCrawler.js` requires it as an optional production runtime fallback.
5. **Root Runtime Artifact:** `eng.traineddata` (5.2 MB) is downloaded to the repo root `d:\neww\eng.traineddata` instead of `data/tessdata/`.
6. **Legacy `multer` `1.4.5-lts.1`:** `npm` warns of known 1.x vulnerabilities (recommend evaluating `multer` 2.x in implementation phase).

---

## 6. Security, Validation, Performance & Accessibility Summary

- **Strengths already in place:** `bcryptjs` password hashing, `helmet`-like security headers (`X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, `x-powered-by` disabled), login brute-force rate limiter (`429`), MIME + extension whitelist blocking SVG XSS uploads, parameterized SQL queries, Excel formula injection neutralization, SSRF IP blocking in both Node and Python crawlers, `escapeHtml` + `safeImgUrl` in frontend.
- **Remaining Security & Reliability Risks:**
  - Hardcoded fallback `JWT_SECRET` in `server/config.js` if env var is omitted.
  - Salespeople can submit enquiries to exhibitions they are **not** assigned to (`POST /api/enquiries`), and `getUserExhibitions()` falls back to showing all active exhibitions when none are assigned.
  - Non-transactional `MAX(id) + 1001` enquiry code generation risks duplicate key failure under concurrent submissions.
  - No `idempotency_key` -> double-tap or retry can create duplicate enquiries and duplicate WhatsApp messages.
  - No CSRF consideration for cookies (currently Bearer header in `localStorage`, which avoids CSRF but exposes token if any XSS ever occurs; short-lived/revokable server sessions improve control).
- **Performance Issues:**
  - `hydrateEnquiries()` executes `2 * N` sequential SQL queries (N+1 pattern) on every `GET /api/enquiries` and Excel export; no pagination (`LIMIT`/`OFFSET`).
  - `GET /api/exhibitions` and `GET /api/salespeople` also loop per row to fetch assigned relations.
- **Accessibility Issues:**
  - Modals lack `role="dialog"`, `aria-modal="true"`, `aria-labelledby`, and focus trapping/restoration.
  - Clickable KPI `<div class="kpi-card" onclick="...">` elements are non-semantic `<div>`s (not keyboard-focusable `<button>` or `<a>`).
  - Step pills and filter chips use `<div>` in some places (`step-pill` in `app.html`) instead of `<button>`.
  - Emoji icons lack `aria-hidden="true"` and produce inconsistent rendering across OSes.
