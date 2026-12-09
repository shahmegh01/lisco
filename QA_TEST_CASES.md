# QA TEST CASES & VERIFICATION REPORT (MODULES A–O)

**Execution Date:** 2026-12-09  
**Automated Regression Command:** `npm test`  
**Overall Automated Result:** **37 / 37 passed, 0 failed, 0 skipped** (`23,770.97 ms`)  
**Execution Environment:** Windows Host, Node.js `v26.13.0`, SQLite runtime (`data/exhibition.db` & isolated per-suite test DBs), WhatsApp `sandbox` mode, headless Chromium via `playwright-core`.

> [!NOTE]
> Cases marked **UNVERIFIED** depend on external runtime environments unavailable on this local workstation (MySQL Server, live Meta Cloud API credentials, or physical Android SDK/device). Cases executed against local SQLite, sandbox WhatsApp transport, and headless Chromium reflect actual measured results.

---

## Module A — Authentication & Session Security
| Test ID | Scenario | Preconditions | Test Steps | Expected Result | Actual Result | Status | Evidence / Ref |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **QA-A-01** | Valid Admin login | Seeded admin account exists | `POST /api/auth/login` with valid admin credentials | Returns `200`, signed JWT, `role: 'admin'` | `200` with JWT & user profile | **PASS** | `tests/api.test.js`, `tests/security_and_backend.test.js` (`L30`) |
| **QA-A-02** | Valid Salesperson login & assigned exhibition scoping | Active salesperson assigned to specific exhibition(s) | `POST /api/auth/login` with salesperson credentials | Returns `200`, JWT, only assigned exhibitions | `200`, only assigned exhibitions returned | **PASS** | `tests/api.test.js`, `tests/p2_salesperson_pwa.test.js` (`P2-4`) |
| **QA-A-03** | Invalid credentials & empty payload | Running auth API | `POST /api/auth/login` with wrong password or missing fields | Returns `400`/`401` without leaking details | Rejected with HTTP `401`/`400` | **PASS** | `tests/api.test.js`, `tests/security_and_backend.test.js` (`L30`) |
| **QA-A-04** | Inactive salesperson login & active JWT revocation | Salesperson deactivated via `PATCH /api/salespeople/:id/toggle` | Attempt API call with existing salesperson JWT & fresh login | Existing JWT immediately rejected (`401`); re-login blocked | Both existing JWT & new login blocked | **PASS** | `tests/api.test.js`, `tests/security_and_backend.test.js` (`L40`) |
| **QA-A-05** | Server-side logout & session tracking | Logged-in user with active session `jti` | `POST /api/auth/logout`, then replay same JWT on `GET /api/auth/me` | `authentication_sessions.revoked_at` set; replay returns `401`; `last_login_at` recorded | Session revoked; replay rejected (`401`) | **PASS** | `tests/p0_integrity.test.js` (`P0-2`) |
| **QA-A-06** | Unauthenticated direct API access & RBAC | No token or salesperson token on admin route | Request `/api/reports/dashboard` unauthenticated & as salesperson | Unauthenticated -> `401`; Salesperson -> `403` | `401` and `403` enforced | **PASS** | `tests/security_and_backend.test.js` (`L25`, `L30`) |
| **QA-A-07** | Login brute-force rate limiting | `AUTH_MAX_ATTEMPTS` configured | Repeated failed `POST /api/auth/login` calls | Triggers HTTP `429` throttling | Returns `429` after threshold | **PASS** | `tests/security_and_backend.test.js` (`L40`) |

---

## Module B — Salesperson Management & Isolation
| Test ID | Scenario | Preconditions | Test Steps | Expected Result | Actual Result | Status | Evidence / Ref |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **QA-B-01** | Admin creates & edits salesperson + exhibition assignment | Admin logged in | `POST /api/salespeople`, `PUT /api/salespeople/:id` with assignments | Salesperson created with bcrypt hash and assignments | `201` created & visible in Admin UI | **PASS** | `tests/api.test.js`, `tests/ui_e2e.test.js` (`UI L100`) |
| **QA-B-02** | Admin inspects salesperson detail & activity logs | Admin logged in, salesperson has enquiries/logins | `GET /api/salespeople/:id` | Returns profile, assigned exhibitions, performance breakdown, recent enquiries, activity logs | `200` with accurate DB counts & logs | **PASS** | `tests/p1_crm_and_reports.test.js` (`P1-4`) |
| **QA-B-03** | Cross-salesperson & cross-exhibition data isolation | Two salespeople on different exhibitions | Salesperson A queries `GET /api/exhibitions`, `GET /api/enquiries/:bId`, `POST /api/enquiries` on unassigned exhibition | Sees only own enquiries & assigned exhibitions; others return `403` | Cross-access strictly denied with `403` | **PASS** | `tests/p0_integrity.test.js` (`P0-3`), `tests/p2_salesperson_pwa.test.js` (`P2-4`), `L35` |

