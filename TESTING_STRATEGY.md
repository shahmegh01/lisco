# TESTING STRATEGY & QA PLAN (PHASE 8 & PHASE 9)

---

## 1. Current Test Coverage Baseline

Existing automated test suite (`npm test`, 18 passing tests) covers:
- **`tests/api.test.js` (4 tests):** Basic vCard/OCR parsing, admin/sales login & role guard, category/product/salesperson CRUD + toggle, enquiry submission -> WhatsApp log -> dashboard -> `.xlsx` binary export.
- **`tests/security_and_backend.test.js` (11 tests):** Security headers, malformed JSON `400`, `401` unauthenticated, `403` RBAC, `403` IDOR across salespeople, deactivated JWT rejection + `429` rate limit, SVG upload rejection + PNG upload, negative price & invalid enquiry rejection, SQLi search + Excel formula neutralization, MECARD/JSON parser, WhatsApp template CRUD & analytics Excel, QR URL auto-crawler + Python stdlib crawler + SSRF blocking.
- **`tests/ui_e2e.test.js` (3 tests):** Landing portal (`1440x900` & `390x844`), Salesperson 6-step PWA flow (QR + Tesseract OCR + XSS + My Enquiries), Admin Dashboard flow (KPIs, Enquiries inspect, Salesperson create, WhatsApp preview, Reports, mobile drawer).

---

## 2. Target Comprehensive QA Strategy (Phases 8A–8O & 9)

All test suites will continue using Node's native `node:test` + `assert/strict` + `playwright-core` against isolated per-suite SQLite test databases (zero mocks for DB or Express API logic; mock transport only for external Meta Cloud API & external websites).

| Suite File | Scope (Phase 8 Categories) | Key Scenarios Added |
| --- | --- | --- |
| `tests/unit_parsers_and_ocr.test.js` | **E (QR)**, **F (OCR)** | 18 QR cases (vCard, MECARD, URL, plain text, phone-only, email-only, incomplete, invalid, unsafe SSRF URL, repeated scan, multi-QR/empty/corrupt image); 18 OCR cases + labelled card benchmark dataset measuring field-level precision/recall |
| `tests/auth_and_security.test.js` | **A (Auth)**, **Phase 7** | Valid/invalid/empty logins, inactive user, token expiration, server-side logout & session invalidation, multi-session, direct URL access, CSRF/XSS/SQLi, oversized/corrupt upload rejection, rate limits, credential non-exposure |
| `tests/admin_domain.test.js` | **B (Salespeople)**, **C (Exhibitions)**, **D (Products)** | Exhibition-level access enforcement, invalid date range (`start > end`), `cancelled` & archived exhibitions, protection against deleting exhibitions with enquiries, product historical snapshot preservation after product edits/deactivation |
| `tests/enquiry_and_whatsapp.test.js` | **G (Form)**, **H (Products)**, **I (Submit)**, **J (WhatsApp)** | Duplicate enquiry detection (`409` vs confirmed), idempotency key double-submit prevention, concurrent `ENQ-YYYY-XXXX` generation, transaction rollback on failure, unapproved template blocking, Meta API failure/timeout/429 handling (enquiry still saved!), duplicate webhook idempotency, retry without duplicating sent messages, consent enforcement |
| `tests/analytics_and_exports.test.js` | **K (Admin Enquiries)**, **L (Dashboard)**, **M (Reports)** | Pagination, sorting, WA status filter, CSV + XLSX export cell accuracy, independent SQL verification of every KPI/chart/report total (Total, Today, WA sent/failed, QR/OCR/Manual split, Product/Salesperson/Exhibition, Daily/Monthly trends) |
| `tests/e2e_workflows.test.js` | **N (UI & Responsive)**, **O (Perf/Recovery)**, **Phase 9** | Full lifecycle E2E: Admin creates exhibition -> adds salesperson -> assigns -> creates products -> Salesperson logs in -> Home -> Scans -> Reviews -> Selects products -> Submits -> WhatsApp triggered -> Admin inspects, adds follow-up/note, exports CSV & Excel. Tested across Desktop (`1440x900`), Laptop (`1280x800`), Tablet (`768x1024`), Android (`360x800`), iPhone (`390x844`), keyboard accessibility, loading/error/empty states, and API response time budgets |

---

## 3. Execution & Reporting Standards

- Zero skipped/relaxed assertions; every failure blocks promotion until fixed.
- Generate `QA_TEST_CASES.md` documenting Test ID, Module, Scenario, Preconditions, Steps, Expected Result, Actual Result, Pass/Fail, and Notes.
- All dashboard & report numbers verified against independent direct SQL queries in automated assertions.
