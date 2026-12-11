# LeadPro QA Audit Report

| | |
| --- | --- |
| Application | LeadPro, Digital Exhibition Lead Management System (`shahmegh01/lisco`, `main` @ `1386f40`) |
| Audit date | 11 December 2026 |
| Environment | macOS 14, Node v26.8.1, Chrome (Playwright-core 1.65), Lighthouse 12 |
| Target | `http://localhost:3100` (port 3000 was taken by another local app), SQLite scratch database seeded with `npm run seed`, WhatsApp in `sandbox` mode |
| Branch with fixes | `qa/audit-fixes` (local, not committed or pushed) |

## 1. Project overview

LeadPro captures exhibition stall enquiries. A salesperson uses the mobile web app (`/app`) to scan a visiting card (OCR), a QR code, or type the visitor in by hand. They tag the products the visitor asked about and submit. The server stores the enquiry and sends a WhatsApp follow-up from an approved template. Admins use the CRM (`/admin`) to manage enquiries, follow-ups, notes, salespeople, exhibitions, the product catalogue, WhatsApp templates and logs, and reports and exports.

## 2. Technologies identified

| Layer | Technology |
| --- | --- |
| Backend | Node.js 22+ and Express 4. A single process serves both the API and the static frontend. |
| Database | SQLite (`node:sqlite`) by default, with a MySQL 8 adapter (`mysql2`). Additive migrations live in `server/migrations`. |
| Auth | JWT (HS256, 24 h) backed by a revocable `authentication_sessions` table. Roles are `admin` and `salesperson`. The app forces a password change on generated passwords. Login is rate-limited per IP, in memory. |
| Frontend | Vanilla JS single-page screens (`public/js/admin.js`, `public/js/app.js`) with a shared CSS theme. It is a PWA with a manifest and a network-first service worker. |
| Scanning | `tesseract.js` (server-side OCR), `jsQR` (client), and a URL crawler with SSRF guards (`py_crawler.py` with a Node fallback). |
| Integrations | Meta WhatsApp Cloud API v20 or a sandbox transport. The webhook verifies HMAC-SHA256 signatures. |
| Exports | ExcelJS (.xlsx) and CSV. |
| Tests | `node:test` and `playwright-core` driving system Chrome. 21 existing files, 77 tests. |

API surface: 48 endpoints across `auth`, `scan`, `exhibitions`, `salespeople`, `categories/products`, `enquiries` (plus notes, follow-ups, products, status, exports), `whatsapp` (templates, logs, settings, webhook), `reports`, and `health`.

## 3. Pages and routes tested

- **Portal** `/`: all links and anchors, at 8 viewport widths.
- **Admin CRM** `/admin`: login; Dashboard, Enquiries (filters, search, sort, pagination, detail drawer, edit, products, notes, follow-ups, history, status), Salespeople, Exhibitions, Products and categories, WhatsApp (templates, logs, settings), Reports, and exports. Tested at desktop width and through the mobile menu.
- **Stall app** `/app` (`/sales`): login, Home, capture (manual, QR text, demo OCR card), visitor review, products, confirm, success, My Enquiries, and the detail modal with edits. Tested at 320, 375, 390 and 430 px.
- **API**: every endpoint above, including role checks, cross-user access, validation, injection, oversized payloads, SSRF and rate limits.
- **Static files**: `manifest.json`, `sw.js`, `favicon.ico`, vendor scripts, and checks that `.env`, source and database files are not served.

## 4–7. Test totals

| Suite | Cases | Before fixes | After fixes |
| --- | ---: | --- | --- |
| Exploratory (API probes and browser scripts, run by hand) | 86 | 46 pass / **40 fail** | 83 pass / **3 fail** (remaining issues below) |
| Existing project suite, `npm test` | 77 | macOS default: 51 pass / **25 fail** / 1 skipped (Chrome not found)<br>With `CHROME_PATH` set: 76 pass / 1 fail (flaky PROD20) | **77 / 77 pass** (no `CHROME_PATH` needed) |
| New QA suite, `npm run test:qa` (`tests/qa/`) | 60 | written alongside the fixes | **60 / 60** against the running site, **60 / 60** isolated |
| **Total** | **223** | | **220 pass / 3 fail** |

