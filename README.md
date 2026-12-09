# Digital Exhibition Lead Management System (LeadPro)

A complete Red & White exhibition enquiry management platform featuring an **Admin Web Dashboard**, **Salesperson Mobile PWA**, **Android WebView App scaffold**, **QR & OCR Business Card Scanner**, **Excel (.xlsx) Export**, **MySQL/SQLite Database**, and **WhatsApp Business API Automation**.

## Quick Start

```bash
npm install
npm start
```

Then open:
- **Portal:** `http://localhost:3000/`
- **Salesperson Mobile PWA:** `http://localhost:3000/app`
- **Admin Web Dashboard:** `http://localhost:3000/admin`

### Demo Credentials
- **Admin:** username `admin` / password `admin123`
- **Salespeople:** username `rahul` (or `priya`, `arjun`, `neha`) / password `sales123`

## Architecture & Components
1. **Backend API (`server/`)**: Node.js + Express + JWT authentication (`bcryptjs` + `jsonwebtoken`), Multer image uploads, ExcelJS `.xlsx` export, Tesseract.js OCR endpoint, and Meta WhatsApp Cloud API / Sandbox gateway.
2. **Database (`server/db.js` & `database/schema.sql`)**:
   - Runs zero-config out of the box using Node's built-in SQLite (`data/exhibition.db`).
   - Supports **MySQL 8.0+** by running `database/schema.sql` and setting `DB_CLIENT=mysql` plus MySQL credentials in `.env`.
3. **Salesperson Mobile Web / PWA (`public/app.html`, `public/js/app.js`)**:
   - Step 1: Salesperson login & exhibition selection
   - Step 2: Live camera QR scanning (`jsQR`) & OCR visiting card scanning (`Tesseract.js`) + demo card testers
   - Step 3: Review & edit extracted visitor details + WhatsApp consent
   - Step 4: Search/filter product catalog, select multiple products, set quantities & requirement notes
   - Step 5 & 6: Submit enquiry (`ENQ-YYYY-XXXX`), update dashboard, and trigger automatic WhatsApp acknowledgement
4. **Admin Web Dashboard (`public/admin.html`, `public/js/admin.js`)**:
   - Live KPIs, product-wise & salesperson-wise statistics
   - Salesperson CRUD, active/inactive toggle, exhibition assignments
   - Exhibition management
   - Product & category CRUD with product image uploads
   - Enquiry filtering (salesperson, product, exhibition, date range, search) & `.xlsx` Excel export
   - WhatsApp template editor, sent message logs, delivery status tracking, and gateway settings
   - Salesperson, product, exhibition, daily, and monthly analytics reports
5. **Android App (`android/`)**:
   - Kotlin WebView/PWA wrapper with `CAMERA` permission and file chooser support. Update `appUrl` in `MainActivity.kt` to your deployed domain and build in Android Studio.
