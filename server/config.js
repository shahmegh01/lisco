const path = require('node:path');

// Automated tests must never open the real database named in .env (a test wipes and re-seeds its
// database). Under `node --test` the database type and PostgreSQL address come only from what the
// test itself sets; .env's values are ignored, so tests default to their own SQLite file. The same
// goes for the logo and signature folder (BRANDING_DIR), so a test never writes over the live
// app's images.
const TEST_OWN_ENV = ['DB_CLIENT', 'DATABASE_URL', 'BRANDING_DIR'];
// LISCO's public address: under `node --test` .env's value is ignored too (links a test server
// makes must not point at the live app), unless LISCO_TEST_CHANNELS=1, as for the channels below.
const TEST_ADDRESS_ENV = ['PUBLIC_BASE_URL'];
const envBeforeDotenv = Object.fromEntries(
  [...TEST_OWN_ENV, ...TEST_ADDRESS_ENV, 'LISCO_TEST_CHANNELS'].map((k) => [k, process.env[k]])
);

require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

// Only the test process itself can turn the test channels on, never a line in .env.
const testChannels = Boolean(envBeforeDotenv.LISCO_TEST_CHANNELS);
if (process.env.NODE_TEST_CONTEXT) {
  for (const k of [...TEST_OWN_ENV, ...(testChannels ? [] : TEST_ADDRESS_ENV)]) {
    if (envBeforeDotenv[k] === undefined) delete process.env[k];
    else process.env[k] = envBeforeDotenv[k];
  }
}

// Automated tests (node --test sets NODE_TEST_CONTEXT) must never reach the real WhatsApp number or
// mailbox configured in .env: that would message real people. Tests that need a channel point it at
// a fake server and set LISCO_TEST_CHANNELS=1.
const CHANNEL_ENV = [
  'WHATSAPP_PHONE_NUMBER_ID', 'WHATSAPP_ACCESS_TOKEN', 'WHATSAPP_WABA_ID', 'WHATSAPP_APP_SECRET',
  'WHATSAPP_VERIFY_TOKEN', 'WHATSAPP_GRAPH_URL', 'META_ACCESS_TOKEN', 'META_WABA_ID',
  'EMAIL_SMTP_HOST', 'EMAIL_IMAP_HOST', 'EMAIL_USER', 'EMAIL_PASSWORD', 'EMAIL_FROM_ADDRESS', 'EMAIL_TRANSPORT',
];
if (process.env.NODE_TEST_CONTEXT && !testChannels) {
  for (const k of CHANNEL_ENV) process.env[k] = '';
}

const env = (k, fallback = '') => String(process.env[k] ?? fallback).trim();
const bool = (k, fallback) => {
  const v = env(k).toLowerCase();
  if (!v) return fallback;
  return ['1', 'true', 'yes', 'on'].includes(v);
};

const nodeEnv = (process.env.NODE_ENV || 'development').toLowerCase();
const envJwtSecret = process.env.JWT_SECRET || '';

// The secret that ships in the repository. Fine for a laptop, never for a real install.
const PLACEHOLDER_JWT_SECRET = 'exhibition-lead-dev-secret-change-me-2026';

if (nodeEnv === 'production') {
  if (!envJwtSecret) {
    throw new Error('JWT_SECRET must be set (minimum 32 characters) in production mode.');
  }
  if (envJwtSecret.length < 32) {
    throw new Error('JWT_SECRET must be at least 32 characters in production mode.');
  }
  if (envJwtSecret === PLACEHOLDER_JWT_SECRET) {
    throw new Error("JWT_SECRET is still the placeholder that ships with the repository. Generate a real one before running in production, for example: node -e \"console.log(require('crypto').randomBytes(48).toString('base64url'))\"");
  }
}

// Which database LISCO uses: 'sqlite' (one file, the default) or 'postgres' (DATABASE_URL).
const dbClient = (process.env.DB_CLIENT || 'sqlite').trim().toLowerCase();
if (dbClient === 'mysql') {
  throw new Error('MySQL is no longer supported. Set DB_CLIENT=postgres with a DATABASE_URL, or DB_CLIENT=sqlite. See README.md, "Moving to PostgreSQL".');
}
if (!['sqlite', 'postgres'].includes(dbClient)) {
  throw new Error(`DB_CLIENT must be sqlite or postgres, not "${dbClient}".`);
}
const databaseUrl = String(process.env.DATABASE_URL || '').trim();
if (dbClient === 'postgres' && !databaseUrl) {
  throw new Error('DB_CLIENT=postgres needs DATABASE_URL, for example postgres://user:password@host:5432/lisco');
}

