const path = require('node:path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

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
  whatsapp: {
    mode: (process.env.WHATSAPP_MODE || 'sandbox').toLowerCase(),
    apiVersion: process.env.WHATSAPP_API_VERSION || 'v20.0',
    phoneNumberId: process.env.WHATSAPP_PHONE_NUMBER_ID || '',
    accessToken: process.env.WHATSAPP_ACCESS_TOKEN || '',
    webhookVerifyToken: process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN || '',
    appSecret: process.env.WHATSAPP_APP_SECRET || '',
  },
};