---

## Module C — Exhibition Management
| Test ID | Scenario | Preconditions | Test Steps | Expected Result | Actual Result | Status | Evidence / Ref |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **QA-C-01** | Date range & status validation | Admin logged in | `POST /api/exhibitions` with `start_date > end_date` | Rejected with `400` validation error | Returns `400` | **PASS** | `tests/p0_integrity.test.js` (`P0-3`) |
| **QA-C-02** | Prevent submission to non-active exhibition (`upcoming` / `completed` / `cancelled`) | Upcoming/completed exhibition exists | Salesperson attempts `POST /api/enquiries` for non-active exhibition | Rejected with `400` | Returns `400` | **PASS** | `tests/p0_integrity.test.js` (`P0-3`) |
| **QA-C-03** | Protect exhibitions with enquiries & support soft archival | Exhibition has existing enquiries | Attempt `DELETE /api/exhibitions/:id`, then `PATCH /api/exhibitions/:id/archive` | `DELETE` blocked (`400`); `archive` sets `archived_at` cleanly | Delete blocked (`400`), soft archive succeeds (`200`) | **PASS** | `tests/p0_integrity.test.js` (`P0-3`) |

---

## Module D — Products & Catalogue
| Test ID | Scenario | Preconditions | Test Steps | Expected Result | Actual Result | Status | Evidence / Ref |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **QA-D-01** | Product/category CRUD, PNG upload & XSS SVG rejection | Admin logged in | Upload valid PNG & SVG `<script>` payload via `POST /api/products` | PNG succeeds; SVG/HTML rejected (`400`) | Valid PNG saved, SVG blocked (`400`) | **PASS** | `tests/security_and_backend.test.js` (`L50`) |
| **QA-D-02** | Product price validation & single product lookup | Admin logged in, product exists | `PUT /api/products/:id` with negative price (`-10`); `GET /api/products/:id` | Negative price -> `400`; `GET` returns product (`403`/`404` if inactive for rep) | Negative rejected (`400`); `GET` verified | **PASS** | `tests/p1_crm_and_reports.test.js` (`P1-1`) |
| **QA-D-03** | Historical enquiry snapshot preservation | Enquiry created referencing product A | Admin modifies product A price/name and deactivates product A; inspect historical enquiry | Enquiry retains original snapshot `product_name`, `sku`, `unit_price` | Historical snapshot unchanged | **PASS** | `tests/p0_integrity.test.js` (`P0-4`) |

---

## Module E — QR Scanning & URL Crawler
| Test ID | Scenario | Preconditions | Test Steps | Expected Result | Actual Result | Status | Evidence / Ref |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **QA-E-01** | Valid vCard, MECARD, JSON, phone-only (`tel:`), email-only (`mailto:`) QR parsing | Authenticated session | Call `parseRawText` & `POST /api/scan/parse-text` | Structured fields + `city/state/country/pincode` extracted; `fieldSources` tagged `'extracted'` | All formats parsed; `'extracted'` provenance enforced | **PASS** | `tests/api.test.js`, `tests/p2_salesperson_pwa.test.js` (`P2-2`), `L80` |
| **QA-E-02** | Incomplete, damaged, gibberish, and empty QR payloads | Authenticated session | Submit `MECARD:N:Only Name;;`, damaged vCard `TEL:+9198`, `"###@@@999$$$"`, `""` | Incomplete/damaged extract partial valid fields safely (<7-digit phone ignored); empty returns `400` | Handled without crashes; empty returns `400` | **PASS** | `tests/p3_qa_suite.test.js` (`P3-2`) |
| **QA-E-03** | Public URL digital card auto-crawl & SSRF protection | Mock/public HTML & SSRF IP probes | Crawl valid HTML/vCard link; attempt `127.0.0.1`, `localhost`, `169.254.169.254`, `192.168.1.10`, `file://` | Public pages extracted cleanly; all private/loopback/non-HTTP URLs rejected | SSRF blocked cleanly; Python stdlib & Node crawlers verified | **PASS** | `tests/security_and_backend.test.js` (`L100+`), `tests/p3_qa_suite.test.js` (`P3-2`) |
| **QA-E-04** | Physical hardware camera QR stream on Android stall device | Physical mobile browser + camera | Open camera on `/app` and hold printed QR code | Continuous frame decode via `jsQR` fills visitor review | Automated test mocks disabled camera; **requires physical camera test** | **UNVERIFIED** | Hardware camera fallback (`Upload Image` / error notice) verified in `UI L60` |

