# EXISTING FEATURES INVENTORY

**Legend:**
- **Fully Functional:** Backed by real DB persistence, backend validation, and working UI.
- **Partially Functional:** Works for basic cases but has gaps against Phase 2–7 requirements.
- **Frontend-Only / Simulated:** Uses simulated behavior or lacks genuine external/backend backing.
- **Missing / Broken:** Not implemented yet or fails a stated requirement.

---

## 1. Authentication & Access Control

| Feature | Status | Evidence / Notes |
| --- | --- | --- |
| Admin & Salesperson Login (username/email + password) | **Fully Functional** | `POST /api/auth/login` in `server/routes/auth.js`, bcrypt verification, JWT 24h |
| Login Brute-Force Rate Limiting | **Fully Functional** | Sliding window per IP (`429`) in `server/routes/auth.js` |
| Active/Inactive Account Enforcement | **Fully Functional** | Checked at login and on every `requireAuth` call via DB lookup |
| Role-Based Admin Route Protection | **Fully Functional** | `requireAdmin` middleware returns `403` for non-admin users |
| Exhibition-Level Access Restriction | **Missing / Broken** | `getUserExhibitions()` falls back to all active exhibitions; `POST /api/enquiries` allows any existing exhibition ID |
| Server-Side Logout / Session Tracking / Last Login | **Missing / Broken** | Logout only clears `localStorage`; no `authentication_sessions` or `last_login_at` |

---

## 2. Salesperson Application (`/app`)

| Feature | Status | Evidence / Notes |
| --- | --- | --- |
| Salesperson Login Screen & Demo Quick-Fill | **Fully Functional** | `public/app.html` & `public/js/app.js` |
| Salesperson Home Dashboard (Stats, Exhibitions, Activity) | **Missing / Broken** | App jumps directly from Login to Step 2 Card Scanner; no dedicated Home screen |
| Live Camera QR Scanning (`jsQR`) | **Partially Functional** | Works via `getUserMedia` + `jsQR` (`attemptBoth`), supports vCard/MECARD/JSON/URL, but lacks duplicate-scan debounce and clear format badge |
| QR Image Upload & Paste QR Link | **Fully Functional** | `tryQrOnImage()` + `POST /api/scan/parse-text` |
| Business Card OCR (Camera / Upload / Demo Card) | **Partially Functional** | `POST /api/scan/ocr-image` runs real `tesseract.js` OCR, but lacks low-confidence warning, field provenance indicator (extracted vs manual vs verified), and rotated/multi-card handling |
| Website URL Auto-Crawler | **Fully Functional** | Python stdlib `py_crawler.py` + headless Chrome SPA fallback; **Website `Fetch` button** in Step 3 |
| Visitor Review & Edit Form | **Partially Functional** | Supports name, company, mobile, email, designation, website, address, notes, WhatsApp consent; **missing** separate `whatsapp_number`, `city`, `state`, `country`, `pincode`, email/phone live validation, and field source indicators |
| Product Selection (Search, Category Filter, Multi-select, Qty, Notes) | **Fully Functional** | Loads active products from `GET /api/products?activeOnly=true` |
| Final Review & Enquiry Submission | **Partially Functional** | Submits to `POST /api/enquiries` and generates `ENQ-YYYY-XXXX`; **lacks** idempotency key / double-submit protection and concurrency-safe code sequence |
| My Enquiries Tab | **Partially Functional** | Displays own enquiries; **lacks** search, date/status filters, today-only toggle, and detailed inspection modal |

---

## 3. Admin Web Dashboard (`/admin`)

| Feature | Status | Evidence / Notes |
| --- | --- | --- |
| KPI Cards (Total, Today, Active Salespeople, Active Exhibitions, WA Sent) | **Fully Functional** | Backed by real SQL queries in `GET /api/reports/dashboard` |
| Dashboard Extended Stats (WA Failed, QR/OCR/Manual split, Exhibition Perf, Trends, Date/Exh Filters) | **Missing / Broken** | Currently only on Reports tab (`GET /api/reports/analytics`), not on Dashboard; Dashboard has no date/exhibition filters |
| Enquiry List & Multi-Filter (Search, Salesperson, Product, Exhibition, Date, Status) | **Partially Functional** | Works via `GET /api/enquiries`; **lacks** filter by WhatsApp delivery status, pagination, column sorting, and duplicate detection |
| Enquiry Detail Inspector & Status Update | **Partially Functional** | Shows visitor/company, products, salesperson, exhibition, WA log, and status update; **lacks** follow-up history, internal notes log, edit history, and salesperson/visitor edits |
| Enquiry Excel Export (`.xlsx`) | **Fully Functional** | `GET /api/enquiries/export/excel` via `exceljs` with formula neutralization |
| Enquiry CSV Export | **Missing / Broken** | Not implemented |
| Salesperson Management (Create, Edit, Activate/Deactivate, Assign Exhibitions) | **Partially Functional** | Full CRUD works; **lacks** last login, activity history, individual performance view, and confirmation of exhibition-only access |
| Exhibition Management (Create, Edit, Assign Salespeople) | **Partially Functional** | Works for `active`/`upcoming`/`completed`; **lacks** `country`, `hall_stall`, `cancelled` status, date-order validation (`start <= end`), and soft-delete archival |
| Product & Category Management (CRUD + Image Upload) | **Partially Functional** | Works with `multer` raster image validation; **lacks** `GET /api/products/:id`, category deactivation/archival, and snapshot preservation on historical enquiries |
| WhatsApp Template Management | **Partially Functional** | Create/Edit/Default works; uses `[Bracket]` tokens instead of `{{variable}}`, and ignores `approval_status` during dispatch |
| WhatsApp Delivery Logs & Provider Integration | **Frontend-Only / Simulated (Sandbox)** | Real Meta Cloud API code exists in `server/utils/whatsapp.js`, but default `sandbox` mode fakes delivery via `setTimeout` and Admin UI includes manual `"Simulate Webhook"` buttons; **lacks** real Meta webhook receiver, retry endpoint, and duplicate-send guard |
| Reports & Analytics | **Partially Functional** | Salesperson, Product, Exhibition, Daily, Monthly tables/bars + `.xlsx` export work; **lacks** WA delivery report, follow-up report, drill-down links, and consistent filter application on `byExhibition` and `byProduct` |
