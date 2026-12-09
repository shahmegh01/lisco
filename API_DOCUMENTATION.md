# API DOCUMENTATION — Digital Exhibition Lead Management System

**Base URL:** `http://localhost:3000/api`  
**Authentication:** `Authorization: Bearer <JWT>` (validated against active `authentication_sessions` and `users.is_active`)

---

## 1. Authentication (`/api/auth`)
- `POST /api/auth/login` — Public (rate-limited: `429` after repeated failures). Body: `{ identifier, password }`. Returns `{ token, companyName, user, exhibitions }` (only assigned active/upcoming exhibitions for salespeople).
- `POST /api/auth/logout` — Auth required. Revokes current `jti` session in `authentication_sessions`.
- `GET /api/auth/me` — Auth required. Returns current user profile, `companyName`, and permitted exhibitions.

## 2. Scanning & Crawling (`/api/scan`)
- `POST /api/scan/parse-text` — Auth required. Body: `{ rawText, mode }`. Detects `qrFormat` (`vcard | mecard | json | email | phone | whatsapp_url | url | text`), extracts structured address parts (`city`, `state`, `country`, `pincode`), safely crawls public URLs, and returns `fieldSources` tagged `'extracted'`.
- `POST /api/scan/ocr-image` — Auth required. Multipart `cardImage` (JPG/PNG/WEBP/GIF/BMP, max 8 MB). Runs `tesseract.js` OCR and returns `{ rawText, confidence, lowConfidence, fields, fieldSources }`.

## 3. Exhibitions (`/api/exhibitions`)
- `GET /api/exhibitions` — Auth required. Salespeople receive only assigned non-archived exhibitions; Admin receives all (plus `includeArchived=true` option).
- `POST /api/exhibitions` — Admin required. Validates `start_date <= end_date` and status (`active|upcoming|completed|cancelled`).
- `PUT /api/exhibitions/:id` — Admin required. Updates exhibition details and salesperson assignments.
- `PATCH /api/exhibitions/:id/archive` — Admin required. Soft-archives exhibition (`archived_at`, status `completed`).
- `DELETE /api/exhibitions/:id` — Admin required. Deletes only if 0 enquiries exist (`400` otherwise).

## 4. Salespeople (`/api/salespeople`)
- `GET /api/salespeople` — Admin required. Lists salespeople with `total_enquiries`, `today_enquiries`, `last_login_at`, and assigned exhibitions.
- `GET /api/salespeople/:id` — Admin required. Returns salesperson detail, assigned exhibitions, performance breakdown, recent enquiries, and `activity_logs`.
- `POST /api/salespeople` — Admin required. Creates salesperson with bcrypt password hash and exhibition assignments.
- `PUT /api/salespeople/:id` — Admin required. Updates profile, optional password reset, active state, and assignments.
- `PATCH /api/salespeople/:id/toggle` — Admin required. Toggles `is_active`.

## 5. Products & Categories (`/api`)
- `GET /api/categories` — Auth required. Lists categories (`activeOnly=true` enforced for salespeople).
- `POST/PUT/DELETE /api/categories` — Admin required.
- `GET /api/products` — Auth required. Filters: `categoryId`, `search`, `activeOnly` (enforced for salespeople).
- `GET /api/products/:id` — Auth required. Returns single product (only active products for salespeople).
- `POST/PUT /api/products` — Admin required. Multipart `image` (JPG/PNG/WEBP/GIF, max 5 MB), validates non-negative `unit_price`.
- `DELETE /api/products/:id` — Admin required. Deactivates if referenced by enquiries; deletes otherwise.

## 6. Enquiries & CRM (`/api/enquiries`)
- `GET /api/enquiries` — Auth required (salespeople scoped to own enquiries in assigned exhibitions). Supports `page`, `limit`, `sortBy`, `sortDir`, `search`, `salespersonId`, `productId`, `exhibitionId`, `status`, `whatsappStatus`, `scanMethod`, `dateFrom`, `dateTo`. Returns `{ enquiries, pagination }`.
- `GET /api/enquiries/export/excel` — Admin required. Exports filtered enquiries to `.xlsx` with formula neutralization.
- `GET /api/enquiries/export/csv` — Admin required. Exports filtered enquiries to RFC-4180 CSV with formula neutralization.
- `GET /api/enquiries/:id` — Auth required (owner + assigned exhibition or Admin). Returns enquiry, product snapshots, WhatsApp log, `followups`, `notes_list`, `edit_history`, and `duplicates`.
- `POST /api/enquiries` — Auth required. Enforces exhibition assignment (`403`), active exhibition (`400`), `idempotency_key` replay (`200`), duplicate phone/email detection (`409` unless `confirm_duplicate: true`), transactional `ENQ-YYYY-XXXX` code, product snapshots, consent log, and automated WhatsApp dispatch.
- `PUT /api/enquiries/:id` — Auth required (owner or Admin). Updates permitted visitor/company fields and logs diff in `activity_logs`.
- `PATCH /api/enquiries/:id/status` — Admin required. Updates `new | contacted | qualified | closed`.
- `GET/POST /api/enquiries/:id/followups` & `PATCH /api/enquiries/:id/followups/:fid` — Auth required (owner or Admin).
- `GET/POST /api/enquiries/:id/notes` — Auth required (owner or Admin).

## 7. WhatsApp Management (`/api/whatsapp`)
- `GET /api/whatsapp/webhook` — Public Meta webhook challenge verification (`hub.verify_token`).
- `POST /api/whatsapp/webhook` — Public Meta delivery status callback (`X-Hub-Signature-256` HMAC-verified when `WHATSAPP_APP_SECRET` set). Monotonic status updates.
- `GET/POST/PUT/DELETE /api/whatsapp/templates` — Admin required. Supports `{{customer_name}}` and `[Customer Name]` tokens, `approval_status`, `is_default`.
- `GET /api/whatsapp/logs` — Admin required. Filter by `status`.
- `POST /api/whatsapp/logs/:id/retry` — Admin required. Retries failed/queued message (`409` if already sent/delivered/read).
- `GET/PUT /api/whatsapp/settings` — Admin required. Returns settings and `providerStatus`.

## 8. Dashboard & Reports (`/api/reports`)
- `GET /api/reports/dashboard` — Admin required. Supports `exhibitionId`, `dateFrom`, `dateTo`. Returns KPIs (`totalEnquiries`, `todayEnquiries`, `activeSalespeople`, `activeExhibitions`, `whatsappSent`, `whatsappFailed`), `scanBreakdown`, `productStats`, `salespersonStats`, `exhibitionStats`, `dailyStats`, `monthlyStats`, `recentEnquiries`.
- `GET /api/reports/analytics` — Admin required. Same filter parameters and unified SQL definitions, plus `followupSummary`.
- `GET /api/reports/export/excel` — Admin required. Multi-sheet `.xlsx` report.