---

## Module F — Business Card OCR & Measured Corpus Accuracy
| Test ID | Scenario | Preconditions | Test Steps | Expected Result | Actual Result | Status | Evidence / Ref |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **QA-F-01** | Labeled 5-card PNG OCR benchmark (`tesseract.js`) | Authenticated `/api/scan/ocr-image` | Render 5 realistic card PNGs (horizontal, multi-line NCR, contact-first reversed, multi-phone/email, 4°-tilted noisy low-contrast scan) -> OCR API | Extracts available fields (`contactName`, `companyName`, `mobile`, `email`, `website`, `address`); marks all fields `extracted` (never `verified`) | **28 / 30 fields matched (`93.3%`)**; Cards 1–4 `6/6` (`94%` conf); Card 5 noisy tilted `4/6` (`78%` conf, missed `email` & `website`) | **PASS** | `tests/p3_qa_suite.test.js` (`P3-1`), `tests/ui_e2e.test.js` (`UI L60`) |
| **QA-F-02** | Blank, corrupted image bytes, oversized (>8 MB), and non-image MIME | Authenticated `/api/scan/ocr-image` | Upload blank white PNG, corrupted binary `.png`, `8 MB + 512 B` buffer, and `application/pdf` | Blank returns `200` empty fields without crash; corrupted bytes, oversized file & `.pdf` return HTTP `400` JSON without worker crash | Magic-header check & error handler reject invalid bytes/MIME/size cleanly with `400` | **PASS** | `tests/p3_qa_suite.test.js` (`P3-1`), `tests/p2_salesperson_pwa.test.js` (`P2-2`) |

---

## Module G — Visitor Information Review & Provenance
| Test ID | Scenario | Preconditions | Test Steps | Expected Result | Actual Result | Status | Evidence / Ref |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **QA-G-01** | Provenance distinction (`Extracted` vs `Manual` vs `Verified` vs `Missing`) | Logged-in rep on `/app` Screen 4 | Run QR/OCR extraction -> inspect badge -> edit field manually -> click `Verify` button | Extracted stays amber `EXTRACTED` (never silently `VERIFIED`), user edits switch to `MANUAL`, `Verify` marks green `VERIFIED` | All 4 provenance transitions verified in browser & payload | **PASS** | `tests/ui_e2e.test.js` (`UI L60`), `tests/p2_salesperson_pwa.test.js` (`P2-3`) |
| **QA-G-02** | Validation of required fields, phone length, email & Unicode long company | API & Screen 4 | Submit empty company, 5-digit mobile, invalid email -> then valid `Müller & Söhne` long Unicode name | Invalid cases rejected cleanly (`400` / inline alert); Unicode name saved & CSV-exported accurately | Validated & Unicode preserved | **PASS** | `tests/p3_qa_suite.test.js` (`P3-3`), `tests/ui_e2e.test.js` (`UI L60`) |

---

## Module H — Product Selection
| Test ID | Scenario | Preconditions | Test Steps | Expected Result | Actual Result | Status | Evidence / Ref |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **QA-H-01** | Active-only catalogue filtering, search, category pills & quantities | Salesperson in `/app` Screen 5 | Filter by category, search SKU/name, increment qty, add notes, navigate back to Screen 4 & resume | Selected count & quantities update accurately; draft preserved across back-navigation & tab switch | Verified across Screen 2/4/5/6 round-trip | **PASS** | `tests/ui_e2e.test.js` (`UI L60`) |
| **QA-H-02** | Reject invalid quantity (`0`) or deactivated product on submit | API `/api/enquiries` | Submit `quantity: 0` or inactive `product_id` | Rejected with `400` | Returns `400` | **PASS** | `tests/p3_qa_suite.test.js` (`P3-3`), `tests/security_and_backend.test.js` (`L50`) |

---