function parseTrustProxy(rawVal) {
  const raw = String(rawVal ?? 'loopback').trim();
  if (!raw || raw.toLowerCase() === 'false' || raw === '0') return false;
  if (/^\d+$/.test(raw)) return Number(raw);
  if (raw.includes(',')) return raw.split(',').map((s) => s.trim()).filter(Boolean);
  // Avoid blindly trusting 'true' unless explicitly overridden in custom env; default is 'loopback'
  if (raw.toLowerCase() === 'true') return 'loopback';
  return raw;
}

module.exports = {
  nodeEnv,
  port: Number(process.env.PORT || 3000),
  trustProxy: parseTrustProxy(process.env.TRUST_PROXY),
  jwtSecret: envJwtSecret || PLACEHOLDER_JWT_SECRET,
  placeholderJwtSecret: PLACEHOLDER_JWT_SECRET,
  // Seeded accounts: leave these unset and the seeder generates a random password per run,
  // prints it once and forces a password change at first sign-in. Set them to choose the
  // first password yourself; those accounts then keep it.
  initialAdminPassword: process.env.INITIAL_ADMIN_PASSWORD || '',
  initialSalesPassword: process.env.INITIAL_SALES_PASSWORD || '',
  allowDemoSeed: String(process.env.ALLOW_DEMO_SEED || '').toLowerCase() === 'true',
  companyName: process.env.COMPANY_NAME || 'Apex Industrial Solutions',
  dbClient,
  sqlitePath: process.env.SQLITE_PATH || path.join(__dirname, '..', 'data', 'exhibition.db'),
  // PostgreSQL connection, e.g. postgres://user:password@host:5432/lisco. Hosted databases that
  // need SSL take ?sslmode=require on the end.
  databaseUrl,
  pgPoolSize: Math.max(1, Number(env('PG_POOL_SIZE', '10')) || 10),
  // LISCO's own address on the internet (a tunnel or your domain). WhatsApp downloads quotation
  // and proforma PDFs from here, so it must be reachable from outside. Empty: PDFs can be
  // downloaded and sent inside an open chat, but not through a WhatsApp template.
  publicBaseUrl: (process.env.PUBLIC_BASE_URL || '').trim().replace(/\/+$/, ''),
  // The company logo and signature printed on documents (kept out of the public folder). A relative
  // BRANDING_DIR is taken from the LISCO folder.
  brandingDir: path.resolve(path.join(__dirname, '..'), env('BRANDING_DIR') || path.join('data', 'branding')),
  // WhatsApp Cloud API (Meta), used directly: LISCO sends, receives and tracks every message.
  whatsapp: {
    phoneNumberId: env('WHATSAPP_PHONE_NUMBER_ID'),
    // A System User token with whatsapp_business_messaging and whatsapp_business_management.
    accessToken: env('WHATSAPP_ACCESS_TOKEN') || env('META_ACCESS_TOKEN'),
    // The WhatsApp Business Account ID (WhatsApp > API Setup). Needed for templates.
    wabaId: env('WHATSAPP_WABA_ID') || env('META_WABA_ID'),
    // App settings > Basic > App secret. Meta signs every webhook call with it.
    appSecret: env('WHATSAPP_APP_SECRET'),
    // Any secret you choose; enter the same value as the Verify token in Meta's webhook settings.
    verifyToken: env('WHATSAPP_VERIFY_TOKEN'),
    apiVersion: env('WHATSAPP_API_VERSION', 'v21.0'),
    graphUrl: env('WHATSAPP_GRAPH_URL', 'https://graph.facebook.com').replace(/\/+$/, ''),
  },
  // One shared company mailbox: LISCO sends through SMTP and reads replies through IMAP.
  email: {
    // 'smtp' (default), or 'json' to record messages without sending (tests).
    transport: env('EMAIL_TRANSPORT', 'smtp').toLowerCase(),
    smtpHost: env('EMAIL_SMTP_HOST'),
    smtpPort: Number(env('EMAIL_SMTP_PORT', '465')),
    smtpSecure: bool('EMAIL_SMTP_SECURE', Number(env('EMAIL_SMTP_PORT', '465')) === 465),
    imapHost: env('EMAIL_IMAP_HOST'),
    imapPort: Number(env('EMAIL_IMAP_PORT', '993')),
    imapSecure: bool('EMAIL_IMAP_SECURE', true),
    user: env('EMAIL_USER'),
    password: env('EMAIL_PASSWORD'),
    fromAddress: env('EMAIL_FROM_ADDRESS') || env('EMAIL_USER'),
    fromName: env('EMAIL_FROM_NAME'),
    // How often to look for new replies.
    pollSeconds: Math.max(15, Number(env('EMAIL_POLL_SECONDS', '60')) || 60),
  },
};
