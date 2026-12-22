const path = require('node:path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

// Automated tests (node --test sets NODE_TEST_CONTEXT) must never reach a real Chatwoot
// configured in .env: that would create contacts and send WhatsApp messages to real numbers.
if (process.env.NODE_TEST_CONTEXT && !process.env.LISCO_TEST_ALLOW_CHATWOOT) {
  for (const k of ['CHATWOOT_URL', 'CHATWOOT_PUBLIC_URL', 'CHATWOOT_PLATFORM_TOKEN', 'CHATWOOT_WEBHOOK_BASE', 'META_ACCESS_TOKEN', 'META_WABA_ID']) {
    process.env[k] = '';
  }
}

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
  dbClient: (process.env.DB_CLIENT || 'sqlite').toLowerCase(),
  sqlitePath: process.env.SQLITE_PATH || path.join(__dirname, '..', 'data', 'exhibition.db'),
  mysql: {
    host: process.env.MYSQL_HOST || '127.0.0.1',
    port: Number(process.env.MYSQL_PORT || 3306),
    user: process.env.MYSQL_USER || 'root',
    password: process.env.MYSQL_PASSWORD || '',
    database: process.env.MYSQL_DATABASE || 'exhibition_leads',
  },
  // LISCO's own address on the internet (a tunnel or your domain). WhatsApp downloads quotation
  // and proforma PDFs from here, so it must be reachable from outside. Empty: PDFs can be
  // downloaded and sent inside an open chat, but not through a WhatsApp template.
  publicBaseUrl: (process.env.PUBLIC_BASE_URL || '').trim().replace(/\/+$/, ''),
  // Chatwoot handles every customer conversation (WhatsApp included).
  // Optional. With both set, admins can write new WhatsApp templates in LISCO and submit them to Meta
  // for approval. Without them, admins choose from templates already created at Meta.
  meta: {
    // A System User token with whatsapp_business_management (business.facebook.com > System users).
    accessToken: (process.env.META_ACCESS_TOKEN || '').trim(),
    // The WhatsApp Business Account ID (WhatsApp > API Setup).
    wabaId: (process.env.META_WABA_ID || '').trim(),
  },
  chatwoot: {
    // Address LISCO's server uses to talk to Chatwoot.
    url: (process.env.CHATWOOT_URL || '').trim(),
    // Address browsers use when LISCO is opened from another device (a tunnel or your domain).
    // Pages opened on this computer use CHATWOOT_URL when it is a localhost address.
    publicUrl: (process.env.CHATWOOT_PUBLIC_URL || process.env.CHATWOOT_URL || '').trim(),
    // Platform App token from Chatwoot's super admin console (Platform Apps).
    platformToken: (process.env.CHATWOOT_PLATFORM_TOKEN || '').trim(),
    // Address Chatwoot uses to reach LISCO, for message status updates (delivered, read, failed).
    // With Chatwoot in Docker on the same computer: http://host.docker.internal:<PORT>. Empty: no updates.
    webhookBase: (process.env.CHATWOOT_WEBHOOK_BASE || '').trim(),
  },
};