## Module I — Enquiry Submission, Idempotency & Offline Resilience
| Test ID | Scenario | Preconditions | Test Steps | Expected Result | Actual Result | Status | Evidence / Ref |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **QA-I-01** | Idempotency key replay & duplicate visitor confirmation (`409`) | Active exhibition & product | Submit with `idempotency_key` twice; submit duplicate phone with new key | Same key replays `200 idempotentReplay: true`; new key duplicate returns `409 requiresConfirmation` unless confirmed | Unique code generated once; duplicate prompt enforced | **PASS** | `tests/p0_integrity.test.js` (`P0-4`), `tests/p2_salesperson_pwa.test.js` (`P2-3`) |
| **QA-I-02** | Network loss during submit, draft preservation & reconnect retry | Salesperson in `/app` Screen 6 | Set browser offline (`setOffline(true)`), click Submit, navigate to Home & resume, reconnect, click Submit | Offline fails honestly without fake success, draft preserved in `sessionStorage`, reconnect retry saves **1** enquiry | Verified `0` duplicates and honest retry recovery | **PASS** | `tests/p3_qa_suite.test.js` (`P3-5`) |

---

## Module J — WhatsApp Business Integration
| Test ID | Scenario | Preconditions | Test Steps | Expected Result | Actual Result | Status | Evidence / Ref |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **QA-J-01** | Approval enforcement, failure resilience & duplicate retry guard | Unapproved template / simulated unreachable Meta endpoint | Dispatch enquiry when Meta cloud fails; retry `POST /api/whatsapp/logs/:id/retry`; replay retry on already-sent log | Enquiry still saved (`201`); WhatsApp failure logged truthfully; already-sent retry blocked (`409`) | Enquiry preserved; truthful `failed` & `queued` states; retry `409` enforced | **PASS** | `tests/p0_integrity.test.js` (`P0-5`) |
| **QA-J-02** | Webhook signature verification & monotonic status updates | `WHATSAPP_APP_SECRET` / `verify_token` | Send `GET /api/whatsapp/webhook` verify + HMAC-signed status callbacks (`sent` -> `delivered` -> `read` + out-of-order replay) | Verified callbacks advance status monotonically without regression | Monotonic transitions verified | **PASS** | `tests/p0_integrity.test.js` (`P0-5`) |
| **QA-J-03** | Live Meta Cloud Graph API delivery to handset | Valid `WHATSAPP_PHONE_NUMBER_ID` & `ACCESS_TOKEN` | Trigger live delivery against Meta `v20.0` endpoint | Customer handset receives approved Meta template | Live Meta credentials not configured on test workstation (`sandbox` used) | **UNVERIFIED** | Marked unverified for production rollout |

---

## Module K — Admin Enquiry Management
| Test ID | Scenario | Preconditions | Test Steps | Expected Result | Actual Result | Status | Evidence / Ref |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **QA-K-01** | Search, multi-filter, pagination boundary & safe sorting | Admin logged in | Test `page=9999&limit=2000&sortBy=DROP_TABLE`; filter by WA status & chip | Invalid sort ignored safely, `limit` clamped to `500`, empty page returns `[]` cleanly | Pagination & filters verified | **PASS** | `tests/p1_crm_and_reports.test.js` (`P1-2`), `tests/p3_qa_suite.test.js` (`P3-3`) |
| **QA-K-02** | CRM Slide-Over Drawer: Edit visitor details, follow-ups, notes & audit history | Admin inspecting enquiry | Edit visitor details (`PUT /api/enquiries/:id`), add follow-up (`POST /followups`), add note (`POST /notes`) | Changes persisted with diff logged in `activity_logs` & shown in History tab | Verified end-to-end via API & Drawer UI | **PASS** | `tests/p1_crm_and_reports.test.js` (`P1-3`), `tests/ui_e2e.test.js` (`UI L100`) |
| **QA-K-03** | CSV & Excel export + formula injection neutralization | Enquiries including `=CMD\|...` or XSS payloads | Download `/export/excel` & `/export/csv` | Dangerous leading formula characters neutralized with leading `'`; valid XLSX/RFC-4180 CSV | Formula cells prefixed with `'` cleanly | **PASS** | `tests/security_and_backend.test.js` (`L60`), `tests/p1_crm_and_reports.test.js` (`P1-2`) |

---

