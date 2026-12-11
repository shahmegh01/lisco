# QR and OCR scanning: accuracy and timing, before and after fixes

Tested 2026-12-11 against the local app (`qa/audit-fixes` branch plus the scan fixes below,
http://localhost:3100), on a Mac (darwin arm64, Node v26) with Chrome.

- `results.json`: the run after the fixes.
- `results-before-fixes.json`: the first run.

## How it was tested

- **Test images.** 10 made-up visitors with known details (`tests/qa/scan-benchmark/people.js`).
  `make-fixtures.js` turned them into 41 QR images and 51 business-card images, each in a clean
  version and in the ways a photo at a stall goes wrong: blur, tilt, perspective, noise, dim light,
  shadow, glare, heavy JPEG, low resolution and full 12 MP phone photos.
  - QR codes come in 5 formats: vCard, MECARD, JSON, labelled text and a `wa.me` link.
  - Cards come in 5 layouts: classic, coloured banner, dark, two-column and small print.
- **QR decoding** happens in the phone's browser, so it ran in Chrome with the app's own jsQR and the
  app's own steps. Each image ran at full desktop speed and with the CPU slowed 4x, Chrome's usual
  stand-in for a mid-range phone ("phone speed" below).
- **OCR.** Each card goes through what the app now does: the image is cleaned up in the browser
  (`public/js/scan-prep.js`, timed at phone speed), then uploaded to `POST /api/scan/ocr-image`.
- **End to end.**
  - 8 images were uploaded in the real phone app (390 px viewport, phone speed) and timed until the
    review form filled in.
  - 3 live-camera scans used a fake camera feeding the real app.
  - Nothing was saved: every scan stopped at the review screen.
- **Scoring.** A field is correct only if it matches exactly, ignoring case and spacing. For the
  mobile number the last 10 digits must match. A card is **lead-ready** when the three required
  fields (name, company, mobile) are all exactly right.

Rerun with `QA_BASE_URL=http://localhost:3100 npm run bench:scan`.

## Summary

| | Before | After |
|---|---|---|
| **OCR: lead-ready cards** | 18 of 51 (35%) | **39 of 51 (76%)** |
| OCR: fields correct | 64.7% | **90.9%** |
| OCR: wrong fields with no warning | 66 fields on 31 cards | 19 fields on 14 cards |
| OCR: card words read | 81.8% | 94.9% |
| OCR: server time, median | 391 ms | 463–504 ms |
| Upload to review screen, 12 MP card photo | 4.2 s | **2.0 s** |
| Live camera, one check of a 1080p frame at phone speed | 254–322 ms | **76–99 ms** |
| `wa.me` QR link | 1.3 s | **2 ms** |
| QR: decoded / fields correct | 39 of 41 / 100% | unchanged |
| OCR without internet access | fails on first scan | works |

## What was fixed

| Problem | Fix | Where |
|---|---|---|
| Name and company swapped when the company name had no ending the parser knew | The email decides: `lakshmi.rao@mysoreprecision.com` marks "Lakshmi Rao" as the person and "Mysore Precision Tools" as the company. 22 common industry endings were also added (tools, pumps, valves, polymers…) | `server/utils/cardParser.js` |
| "Managing Director, Desai Fabrication Works" kept whole as the job title | Split into designation and company | `cardParser.js` |
| Two-column cards read straight across both columns | The server finds the gap between the columns from Tesseract's word positions and reads each column separately. The parser also splits lines at a mid-line "Tel:", "Email:" or "Web:" label, and rejoins a company name that wrapped onto the next line | `server/utils/ocrLayout.js`, `cardParser.js` |
| Look-alike letters in names ("Ananya lyer") | When a name word is one letter away from the email's spelling, the email's spelling wins | `cardParser.js` |
| Dim cards read as nothing; shadows lost half the card | The app also sends a cleaned copy, with each pixel compared with its surroundings so uneven light no longer matters. The server reads the original first and reads the cleaned copy only when that first read is weak, then keeps the better of the two. The cleaned copy won on 12 of 51 cards | `public/js/scan-prep.js`, `server/routes/scan.js` |
| Live camera checked full-resolution frames on every animation frame | At most every 120 ms, on at most 960 px of picture. It alternates between the whole frame shrunk (codes held close) and the centre at full sharpness (codes further away) | `public/js/app.js` |
| Every 12 MP upload was searched for a QR code at full size (2.6 s at phone speed) | The last search pass is capped at 2000 px | `app.js` |
| 12 MP photos uploaded and OCR'd at full size | Scaled to 1600 px in the browser first | `scan-prep.js` |
| `wa.me` links: the server fetched the WhatsApp page (1.3 s) | Skipped: the number is already in the link | `scan.js` |
| First OCR downloaded a 5 MB language file from a public CDN, so OCR failed offline | The file ships as a dependency (`@tesseract.js-data/eng`, the same file the CDN serves) and is read from disk; nothing is written to the working folder. Verified by deleting the cached copy before the final runs | `package.json`, `scan.js` |

The service worker cache was bumped to `v2` and now includes `scan-prep.js`, so installed copies of
the app pick up the new script.

## QR results

The QR results didn't change, and the fixes didn't affect QR accuracy.

- **Decoding:** 39 of 41 images decoded, all exactly right, at desktop and phone speed alike. The 2
  failures are a badly out-of-focus code (4 px blur) and a glare spot on a code with the lowest
  error-correction level (L). The same code at M or H decoded.
- **Turning text into fields:** 100% correct in all 5 formats, in 3 ms.
- **Time to decode:** median 64 ms at phone speed, p90 145 ms.
- **Upload to review screen:** 0.2–0.4 s at phone speed.

### Live camera

Time per check at phone speed:

| Camera | Before: full frame | After |
|---|---|---|
| 640×480 | 68 ms | 65 ms (unchanged, already small) |
| 1280×720 | 173 ms | 108 ms |
| 1920×1080 | 322 ms | 99 ms |

A check runs at most every 120 ms, so the page keeps time to respond between checks.

**Detection did not get worse.** This was checked across 39 code sizes and 3 positions for each of
the 7 clean codes, counting how often one check finds the code:

| Camera | Full frame (before) | Alternating checks (after) |
|---|---|---|
| 640×480 | 638/819 | 638/819 |
| 1280×720 | 706/819 | **727/819** |
| 1920×1080 | 785/819 | 775/819 |

Shrinking frames alone would have dropped 1080p detection to about 77%. Checking the centre at full
sharpness brings it back.

**Live camera in the real app, at phone speed:**

| Camera | Code size | Code found, right name filled in |
|---|---|---|
| 1080p | code 25% of frame height | 0.94 s |
| 1080p | code 50% of frame height | 0.37 s |
| 720p | code 30% of frame height | 0.25 s |

## OCR results

### Lead-ready by photo condition (5 cards each)

| Condition | Before | After |
|---|---|---|
| Flat scan | 3 | **5** |
| Phone photo on a table | 2 | 4 |
| Low resolution (500 px) | 2 | 3 |
| 1.5 px blur | 2 | 4 |
| **Tilted 8°** | 1 | **1** |
| Perspective skew | 3 | 5 |
| Grainy | 1 | 3 |
| Dim, low contrast | **0** | **5** |
| Shadow across half the card | **0** | 3 |
| JPEG quality 25 | 3 | 5 |
| 12 MP phone photo (1 card) | 1 | 1 |

### Lead-ready by layout

| Layout | Before | After |
|---|---|---|
| Classic | 7/11 | 9/11 |
| Banner | 6/10 | 9/10 |
| Dark | 5/10 | 7/10 |
| Two-column | 0/10 | 5/10 |
| Small print | 0/10 | 9/10 |

### By field (51 cards)

| Field | Correct before | Correct after |
|---|---|---|
| Contact name | 31 | **48** |
| Company | 19 | **42** |
| Designation | 27 | **48** |
| Mobile | 44 | **50** |
| Email | 29 | 40 |
| Website | 36 | 46 |
| City | 38 | 47 |
| Pincode | 40 | 50 |

### Timing

- **Server time:** median 463–504 ms across the final runs (p90 760 ms, max 873 ms), up from
  391 ms. The extra time comes from reading the cleaned copy when the first read is weak.
- **Clean-up in the browser:** 221 ms median at phone speed (p90 284 ms).
- **4 uploads at once:** about 0.6 s each, all succeeded. Server memory peaked at 269–318 MB.
- **Upload size:** the cleaned copy adds to each upload (median 275 KB in total). For a real
  12 MP phone photo (3–5 MB) the upload gets much smaller, because the photo is scaled down first.
  The test 12 MP image was an unusually small 212 KB JPEG, so it got bigger here (370 KB).

| Upload to review screen, phone speed | Before | After |
|---|---|---|
| Flat scan | 1.1 s | 1.3 s |
| Dim card | — | 1.3 s, all fields right |
| 12 MP photo | **4.2 s** | **2.0 s** |
| Two-column phone photo | 1.5 s | 2.2 s |

### What still goes wrong (12 cards)

- **Tilted cards (8°):** 1 of 5 is lead-ready. OCR misreads letters ("Northing Automatio",
  "Karthijy"). Tesseract's automatic rotation was tried: it gave no gain and tripled OCR time, so it
  was left out. Asking the salesperson to hold the card level is the practical fix.
- **Two-column cards:** 5 of 10 are lead-ready. The misses are letter misreads, a wrapped company
  name OCR garbled, and one tilted card.
- **Company names with letters misread** ("Crescent Pumps Corporati", "DESAI] FABRICATION WORKS"):
  counted as nearly right. The salesperson fixes them at review.
- **Low confidence still flags few bad reads.** 10 cards scored 80% confidence or more yet had a
  wrong field. Every scanned field stays "unverified" until the salesperson checks it, and that
  review is still the safety net.

### Tried and not adopted

- **Sauvola thresholding** (`compare-thresholding.js`, `thresholding-comparison.json`, measured
  with the old parser): it helped dim cards but hurt ordinary photos. The browser clean-up, with the
  better of the two reads kept, does that job without the loss.
- **Changing Tesseract's page segmentation mode** (3, 4, 6, 11): no meaningful gain.
- **Automatic rotation:** described above.

## Test suites after the changes

- **Parser tests** (`tests/p9_ocr_quality.test.js`): 8 of 8 pass. 5 tests are new and cover the
  email-based name/company detection, the job-title/company split, two-column lines, the name
  letter fix and the column detection.
- **QA suite** (`npm run test:qa`): 60 of 60 pass.
- **`npm test`:** 81 of 82. The failure is `UI PROD20`, the product-edit UI test, which has timed
  out intermittently since before these changes (a 30 s wait). It passed twice when run on its own
  (`tests/ui_product_edit.test.js`).

## Limits of this test

- The cards were rendered from HTML in clean fonts. Real cards have logos, decorative fonts, glossy
  finishes and real lens blur, so **real-world OCR accuracy will be lower** than measured here.
- The parser and image fixes were tuned on these same 51 cards, which flatters the "after" numbers.
  The fixes are general (email cues, column gaps, local contrast), but a fresh set of real card
  photos is the honest next check.
- "Phone speed" is Chrome's 4x CPU slowdown on a Mac, not a real phone. No real phone camera was
  tested.
- There are 5 cards per condition, so treat each percentage as a rough guide, not a precise rate.