**Blocked or not tested** (these need infrastructure or credentials I don't have, so they are not marked as passed):

- MySQL runtime. Everything ran on SQLite. The fixes use `changes` and `ER_DUP_ENTRY`, which are mapped for both adapters, but MySQL itself was not exercised.
- Live Meta WhatsApp Cloud delivery and real webhook callbacks.
- The Android APK wrapper.
- Camera capture on a physical phone over HTTPS. The existing `ui_camera` tests use Chrome's fake camera.
- OCR accuracy on real visiting cards. Only the demo card and the existing OCR corpus tests ran.
- Password reset by email. There is no such feature; admins reset passwords.

The complete case list, with results before and after the fixes, is in [`test-cases.json`](test-cases.json) and [`test-cases.csv`](test-cases.csv).

## 8. Bugs by severity

26 bugs were confirmed by reproducing them against the running app, and all 26 were fixed. 11 further items are reported but not fixed (section 15).

| Severity | Found | Fixed |
| --- | ---: | ---: |
| Critical | 0 | — |
| High | 2 | 2 |
| Medium | 11 | 11 |
| Low | 13 | 13 |

### High

**QA-001: Another salesperson's enquiry can be read by replaying its idempotency key**
- *Where:* `POST /api/enquiries` ([server/routes/enquiries.js](../server/routes/enquiries.js))
- *Steps:* Rahul submits an enquiry with `idempotency_key = K`. Neha then POSTs any enquiry with the same `K`.
- *Expected:* Neha gets no data.
- *Actual:* `200` with Rahul's full enquiry: visitor name, mobile, email, products and WhatsApp log. The replay lookup ignored who sent the request.
- *Exploitability:* Keys come from the client, so anyone who can see or guess one (logs, a shared device, a predictable generator) can read the record.
- *Fix:* Replays are served only to the key's owner. Anyone else gets `409`, and no visitor data is returned.
- *Evidence:* EX-AUTH-12; test `QA-001`.

**QA-003: An admin password reset does not end the salesperson's existing sessions**
- *Where:* `PUT /api/salespeople/:id`
- *Steps:* Priya signs in. The admin resets Priya's password. Priya's old token is used again.
- *Expected:* `401`.
- *Actual:* `200`. The old session stays valid for up to 24 h, so a reset made because a phone was lost or a password leaked does not lock out whoever holds the old session.
- *Fix:* A password reset revokes all of that user's sessions.
- *Evidence:* EX-AUTH-15; test `QA-003`.

### Medium

| ID | Page / component | Steps | Expected | Actual (before) | Fix |
| --- | --- | --- | --- | --- | --- |
| QA-002 | Admin › Salespeople; `POST`/`PUT /api/salespeople` | Create a rep with password `1` | Same policy as change-password (≥10 characters, a letter and a number) | `201`; the rep signs in with `1` and is never asked to change it | Policy enforced on create and reset; `minlength` and a hint added to the form |
| QA-004 | Stall app › Visitor review ([public/js/app.js](../public/js/app.js) `phoneProblem`) | Leave the mobile empty, or type `abc`, then Continue | Blocked with a message | Allowed through; the error only appears at final submit, after products are picked (a value with no digits returned "no problem") | Empty and letter-containing numbers are blocked with a clear message; no duplicate WhatsApp error |
| QA-005 | `POST`/`PUT /api/enquiries` | `mobile: "call me 9000000002 thanks"` | `400` | `201`; stored as the mobile and used as the WhatsApp recipient | Letters rejected in mobile and WhatsApp numbers |
| QA-006 | `PUT /api/enquiries/:id` | Edit `contact_name` to 10,000 characters, `notes` to 1 MB | `400`, the same limits as create | `200`, saved | The create limits now apply on edit, with type checks |
| QA-007 | Stall app › My Enquiries (screenshot `pwa-history-longtext-overflow-375.png`) | View a visitor with a long unbroken name or email at 320–430 px | Text wraps | The page becomes 98,656 px wide and scrolls sideways | `.card { overflow-wrap: break-word }` |
| QA-008 | Notes and follow-ups API | Post a 2 MB note; `scheduled_at: "not-a-date"`; PATCH `outcome: 5` | `400` | `201` / `201` / `400 "(outcome ?? …).trim is not a function"` | 2,000-character limits, date validation, type checks |
| QA-009 | `POST /api/enquiries` | The same product twice; quantity `1.5`; 100 KB requirement note | `400` (the edit endpoint already refuses these) | `201`; quantity silently floored; note stored | Same rules as the edit endpoint; at most 50 lines |
| QA-010 | CSV and Excel exports | Designation `-2+3+cmd\|' /C calc'!A0`, notes `+SUM(1,2)` | Neutralised with a leading `'` | Exported raw; only `= @ tab CR` were guarded | `+` and `-` are guarded too, while plain phone numbers like `+91 98…` stay readable |
| QA-011 | `POST`/`PUT /api/salespeople` | Email `notanemail`; username `has space <b>`; username equal to another user's email; unknown exhibition id | `400`/`409` | `201` / `201` / `201` / `400 "FOREIGN KEY constraint failed"`. A username that equals another account's email makes sign-in by that email ambiguous | Email format check; username `[a-z0-9._-]{3,60}`; cross-field collision check; exhibition ids validated |
| QA-024 | Admin › Reports at ≤720 px (`admin-reports-overflow-375-before.png`) | Open Reports on a phone | Tables scroll inside their cards | Page 227–282 px too wide. The `.grid-2` mobile track was `1fr` (auto minimum), so the table's `.table-wrap` could never scroll | `minmax(0, 1fr)`, matching the desktop rule |
| QA-026 | Test harness (10 UI test files) | `npm test` on macOS | UI tests run | 25 fail with "Chrome or Edge binary must be installed" although Chrome is installed; the path list had no macOS entries | macOS Chrome and Edge paths added |

QA-026 affects the test tooling, not users.

### Low

| ID | Area | Problem (before) | Fix |
| --- | --- | --- | --- |
| QA-012 | Admin forms (categories, products, exhibitions, templates, salespeople) | Non-text values returned raw errors such as `name.trim is not a function`; category and product edits accepted an empty name | Shared `server/utils/validate.js` gives clean `400`s, required names, and length caps |
| QA-013 | `GET /api/enquiries`, `/api/products` | `?search=a&search=b` returned `500 search.trim is not a function` | Repeated query parameters are ignored safely |
| QA-014 | Status PATCH; category, product and exhibition DELETE | Missing IDs returned `200 success` | `404` |
| QA-015 | Exhibitions | `2026-02-31` was accepted as a date | Real calendar dates are required (leap days still work) |
| QA-016 | WhatsApp settings | `whatsapp_mode: "garbage"` and a 100,000-character company name were saved | Mode must be `sandbox` or `cloud`; auto-send must be true or false; company name ≤120 characters |
| QA-017 | Catalog, exhibitions, salespeople | Raw `UNIQUE constraint failed: …` and `FOREIGN KEY …` messages shown to users | Friendly `409` or `400` messages |
| QA-018 | Product image upload | Only the browser-declared MIME type was checked, so SVG or script bytes named `.png` were stored. Files were left on disk when validation failed | File signature (magic bytes) checked; rejected and failed uploads are deleted |
| QA-019 | `POST /api/auth/change-password` | Unlimited guesses of the current password with a stolen session | Locked for 15 minutes after 10 wrong attempts per account |
| QA-020 | `POST /api/scan/parse-text` | Accepted and echoed 5 MB of text | Capped at 10,000 characters (a QR code holds about 4 KB) |
| QA-021 | Global error handler | 11 MB body returned `400`; bad JSON echoed parser internals; unknown `/api/*` paths returned an HTML 404 | `413` for too large; clean `400` for bad JSON; JSON `404` for unknown API paths |
| QA-022 | Stall app › My Enquiries | The "Today Only" chip rendered as an unstyled native button, because `.filter-chip` CSS lived only in `admin.html` | Chip styles moved into the shared `theme.css` |
| QA-023 | Admin mobile menu | The Menu button had no `aria-expanded` or `aria-controls` | Added and kept in sync when the menu opens and closes |
| QA-025 | SEO and performance | No meta description on `/admin` or `/app`; no `robots.txt`; `jsQR` (250 KB) and the app scripts were render-blocking (~2.2 s on a mobile profile) | Meta descriptions; `robots.txt` blocking `/api`, `/admin`, `/app`; `defer` on scripts (execution order unchanged) |

## 9. Screenshots

All are in [`screenshots/`](screenshots/). The key ones:

- `pwa-history-longtext-overflow-375.png`: QA-007 before the fix. The name runs out of the card.
- `pwa-history-longtext-overflow-375-after.png`: the same view after the fix.
- `admin-reports-overflow-375-before.png` and `admin-reports-overflow-375-after.png`: QA-024.
- `pwa-review-phone-letters-390-after.png`: QA-004, the new validation message.
- `pwa-history-today-chip-375-after.png`: QA-022.
- `admin-enquiry-drawer-xss-1366.png`: a stored `<img onerror>` payload rendered as text.
- `portal-login-*.png`, `admin-login-*.png`, `app-login-*.png`: all 8 widths.
- `admin-<view>-{375,768,1366,1920}.png`, `pwa-{home,capture,history}-{320..430}.png`: responsive evidence after the fixes.

## 10. Security findings

**Held up under test:**
- SQL injection is blocked everywhere: parameterised queries, a sort-column allowlist, and escaped `LIKE`.
- JWT `alg:none` and forged tokens are refused, and sessions are revocable.
- Role checks hold on all 30+ admin endpoints.
- A salesperson cannot read or change another salesperson's records (IDOR).
- Stored XSS renders as text in both UIs (`escapeHtml` and `safeImgUrl` are used consistently).
- The SSRF guards on the QR crawler block loopback, link-local metadata, hex and decimal IP forms, `[::1]`, DNS names that resolve to private addresses, and `file:`.
- Login is rate-limited.
- The webhook verifies HMAC signatures when `WHATSAPP_APP_SECRET` is set, and cloud mode refuses unsigned posts.
- `.env`, source and database files are not served.
- `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy` and `Permissions-Policy` headers are present.
- There are no cookies, so CSRF does not apply to the Bearer-token API.

**Fixed:** QA-001, QA-003, QA-002, QA-010, QA-018, QA-019, QA-020.

**Still open:** see section 15 (CSP, OCR throttling, token storage, sandbox webhook).

## 11. Performance findings

Lighthouse 12, before → after (full reports are in [`lighthouse/`](lighthouse/); the raw before-fix runs are in `lighthouse/before-fixes/`):

| Page | Profile | Performance | Accessibility | Best practices | SEO |
| --- | --- | --- | --- | --- | --- |
| Portal `/` | mobile / desktop | 100 → 100 / 100 → 100 | 100 | 100 | 100 |
| Admin `/admin` | mobile | 98 → 99 (FCP 2.0 s → 1.1 s) | 100 | 100 | 90 → 63* |
| Admin `/admin` | desktop | 100 | 100 | 100 | 90 → 63* |
| Stall app `/app` | mobile | **88 → 94** (FCP 3.0 s → 0.9 s) | 100 | 100 | 90 → 63* |
| Stall app `/app` | desktop | 100 | 100 | 100 | 90 → 63* |

\* The SEO drop is intentional: the new `robots.txt` tells crawlers not to index the private CRM and stall app, and Lighthouse scores that as "page is blocked from indexing". If you want these pages indexable, delete the `/admin`, `/app` and `/sales` lines from `public/robots.txt`.

CLS is 0 and TBT is 0 ms on every page.

**Not fixed:**
- No HTTP compression. Up to ~300 KB could be saved on `/app`.
- Mobile LCP on `/app` is 3.2 s, driven by the uncompressed `app.js` and `jsQR`.
- The admin "Active Exhibitions / Salespeople" lists run one query per row (N+1); this is fine at demo scale.
- The duplicate check loads every enquiry of an exhibition into memory on each submit. Worth replacing with an indexed query before large shows.

## 12. SEO and accessibility findings

- Titles are present on all pages, `lang="en"` is set, and the portal has a meta description, semantic headings, a skip link and alt text.
- Lighthouse accessibility is 100 on every page and profile.
- The keyboard-focus ring is visible on both sign-in forms (test `A11Y`).
- Added: meta descriptions on `/admin` and `/app`, `robots.txt`, and `aria-expanded` on the admin menu.
- Missing (not fixed, needs the production domain): `sitemap.xml`, a canonical URL and Open Graph tags on the portal.

## 13. Fixes implemented

On local branch `qa/audit-fixes`, uncommitted, 29 files changed. No business rules were changed, no features were removed, and no environment or production config was touched.

- `server/utils/validate.js` (new): shared text, length, date, password and duplicate-error helpers.
- `server/routes/enquiries.js`: QA-001, 005, 006, 008, 009, 010, 013, 014.
- `server/routes/salespeople.js`: QA-002, 003, 011, 012, 017.
- `server/routes/catalog.js`: QA-012, 013, 014, 017, 018.
- `server/routes/exhibitions.js`: QA-012, 014, 015, 017.
- `server/routes/whatsapp.js`: QA-012, 016.
- `server/routes/auth.js`: QA-019. `server/routes/scan.js`: QA-020. `server/index.js`: QA-021.
- `public/js/app.js`: QA-004. `public/js/admin.js`: QA-002 form hint, QA-023.
- `public/css/theme.css`: QA-007, 022, 024. `public/admin.html`, `public/app.html`: QA-025. `public/robots.txt` (new).
- `tests/*.test.js` (10 files): QA-026.
- `tests/qa/` (new, 6 files) and the `test:qa` script in `package.json`.

**One behaviour change to know about:** admin edits to a salesperson now validate the username and email, so a rep whose existing username breaks the new rule (for example one containing a space) must have it corrected before other edits to that rep will save.

## 14. Regression results

| Run | Result |
| --- | --- |
| `npm test` after all fixes | **77 / 77 pass**, 0 fail, 0 skipped. Run twice; the second run came after the last CSS change. |
| `npm run test:qa`, isolated (own server on a temporary database) | **60 / 60** |
| `QA_BASE_URL=http://localhost:3100 npm run test:qa` (the running site) | **60 / 60** |
| Browser sweep, 8 widths × portal/admin/app plus signed-in admin (4 widths) and app (4 widths) | 0 console errors, 0 failed requests, 0 page errors, 0 XSS dialogs, 0 horizontal overflow |

To run the QA suite against your own running copy:

```bash
QA_BASE_URL=http://localhost:3000 QA_ADMIN_PASSWORD=<admin pw> QA_SALES_PASSWORD=<rep pw> npm run test:qa
```

It needs the seeded accounts (`admin`, `rahul`, `priya`, `arjun`, `neha`) and **writes test records** (enquiries, reps, products, categories, exhibitions), so point it only at a local or demo database. With no `QA_BASE_URL` it starts its own server on a throwaway database.

## 15. Remaining issues (reported, not fixed)

| ID | Severity | Issue | Why it was not fixed / recommendation |
| --- | --- | --- | --- |
| QA-R01 | Medium | No gzip/brotli compression | Enable it on the Nginx/Caddy reverse proxy the README already requires, or add the `compression` middleware (a new dependency, so your call). |
| QA-R02 | Medium | No Content-Security-Policy or HSTS | The UI uses many inline `style=` attributes, so a CSP needs `style-src 'unsafe-inline'` or a refactor. Set HSTS at the TLS proxy. |
| QA-R03 | Medium | `POST /api/scan/ocr-image` starts a new Tesseract worker per request with no rate limit | Any signed-in rep can saturate the CPU. Add a per-user limit or a small worker pool. |
| QA-R04 | Medium | Accounts created by an admin are not forced to change their password at first sign-in, unlike seeded accounts | **Business decision.** The fix is one flag (`must_change_password = 1` on create and reset) if you want it. |
| QA-R05 | Low | The stall app only accepts Indian mobile numbers (10 digits starting 6–9, or +91), while the API accepts any 7–15 digit international number | **Business decision.** Foreign visitors cannot be entered from the phone app. |
| QA-R06 | Low | No `sitemap.xml`, canonical URL or Open Graph tags | Needs the production domain. |
| QA-R07 | Low | Existing test `UI PROD20` timed out once under full-suite load, then passed in every later run | A timing-sensitive wait in `tests/ui_product_edit.test.js:200`; not a product bug. |
| QA-R08 | Low | In `sandbox` mode with no `WHATSAPP_APP_SECRET`, anyone can POST delivery-status updates to `/api/whatsapp/webhook` | By design for local demos (cloud mode refuses). Make sure production uses `cloud` with the app secret set. |
| QA-R09 | Low | JWTs are kept in `localStorage`, so any future XSS bug could steal them | No XSS was found. An HttpOnly cookie would mean adding CSRF protection; leave as is unless the threat model changes. |
| QA-R10 | Low | Login rate limiting is in memory, per IP | It resets on restart and is not shared across instances. Move to Redis or the database if you run more than one instance. |
| QA-R11 | Info | Product images keep their uploaded size (no resizing) | Fine at current catalogue size. |

## 16. Final QA assessment

**The core product works.** Capturing a lead on the phone, saving it, queuing WhatsApp, and admin follow-up all behave correctly end to end, including draft recovery, double-submit protection, duplicate detection, and Unicode and emoji data. The security fundamentals are good: no SQL injection, no XSS, solid role separation, and SSRF guards.

**Before this audit it was not production-ready.** It had a cross-user data leak (QA-001), password resets that didn't end sessions (QA-003), weak validation on edits and admin forms, CSV formula injection, and two phone-width layout breaks.

**With the fixes on `qa/audit-fixes`, it is ready for a controlled production pilot**, provided that:
1. compression and HTTPS (with HSTS) are set up on the reverse proxy,
2. WhatsApp runs in `cloud` mode with `WHATSAPP_APP_SECRET` set,
3. you decide QA-R04 (force password change for admin-created reps) and QA-R05 (international numbers in the stall app), and
4. the MySQL and live WhatsApp paths, which this audit could not run, get a smoke test in the target environment.

## UI pass (2026-12-11)

A usability pass over every screen at 390 px and 1366 px. The design was kept as it was. Before and after screenshots are in `screenshots/ui-pass/`.

| Screen | Problem | Change |
|---|---|---|
| Admin › Enquiries table | At 1366 px the WhatsApp and Status pills were cut off and the Inspect button sat half outside the table | Column widths rebalanced; the button is now labelled "View" |
| Admin tables, enquiry drawer | One long company or visitor name made a row hundreds of pixels tall | Names show at most two lines and end in "…"; the full text is still in the drawer and the cell's tooltip |
| Phone app › My Enquiries, Home | Long names filled the whole card | Same two-line limit; "Inspect Details" is now "View details" |
| Phone app › Scan step | The paste-QR-text box and the sample-card buttons were always open, between the camera and the Continue button | Folded under "Paste QR text or try a sample card"; one tap opens them |
| Admin › Dashboard | The salesperson list showed every account ever made (19 rows), so the card filled the page | The first 8 rows are shown, with "Show all 19" and "Show fewer" buttons; the rows also work with the keyboard |
| Admin › Dashboard | The two date boxes had no labels, so you couldn't tell which was the start date | They are now labelled "From" and "To"; on phones each gets a full row, so the date isn't cut off |
| Admin › Enquiries and Reports filters | Fields with a label above them sat lower than fields without one | All fields line up at the bottom; on phones the Reports filters use the full width |
| Admin › Products, phone app product list | A picture that failed to load showed the browser's broken-image icon | The app icon is shown on a plain tile instead |

After the changes: `npm run test:qa` passed 60 of 60, and `npm test` passed 81 of 82. The one failure is the intermittent UI PROD20 timeout from earlier; that test file passed 3 runs out of 3 on its own. `tests/ui_e2e.test.js` now opens the folded section before it clicks the sample-card buttons. The service-worker cache name was raised to `exhibition-leadpro-v3`, so phones pick up the new CSS.

## Colour refresh (2026-12-11, branch `ui/colour-refresh`)

The site used two reds (`#B91C1C` and `#C8102E`), two dark colours (a navy and a near-black) and Tailwind's stock slate greys and status colours. It now uses one palette, applied everywhere. Before and after screenshots are in `screenshots/colour/`.

| Role | Colour |
|---|---|
| Graphite (sidebar, phone header) | `#1F1E1C`; lines `#33312D` |
| Brand red (primary buttons, current page, real failures only) | `#B3261E`; hover `#8F1D17` |
| Text | `#1C1B19` primary, `#44413C` secondary, `#6B675F` muted |
| Surfaces and lines | `#F7F6F3` page, `#FFFFFF` cards, `#EFEDE9` subtle, `#E4E1DC` and `#CFCAC3` borders |
| Status | green `#2F5D3A`, ochre `#7A5212`, brick `#8F1D17`, steel blue `#2D4A66` (each on a pale tint) |

Red is now kept for actions:
- Dashboard bars are graphite.
- Enquiry numbers are neutral code badges.
- Lead status has its own colour: new is blue, contacted is ochre, qualified is green, closed is grey.
- The "WhatsApp failed" figure turns red only when it is above zero.
- The template "Default" label is blue.

Every text colour meets WCAG AA (4.5:1). The lowest ratio is muted text on the subtle background, at 4.8:1.

### Layout fix found during this pass

The UI pass let table text break at any letter (`overflow-wrap: anywhere`). On the dashboard's recent-enquiries table, that split badges ("ma/nua/l") and phone numbers across lines. The rule now breaks only long words, and only salesperson emails and report product names may break inside a word. The WhatsApp template table and the salespeople table were also slightly too wide at 1366 px, so the pinned Actions column covered the "Default" column. Both tables now fit at 1366 px and 1920 px.

Tests: `npm test` passed 82 of 82 and `npm run test:qa` passed 60 of 60. One check in `tests/ui_e2e.test.js` expected the old sidebar colour and was updated.