## Module L & Module M — Dashboard & Reports Analytics Consistency
| Test ID | Scenario | Preconditions | Test Steps | Expected Result | Actual Result | Status | Evidence / Ref |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **QA-LM-01** | Dashboard KPIs & Analytics totals match independent direct SQL queries | Populated DB across exhibitions & salespeople | Fetch `GET /api/reports/dashboard` and `GET /api/reports/analytics` with filters and compare to raw `SELECT COUNT(*)` SQL queries | Exact match across `totalEnquiries`, `todayEnquiries`, `whatsappSent`, `whatsappFailed`, `scanBreakdown`, `exhibitionStats`, `productStats`, `salespersonStats` | 100% SQL parity confirmed | **PASS** | `tests/p1_crm_and_reports.test.js` (`P1-4`) |
| **QA-LM-02** | Empty date-range boundary consistency & multi-sheet Excel report | Admin logged in | Query future range `2099-01-01`..`2099-01-02`; fetch `/api/reports/export/excel` | Future range returns `0` cleanly across both endpoints; `.xlsx` parses cleanly | Verified zeroed metrics & valid Excel export | **PASS** | `tests/p3_qa_suite.test.js` (`P3-3`), `tests/security_and_backend.test.js` (`L100`) |

---

## Module N — UI, Responsive Design & Accessibility
| Test ID | Scenario | Preconditions | Test Steps | Expected Result | Actual Result | Status | Evidence / Ref |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **QA-N-01** | Multi-viewport zero horizontal overflow & XSS safety | Chrome headless | Exercise Portal (`1440`, `390`), Salesperson PWA (`360x740`, `390x844`, `768x1024`), Admin (`1440x900`, `768x1024`, `390x844`) with `<img onerror>` payload | `0` horizontal overflow, `0` console/page/HTTP errors, XSS payload never executed | Passed across all tested viewports | **PASS** | `tests/ui_e2e.test.js` (`UI L20`, `L60`, `L100`) |
| **QA-N-02** | Labels, `lang="en"`, `alt` attributes, ARIA dialogs, Tab order & Escape focus restore | Chrome headless on `/app` & `/admin` | Audit `<label for>`, `role="dialog"`, `aria-modal`, `img[alt]`, `Tab` key & `Escape` closing Admin modal | `0` missing `alt`, dialogs have `role="dialog"` + `aria-modal="true"`, `Escape` closes modal & restores focus to trigger | Passed across Admin & Salesperson UI | **PASS** | `tests/p3_qa_suite.test.js` (`P3-4`) |

---

## Module O — Performance, Concurrency & Target Environment Checks
| Test ID | Scenario | Preconditions | Test Steps | Expected Result | Actual Result | Status | Evidence / Ref |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **QA-O-01** | Dashboard, paginated list & CSV export response latencies | Live SQLite DB | Time `GET /reports/dashboard`, `GET /enquiries?page=1&limit=20`, `GET /enquiries/export/csv` | Under `1000 ms` local latency budget | Measured: Dashboard **`13.42 ms`**, List **`11.77 ms`**, CSV **`8.10 ms`** | **PASS** | `tests/p3_qa_suite.test.js` (`P3-6`) |
| **QA-O-02** | 10 concurrent mixed read/write operations | Active exhibitions & 3 salesperson JWTs | Launch `5` parallel reads + `5` simultaneous `POST /api/enquiries` via `Promise.all` | `0` SQLite lock/5xx errors; `5` distinct `ENQ-YYYY-XXXX` IDs generated | `0` errors; `5/5` unique codes; latency min `158.84 ms`, avg `164.85 ms`, max `169.11 ms` | **PASS** | `tests/p3_qa_suite.test.js` (`P3-6`), `tests/p0_integrity.test.js` (`P0-4`) |
| **QA-O-03** | Seed separation & non-destructive startup | Fresh DB (`AUTO_SEED=false`) & populated DB | Start with `AUTO_SEED=false`; run `seedInitialData()` twice | `0` seeded users on startup; re-seed preserves custom records | Verified cleanly in subprocess & CLI (`npm run seed`) | **PASS** | `tests/p2_salesperson_pwa.test.js` (`P2-1`) |
| **QA-O-04** | MySQL 8.0+ runtime execution | Live MySQL server with `DB_CLIENT=mysql` | Boot server & run migrations against MySQL | All migrations & queries succeed identically to SQLite | MySQL server not installed on local workstation | **UNVERIFIED** | Requires staging MySQL verification |
| **QA-O-05** | Android APK build & native WebView camera permissions | Android SDK / Android Studio | Build `android/` project and verify camera/OCR on Android hardware | APK compiles & captures card via camera | Android SDK not installed on local workstation | **UNVERIFIED** | `android/` source scaffold untested locally |
