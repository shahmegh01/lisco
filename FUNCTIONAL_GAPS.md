# FUNCTIONAL GAPS & BUG ANALYSIS

Mapped directly against **Phases 2–7** of the Master Audit Requirements.

---

## 1. Critical Functional & Security Gaps (Priority P0) — **RESOLVED & VERIFIED IN P0**

| ID | Gap / Bug | P0 Resolution | Verification |
| --- | --- | --- | --- |
| **G-01** | **Exhibition-Level Access Restrictions Missing** | Removed unassigned fallback in `getUserExhibitions()`; scoped `GET /api/exhibitions`, `GET /api/enquiries`, and `GET /api/enquiries/:id` to assigned exhibitions; enforced assignment & `active` status on `POST /api/enquiries` (`403`/`400`). | `P0-3` passed |
| **G-02** | **Enquiry Product Historical Snapshot Missing** | Added `product_name`, `sku`, `unit_price`, `unit_label`, `category_name` to `enquiry_products`, backfilled existing rows via Migration `001`, and hydrated historical snapshots ahead of live product values. | `P0-4` passed |
| **G-03** | **WhatsApp Fake Delivery Simulation & Missing Real Provider Workflow** | Removed `setTimeout` fake delivery and `"Simulate Webhook"` route; enforced `approval_status === 'approved'`; logged real failures (`failed`) and truthful `'queued'` sandbox state; added `POST /api/whatsapp/logs/:id/retry` (`409` on already-sent) and `GET/POST /api/whatsapp/webhook` with HMAC verification & monotonic status updates. | `P0-5` passed |
| **G-04** | **Duplicate Enquiry Detection & Double-Submission Prevention Missing** | Added `db.transaction()` with `lastInsertRowid` collision-free `ENQ-YYYY-XXXX` codes, `idempotency_key` replay (`200`), and exhibition-scoped duplicate phone/email detection (`409` unless `confirm_duplicate: true`). | `P0-4` passed |
| **G-05** | **Fallback JWT Secret & Session Tracking** | Enforced 32+ char `JWT_SECRET` in production (`config.js`), added `authentication_sessions` (`jti` revocation), `users.last_login_at`, `POST /api/auth/logout`, and `activity_logs`. | `P0-2` passed |

---

## 2. High-Priority Feature & Data Model Gaps (Priority P1)

| ID | Gap / Bug | P1 Status & Resolution | Verification |
| --- | --- | --- | --- |
| **G-06** | **Enquiry Follow-ups, Internal Notes & Edit History Missing** | **RESOLVED in P1:** Added `enquiry_followups`, `enquiry_notes` (Migration `002`), `GET/POST/PATCH /api/enquiries/:id/followups`, `GET/POST /api/enquiries/:id/notes`, `PUT /api/enquiries/:id`, and Slide-Over Drawer tabs in Admin UI. | `P1-3`, `UI L100` passed |
| **G-07** | **Structured Visitor Address & WhatsApp Fields Missing** | **RESOLVED in P2:** Added `whatsapp_number` ("Same as mobile" sync), `city`, `state`, `country`, `pincode`, and per-field `Extracted`/`Manual`/`Verified`/`Missing` provenance badges in Salesperson Screen 4. | `P2-3`, `UI L60` passed |
| **G-08** | **Dashboard Incomplete & Inconsistent with Reports** | **RESOLVED in P1:** Added date & exhibition filters, `whatsappFailed`, `scanBreakdown` (`qr`/`ocr`/`manual`), `exhibitionStats`, `dailyStats`, clickable drill-downs, and unified SQL (`ON`-clause `LEFT JOIN` filter) across Dashboard & Reports. | `P1-4` passed |
| **G-09** | **Enquiry Pagination, Sorting, WA Status Filter & CSV Export Missing** | **RESOLVED in P1:** Added `page`, `limit`, `sortBy`, `sortDir`, `whatsappStatus`, `scanMethod` filters, batch hydration, and `GET /api/enquiries/export/csv` + Admin pagination bar. | `P1-2` passed |
| **G-10** | **Exhibition Validation, Fields & Soft-Delete Missing** | **RESOLVED in P0/P1:** Added `country`, `hall_stall`, `cancelled` status, `start_date <= end_date` validation, and `PATCH /api/exhibitions/:id/archive` in API & Admin UI. | `P0-3` passed |
| **G-11** | **Salesperson Tracking & Performance Details Missing** | **RESOLVED in P1:** Added `GET /api/salespeople/:id` with performance counts, `last_login_at`, recent enquiries, and `activity_logs` + Admin Activity Drawer. | `P1-4` passed |
| **G-12** | **Salesperson App Missing Home Screen & My Enquiries Filters** | **RESOLVED in P2:** Redesigned Salesperson PWA into 7 enterprise mobile-first screens (`Login`, `Home`, `Card/QR Scan`, `Visitor Review + Provenance`, `Products`, `Confirm + Success`, `My Enquiries` with search/exhibition/WA/today filters + modal detail). | `UI L60`, `P2-4` passed |

---

## 3. Medium-Priority Bugs & Code Hygiene Issues (Priority P2)

| ID | Issue | Status | Notes |
| --- | --- | --- | --- |
| **B-01** | `PUT /api/products/:id` lacks negative `unit_price` validation | **RESOLVED in P1** | Added `Number.isFinite` and `>= 0` validation (`P1-1` passed) |
| **B-02** | Missing `GET /api/products/:id` endpoint | **RESOLVED in P1** | Added `GET /api/products/:id` (`P1-1` passed) |
| **B-03** | WhatsApp template variables use `[Customer Name]` instead of `{{customer_name}}` | **RESOLVED in P0/P1** | Supports `{{snake_case}}` + legacy `[Bracket]` aliases |
| **B-04** | `playwright-core` in `devDependencies` despite runtime import | **RESOLVED in P1** | Moved to `optionalDependencies` in `package.json` |
| **B-05** | Unused `/vendor/tesseract/tesseract.min.js` loaded on `/app` | **RESOLVED in P1** | Removed from `public/app.html` |
| **B-06** | `seedInitialData()` runs unconditionally during app startup if `users` empty | **RESOLVED in P2** | Separated startup from seeding (`AUTO_SEED=true` + `npm run seed` via `server/seed.js`; never overwrites existing records; `P2-1` passed) |
| **B-07** | Real-world QR crawl noise (`contact_name: "Start"` on `ENQ-2026-1009`) | **RESOLVED in P2** | Extracted QR/OCR/URL fields always tagged `extracted` (never silently `verified`), OCR low-confidence alert added, human Verify workflow in Screen 4 (`P2-2`, `UI L60` passed) |
