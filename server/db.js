const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { AsyncLocalStorage } = require('node:async_hooks');
const bcrypt = require('bcryptjs');
const config = require('./config');

let sqliteDb = null;
let mysqlPool = null;
const txStorage = new AsyncLocalStorage();

function ensureDir(dirPath) {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
}

function getSqliteSchema() {
  return `
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS exhibitions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      code TEXT NOT NULL UNIQUE,
      venue TEXT NOT NULL,
      city TEXT DEFAULT '',
      country TEXT DEFAULT '',
      hall_stall TEXT DEFAULT '',
      start_date TEXT NOT NULL,
      end_date TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      description TEXT DEFAULT '',
      archived_at TEXT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE,
      username TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      phone TEXT DEFAULT '',
      role TEXT NOT NULL DEFAULT 'salesperson',
      is_active INTEGER NOT NULL DEFAULT 1,
      assigned_exhibition_id INTEGER NULL REFERENCES exhibitions(id) ON DELETE SET NULL,
      last_login_at TEXT NULL,
      updated_at TEXT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS exhibition_salespeople (
      exhibition_id INTEGER NOT NULL REFERENCES exhibitions(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      assigned_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (exhibition_id, user_id)
    );

    CREATE TABLE IF NOT EXISTS categories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      description TEXT DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS products (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      category_id INTEGER NULL REFERENCES categories(id) ON DELETE SET NULL,
      sku TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      description TEXT DEFAULT '',
      unit_price REAL NOT NULL DEFAULT 0,
      unit_label TEXT DEFAULT 'Unit',
      image_url TEXT DEFAULT '',
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS enquiries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      enquiry_code TEXT NOT NULL UNIQUE,
      exhibition_id INTEGER NOT NULL REFERENCES exhibitions(id),
      salesperson_id INTEGER NOT NULL REFERENCES users(id),
      company_name TEXT NOT NULL,
      contact_name TEXT NOT NULL,
      mobile TEXT NOT NULL,
      whatsapp_number TEXT DEFAULT '',
      email TEXT DEFAULT '',
      designation TEXT DEFAULT '',
      website TEXT DEFAULT '',
      address TEXT DEFAULT '',
      city TEXT DEFAULT '',
      state TEXT DEFAULT '',
      country TEXT DEFAULT '',
      pincode TEXT DEFAULT '',
      notes TEXT DEFAULT '',
      scan_method TEXT NOT NULL DEFAULT 'manual',
      raw_scan_text TEXT DEFAULT '',
      field_sources TEXT DEFAULT '',
      whatsapp_consent INTEGER NOT NULL DEFAULT 1,
      idempotency_key TEXT NULL UNIQUE,
      status TEXT NOT NULL DEFAULT 'new',
      updated_at TEXT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_enquiries_exhibition ON enquiries(exhibition_id);
    CREATE INDEX IF NOT EXISTS idx_enquiries_salesperson ON enquiries(salesperson_id);
    CREATE INDEX IF NOT EXISTS idx_enquiries_created ON enquiries(created_at);

    CREATE TABLE IF NOT EXISTS enquiry_products (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      enquiry_id INTEGER NOT NULL REFERENCES enquiries(id) ON DELETE CASCADE,
      product_id INTEGER NOT NULL REFERENCES products(id),
      product_name TEXT DEFAULT '',
      sku TEXT DEFAULT '',
      unit_price REAL NOT NULL DEFAULT 0,
      unit_label TEXT DEFAULT 'Unit',
      category_name TEXT DEFAULT '',
      quantity INTEGER NOT NULL DEFAULT 1,
      requirement_notes TEXT DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS whatsapp_templates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      meta_template_name TEXT NOT NULL,
      language_code TEXT NOT NULL DEFAULT 'en',
      body TEXT NOT NULL,
      approval_status TEXT NOT NULL DEFAULT 'approved',
      is_default INTEGER NOT NULL DEFAULT 0,
      is_active INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS whatsapp_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      enquiry_id INTEGER NOT NULL REFERENCES enquiries(id) ON DELETE CASCADE,
      template_id INTEGER NULL REFERENCES whatsapp_templates(id) ON DELETE SET NULL,
      recipient_phone TEXT NOT NULL,
      recipient_name TEXT NOT NULL,
      message_body TEXT NOT NULL,
      provider_message_id TEXT DEFAULT '',
      delivery_status TEXT NOT NULL DEFAULT 'queued',
      error_message TEXT DEFAULT '',
      mode TEXT NOT NULL DEFAULT 'sandbox',
      retry_count INTEGER NOT NULL DEFAULT 0,
      last_retry_at TEXT NULL,
      sent_at TEXT NOT NULL DEFAULT (datetime('now')),
      delivered_at TEXT NULL,
      read_at TEXT NULL,
      updated_at TEXT NULL
    );

    CREATE TABLE IF NOT EXISTS app_settings (
      setting_key TEXT PRIMARY KEY,
      setting_value TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `;
}

async function query(sql, params = []) {
  if (config.dbClient === 'mysql') {
    const conn = txStorage.getStore()?.mysqlConn || mysqlPool;
    const [rows] = await conn.execute(sql, params);
    return rows;
  }
  const stmt = sqliteDb.prepare(sql);
  return stmt.all(...params);
}

async function get(sql, params = []) {
  const rows = await query(sql, params);
  return rows[0] || null;
}

async function run(sql, params = []) {
  if (config.dbClient === 'mysql') {
    const conn = txStorage.getStore()?.mysqlConn || mysqlPool;
    const [result] = await conn.execute(sql, params);
    return {
      lastInsertRowid: result.insertId,
      changes: result.affectedRows,
    };
  }
  const stmt = sqliteDb.prepare(sql);
  const info = stmt.run(...params);
  return {
    lastInsertRowid: Number(info.lastInsertRowid),
    changes: Number(info.changes),
  };
}

async function execRaw(sql) {
  if (config.dbClient === 'mysql') {
    const conn = txStorage.getStore()?.mysqlConn || mysqlPool;
    await conn.query(sql);
    return;
  }
  sqliteDb.exec(sql);
}

async function transaction(fn) {
  if (config.dbClient === 'mysql') {
    const existing = txStorage.getStore();
    if (existing?.mysqlConn) return fn();
    const conn = await mysqlPool.getConnection();
    await conn.beginTransaction();
    try {
      const result = await txStorage.run({ mysqlConn: conn }, fn);
      await conn.commit();
      return result;
    } catch (err) {
      await conn.rollback().catch(() => {});
      throw err;
    } finally {
      conn.release();
    }
  }

  // SQLite transaction (serialize nested calls cleanly)
  const existing = txStorage.getStore();
  if (existing?.sqliteTx) return fn();
  sqliteDb.exec('BEGIN IMMEDIATE');
  try {
    const result = await txStorage.run({ sqliteTx: true }, fn);
    sqliteDb.exec('COMMIT');
    return result;
  } catch (err) {
    try {
      sqliteDb.exec('ROLLBACK');
    } catch {
      // Ignore rollback if already rolled back
    }
    throw err;
  }
}

async function initDb(options = {}) {
  if (config.dbClient === 'mysql') {
    const mysql = require('mysql2/promise');
    mysqlPool = mysql.createPool({
      host: config.mysql.host,
      port: config.mysql.port,
      user: config.mysql.user,
      password: config.mysql.password,
      database: config.mysql.database,
      waitForConnections: true,
      connectionLimit: 10,
      multipleStatements: true,
    });
    const schemaPath = path.join(__dirname, '..', 'database', 'schema.sql');
    const schemaSql = fs.readFileSync(schemaPath, 'utf8');
    await mysqlPool.query(schemaSql);
  } else {
    const { DatabaseSync } = require('node:sqlite');
    ensureDir(path.dirname(config.sqlitePath));
    sqliteDb = new DatabaseSync(config.sqlitePath);
    sqliteDb.exec(getSqliteSchema());
  }

  const { runMigrations } = require('./migrations');
  await runMigrations({ query, get, run, execRaw, dbClient: config.dbClient });

  const shouldSeed =
    options.seed === true ||
    String(process.env.AUTO_SEED || '').toLowerCase() === 'true';
  if (shouldSeed) {
    if (config.nodeEnv === 'production' && !config.allowDemoSeed) {
      throw new Error('Refusing to seed demo data with AUTO_SEED in production. Set ALLOW_DEMO_SEED=true only for a deliberate demo install.');
    }
    return await seedInitialData();
  }
  return { seeded: false, reason: 'Seeding not requested' };
}

function generateProductSvg(title, badge, accentColor = '#DC2626') {
  const safeTitle = title.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const safeBadge = badge.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="280" viewBox="0 0 400 280">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#FFF5F5"/>
      <stop offset="100%" stop-color="#FEE2E2"/>
    </linearGradient>
  </defs>
  <rect width="400" height="280" rx="16" fill="url(#bg)"/>
  <circle cx="335" cy="52" r="64" fill="${accentColor}" opacity="0.08"/>
  <circle cx="60" cy="240" r="52" fill="${accentColor}" opacity="0.08"/>
  <rect x="28" y="24" width="140" height="28" rx="14" fill="${accentColor}"/>
  <text x="98" y="42" font-family="Segoe UI, Arial, sans-serif" font-size="11" font-weight="700" fill="#FFFFFF" text-anchor="middle">${safeBadge}</text>
  <g transform="translate(152, 82)">
    <rect x="0" y="0" width="96" height="96" rx="22" fill="#FFFFFF" stroke="#FECACA" stroke-width="2"/>
    <rect x="20" y="20" width="56" height="56" rx="12" fill="${accentColor}" opacity="0.12"/>
    <path d="M36 48 L48 34 L60 48 L48 62 Z" fill="${accentColor}"/>
    <circle cx="48" cy="48" r="5" fill="#FFFFFF"/>
  </g>
  <text x="200" y="220" font-family="Segoe UI, Arial, sans-serif" font-size="16" font-weight="700" fill="#1F2937" text-anchor="middle">${safeTitle}</text>
  <text x="200" y="244" font-family="Segoe UI, Arial, sans-serif" font-size="11" fill="#6B7280" text-anchor="middle">Industrial Exhibition Catalog</text>
</svg>`;
}

function generateSeedPassword() {
  return crypto.randomBytes(18).toString('base64url');
}

function printSeedCredentials(credentials) {
  if (!credentials.length) return;
  const lines = credentials.map((c) => `  ${String(c.username).padEnd(8)} ${c.password}${c.mustChangePassword ? '   (must be changed at first sign-in)' : ''}`);
  console.log(`\n${'='.repeat(74)}`);
  console.log(' LeadPro first-run accounts. These passwords are printed once and never again.');
  console.log(' Sign in with one, then set your own password when the app asks for it.');
  console.log('-'.repeat(74));
  console.log(lines.join('\n'));
  console.log(`${'='.repeat(74)}\n`);
}

async function seedInitialData() {
  const existingAdmin = await get('SELECT id FROM users WHERE role = ? LIMIT 1', ['admin']);
  const userCountRow = await get('SELECT COUNT(*) AS cnt FROM users');
  const enqCountRow = await get('SELECT COUNT(*) AS cnt FROM enquiries');
  if (existingAdmin || Number(userCountRow?.cnt || 0) > 0 || Number(enqCountRow?.cnt || 0) > 0) {
    return { seeded: false, reason: 'Database already contains existing records' };
  }

  const productsDir = path.join(__dirname, '..', 'public', 'assets', 'products');
  ensureDir(productsDir);

  const today = new Date();
  const fmtDate = (d) => d.toISOString().slice(0, 10);
  const fmtDateTime = (d) => d.toISOString().slice(0, 19).replace('T', ' ');
  const addDays = (base, offset) => {
    const d = new Date(base);
    d.setDate(d.getDate() + offset);
    return d;
  };

  // 1. Settings
  const defaultSettings = [
    ['company_name', config.companyName],
    ['whatsapp_mode', config.whatsapp.mode],
    ['whatsapp_phone_number_id', config.whatsapp.phoneNumberId || ''],
    ['whatsapp_auto_send', 'true'],
  ];
  for (const [k, v] of defaultSettings) {
    await run(
      'INSERT INTO app_settings (setting_key, setting_value) VALUES (?, ?)',
      [k, v]
    );
  }

  // 2. Exhibitions
  const ex1 = await run(
    `INSERT INTO exhibitions (name, code, venue, city, country, hall_stall, start_date, end_date, status, description)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      'IND-TECH Industrial Expo 2026',
      'INDTECH-2026',
      'Bombay Exhibition Centre',
      'Mumbai',
      'India',
      'Hall 4, Stall B-18',
      fmtDate(addDays(today, -2)),
      fmtDate(addDays(today, 3)),
      'active',
      'Flagship B2B Industrial Automation & Manufacturing Trade Fair',
    ]
  );
  const ex2 = await run(
    `INSERT INTO exhibitions (name, code, venue, city, country, hall_stall, start_date, end_date, status, description)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      'Automation & Smart Factory Summit',
      'AUTO-SUMMIT-26',
      'Pragati Maidan',
      'New Delhi',
      'India',
      'Pavilion 7, Booth A-09',
      fmtDate(addDays(today, -1)),
      fmtDate(addDays(today, 4)),
      'active',
      'National Robotics, IoT Sensors, and Smart Control Expo',
    ]
  );
  const ex3 = await run(
    `INSERT INTO exhibitions (name, code, venue, city, country, hall_stall, start_date, end_date, status, description)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      'South India Engineering Trade Fair',
      'SIETF-2026',
      'BIEC Exhibition Grounds',
      'Bengaluru',
      'India',
      'Hall 2',
      fmtDate(addDays(today, 14)),
      fmtDate(addDays(today, 18)),
      'upcoming',
      'Precision Engineering and Power Systems Showcase',
    ]
  );

  // 3. Users (Admin + 4 Salespeople)
  // A generated password is printed once at the end of the seed and must be changed at first
  // sign-in. A password supplied through INITIAL_ADMIN_PASSWORD / INITIAL_SALES_PASSWORD is
  // the operator's own choice and is kept.
  const generatedAdminPassword = config.initialAdminPassword ? '' : generateSeedPassword();
  const generatedSalesPassword = config.initialSalesPassword ? '' : generateSeedPassword();
  const adminPassword = config.initialAdminPassword || generatedAdminPassword;
  const salesPassword = config.initialSalesPassword || generatedSalesPassword;
  const adminMustChange = generatedAdminPassword ? 1 : 0;
  const salesMustChange = generatedSalesPassword ? 1 : 0;
  const adminHash = bcrypt.hashSync(adminPassword, 10);
  const salesHash = bcrypt.hashSync(salesPassword, 10);
  const seedCredentials = [{ username: 'admin', name: 'Vikram Mehta', role: 'admin', password: adminPassword, mustChangePassword: Boolean(adminMustChange) }];

  await run(
    `INSERT INTO users (name, email, username, password_hash, phone, role, is_active, assigned_exhibition_id, must_change_password)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ['Vikram Mehta', 'admin@apexindustrial.com', 'admin', adminHash, '+919820010001', 'admin', 1, ex1.lastInsertRowid, adminMustChange]
  );

  const salesPeople = [
    { name: 'Rahul Sharma', email: 'rahul@apexindustrial.com', username: 'rahul', phone: '+919820010101', exId: ex1.lastInsertRowid },
    { name: 'Priya Nair', email: 'priya@apexindustrial.com', username: 'priya', phone: '+919820010102', exId: ex1.lastInsertRowid },
    { name: 'Arjun Patel', email: 'arjun@apexindustrial.com', username: 'arjun', phone: '+919820010103', exId: ex2.lastInsertRowid },
    { name: 'Neha Kulkarni', email: 'neha@apexindustrial.com', username: 'neha', phone: '+919820010104', exId: ex2.lastInsertRowid },
  ];

  const salesIds = [];
  for (const sp of salesPeople) {
    const res = await run(
      `INSERT INTO users (name, email, username, password_hash, phone, role, is_active, assigned_exhibition_id, must_change_password)
       VALUES (?, ?, ?, ?, ?, 'salesperson', 1, ?, ?)`,
      [sp.name, sp.email, sp.username, salesHash, sp.phone, sp.exId, salesMustChange]
    );
    seedCredentials.push({ username: sp.username, name: sp.name, role: 'salesperson', password: salesPassword, mustChangePassword: Boolean(salesMustChange) });
    salesIds.push(res.lastInsertRowid);
    await run(
      'INSERT INTO exhibition_salespeople (exhibition_id, user_id) VALUES (?, ?)',
      [sp.exId, res.lastInsertRowid]
    );
  }
  await run(
    'INSERT INTO exhibition_salespeople (exhibition_id, user_id) VALUES (?, ?)',
    [ex2.lastInsertRowid, salesIds[0]]
  );

  // 4. Categories
  const categoryDefs = [
    ['Industrial Automation', 'PLC controllers, HMI panels, and robotic actuators'],
    ['Sensors & IoT', 'Industrial proximity, temperature, and IIoT telemetry gateways'],
    ['Hydraulic & Pneumatic', 'High-pressure servo valves, manifolds, and actuators'],
    ['Power & Drives', 'Variable frequency drives, servo motors, and industrial UPS'],
    ['Safety & Controls', 'Light curtains, emergency relays, and switchgear'],
  ];
  const catIds = [];
  for (const [name, desc] of categoryDefs) {
    const res = await run('INSERT INTO categories (name, description) VALUES (?, ?)', [name, desc]);
    catIds.push(res.lastInsertRowid);
  }

  // 5. Products
  const productDefs = [
    {
      catIdx: 0,
      sku: 'APX-PLC-500',
      name: 'Apex ProPLC X500 Controller',
      description: 'High-speed modular PLC with dual Ethernet ports, 64 I/O channels, and EtherCAT support.',
      price: 48500,
      unit: 'Unit',
      file: 'plc-x500.svg',
      badge: 'AUTOMATION',
    },
    {
      catIdx: 0,
      sku: 'APX-HMI-10T',
      name: 'SmartTouch 10" Industrial HMI',
      description: 'IP65 rugged capacitive touchscreen operator panel with SCADA web client.',
      price: 32000,
      unit: 'Unit',
      file: 'hmi-10t.svg',
      badge: 'AUTOMATION',
    },
    {
      catIdx: 1,
      sku: 'APX-IOT-GW2',
      name: 'EdgeLink IIoT Telemetry Gateway',
      description: '4G/LTE & Wi-Fi MQTT industrial gateway for real-time machine health monitoring.',
      price: 21500,
      unit: 'Unit',
      file: 'iot-gw2.svg',
      badge: 'SENSORS & IOT',
    },
    {
      catIdx: 1,
      sku: 'APX-SNS-LSR',
      name: 'LaserSense Precision Distance Sensor',
      description: 'Sub-millimeter laser triangulation sensor for automated quality inspection.',
      price: 14800,
      unit: 'Set',
      file: 'laser-sensor.svg',
      badge: 'SENSORS & IOT',
    },
    {
      catIdx: 2,
      sku: 'APX-HYD-V90',
      name: 'HydroForce Proportional Valve V90',
      description: 'Closed-loop proportional directional valve rated up to 350 bar.',
      price: 38900,
      unit: 'Unit',
      file: 'hydro-v90.svg',
      badge: 'HYDRAULICS',
    },
    {
      catIdx: 3,
      sku: 'APX-VFD-15K',
      name: 'RedDrive 15kW Vector VFD',
      description: 'Energy-saving 3-phase variable frequency drive with regenerative braking.',
      price: 54000,
      unit: 'Unit',
      file: 'vfd-15k.svg',
      badge: 'POWER & DRIVES',
    },
    {
      catIdx: 3,
      sku: 'APX-SRV-400',
      name: 'TorqueMax 4kW AC Servo Kit',
      description: 'High-torque servo motor + digital drive package with 23-bit absolute encoder.',
      price: 62500,
      unit: 'Kit',
      file: 'servo-400.svg',
      badge: 'POWER & DRIVES',
    },
    {
      catIdx: 4,
      sku: 'APX-SFT-LC4',
      name: 'SafeGuard Type-4 Light Curtain',
      description: 'SIL-3 / PLe safety light curtain with muting and automated self-diagnostics.',
      price: 27400,
      unit: 'Pair',
      file: 'light-curtain.svg',
      badge: 'SAFETY',
    },
  ];

  const prodIds = [];
  for (const p of productDefs) {
    const svgPath = path.join(productsDir, p.file);
    fs.writeFileSync(svgPath, generateProductSvg(p.name, p.badge));
    const res = await run(
      `INSERT INTO products (category_id, sku, name, description, unit_price, unit_label, image_url, is_active)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1)`,
      [catIds[p.catIdx], p.sku, p.name, p.description, p.price, p.unit, `/assets/products/${p.file}`]
    );
    prodIds.push(res.lastInsertRowid);
  }

  // 6. WhatsApp Templates
  const tpl1 = await run(
    `INSERT INTO whatsapp_templates (name, meta_template_name, language_code, body, approval_status, is_default, is_active)
     VALUES (?, ?, ?, ?, 'approved', 1, 1)`,
    [
      'Exhibition Visitor Welcome',
      'exhibition_visitor_welcome',
      'en',
      `Hello {{customer_name}},\n\nThank you for visiting {{company_name}} at {{exhibition_name}}.\n\nWe appreciate your interest in our products ({{products}}). Your Enquiry ID is {{enquiry_id}}. Our team will contact you shortly.\n\nRegards,\n{{company_name}}`,
    ]
  );

  await run(
    `INSERT INTO whatsapp_templates (name, meta_template_name, language_code, body, approval_status, is_default, is_active)
     VALUES (?, ?, ?, ?, 'approved', 0, 1)`,
    [
      'Product Catalog Follow-up',
      'exhibition_catalog_followup',
      'en',
      `Dear {{customer_name}},\n\nGreat meeting you at {{exhibition_name}}! As discussed with {{salesperson_name}}, we have noted your enquiry ({{enquiry_id}}) for {{products}}.\n\nOur technical specialist will share pricing & datasheets shortly.\n\nBest regards,\n{{company_name}}`,
    ]
  );

  // 7. Sample Enquiries + Products (with historical snapshots) + WhatsApp Logs
  const sampleEnquiries = [
    {
      code: 'ENQ-2026-1001',
      exId: ex1.lastInsertRowid,
      spId: salesIds[0],
      company: 'Bharat Precision Gears Pvt Ltd',
      contact: 'Suresh Deshmukh',
      mobile: '+919822044551',
      email: 'suresh.d@bharatgears.in',
      designation: 'Plant Head',
      website: 'https://bharatgears.in',
      address: 'Plot E-42, MIDC Bhosari, Pune 411026',
      notes: 'Needs 10 PLC panels for new CNC assembly line.',
      scan: 'ocr',
      dayOffset: -2,
      items: [[prodIds[0], 10, 'Need EtherCAT configuration'], [prodIds[1], 10, 'Panel mount 10 inch']],
      waStatus: 'read',
    },
    {
      code: 'ENQ-2026-1002',
      exId: ex1.lastInsertRowid,
      spId: salesIds[1],
      company: 'Zenith Packaging Systems',
      contact: 'Ananya Verma',
      mobile: '+919811233445',
      email: 'ananya@zenithpack.com',
      designation: 'Procurement Manager',
      website: 'https://zenithpack.com',
      address: 'Sector 63, Noida, Uttar Pradesh 201301',
      notes: 'Requested quotation and OEM bulk discount.',
      scan: 'qr',
      dayOffset: -2,
      items: [[prodIds[3], 25, 'High-speed conveyor detection'], [prodIds[7], 8, 'Packaging line safety']],
      waStatus: 'delivered',
    },
    {
      code: 'ENQ-2026-1003',
      exId: ex2.lastInsertRowid,
      spId: salesIds[2],
      company: 'Kaveri Agro Hydraulics',
      contact: 'Ramesh Gowda',
      mobile: '+919900112233',
      email: 'ramesh@kaverihydraulics.co.in',
      designation: 'Managing Director',
      website: 'https://kaverihydraulics.co.in',
      address: 'Peenya Industrial Area Phase 2, Bengaluru 560058',
      notes: 'Looking for hydraulic proportional valves for press machines.',
      scan: 'ocr',
      dayOffset: -1,
      items: [[prodIds[4], 15, '350 bar rated'], [prodIds[2], 4, 'Remote pressure monitoring']],
      waStatus: 'read',
    },
    {
      code: 'ENQ-2026-1004',
      exId: ex1.lastInsertRowid,
      spId: salesIds[0],
      company: 'Metro Steel & Rolling Mills',
      contact: 'Karan Malhotra',
      mobile: '+919871234567',
      email: 'karan@metrosteel.in',
      designation: 'VP Operations',
      website: 'https://metrosteel.in',
      address: 'GIDC Vatva Phase 4, Ahmedabad 382445',
      notes: 'Retrofit motor drives across 6 rolling mills.',
      scan: 'qr',
      dayOffset: -1,
      items: [[prodIds[5], 6, '15kW 3-phase vector drive'], [prodIds[2], 6, 'IIoT energy logging']],
      waStatus: 'delivered',
    },
    {
      code: 'ENQ-2026-1005',
      exId: ex2.lastInsertRowid,
      spId: salesIds[3],
      company: 'Nova Robotics India Ltd',
      contact: 'Meera Iyer',
      mobile: '+919845098765',
      email: 'meera.iyer@novarobotics.in',
      designation: 'Lead Automation Engineer',
      website: 'https://novarobotics.in',
      address: 'Guindy Industrial Estate, Chennai 600032',
      notes: 'Interested in 4kW AC servo kits for gantry robots.',
      scan: 'ocr',
      dayOffset: 0,
      items: [[prodIds[6], 12, '23-bit encoder required'], [prodIds[0], 4, 'Master PLC controller']],
      waStatus: 'read',
    },
    {
      code: 'ENQ-2026-1006',
      exId: ex1.lastInsertRowid,
      spId: salesIds[0],
      company: 'Sunrise Pharma Machinery',
      contact: 'Deepak Joshi',
      mobile: '+919823456789',
      email: 'd.joshi@sunrisepharma.com',
      designation: 'Director Engineering',
      website: 'https://sunrisepharma.com',
      address: 'Andheri East, Mumbai 400093',
      notes: 'Needs washdown-compliant HMI and safety curtains.',
      scan: 'qr',
      dayOffset: 0,
      items: [[prodIds[1], 8, 'IP65 front bezel'], [prodIds[7], 6, 'Blister packing machine guard']],
      waStatus: 'delivered',
    },
    {
      code: 'ENQ-2026-1007',
      exId: ex1.lastInsertRowid,
      spId: salesIds[1],
      company: 'Shakti Textile Automation',
      contact: 'Harish Patel',
      mobile: '+919825011223',
      email: 'harish@shaktitextiles.in',
      designation: 'Partner',
      website: 'https://shaktitextiles.in',
      address: 'Pandesara GIDC, Surat 394221',
      notes: 'Demo requested next week at Surat factory.',
      scan: 'manual',
      dayOffset: 0,
      items: [[prodIds[5], 20, 'Loom drive upgrade'], [prodIds[3], 15, 'Yarn break optical check']],
      waStatus: 'sent',
    },
  ];

  for (const e of sampleEnquiries) {
    const createdAt = fmtDateTime(addDays(today, e.dayOffset));
    const enqRes = await run(
      `INSERT INTO enquiries (
        enquiry_code, exhibition_id, salesperson_id, company_name, contact_name,
        mobile, whatsapp_number, email, designation, website, address, notes, scan_method,
        whatsapp_consent, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'new', ?)`,
      [
        e.code, e.exId, e.spId, e.company, e.contact,
        e.mobile, e.mobile, e.email, e.designation, e.website, e.address, e.notes, e.scan, createdAt,
      ]
    );

    const productNames = [];
    for (const [prodId, qty, reqNotes] of e.items) {
      const pRow = await get(
        'SELECT p.name, p.sku, p.unit_price, p.unit_label, COALESCE(c.name, \'\') AS category_name FROM products p LEFT JOIN categories c ON c.id = p.category_id WHERE p.id = ?',
        [prodId]
      );
      await run(
        `INSERT INTO enquiry_products (
          enquiry_id, product_id, product_name, sku, unit_price, unit_label, category_name, quantity, requirement_notes
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          enqRes.lastInsertRowid,
          prodId,
          pRow?.name || '',
          pRow?.sku || '',
          Number(pRow?.unit_price || 0),
          pRow?.unit_label || 'Unit',
          pRow?.category_name || '',
          qty,
          reqNotes,
        ]
      );
      if (pRow) productNames.push(pRow.name);
    }

    const exRow = await get('SELECT name FROM exhibitions WHERE id = ?', [e.exId]);
    const msgBody = `Hello ${e.contact},\n\nThank you for visiting ${config.companyName} at ${exRow.name}.\n\nWe appreciate your interest in our products (${productNames.join(', ')}). Your Enquiry ID is ${e.code}. Our team will contact you shortly.\n\nRegards,\n${config.companyName}`;

    await run(
      `INSERT INTO whatsapp_logs (
        enquiry_id, template_id, recipient_phone, recipient_name, message_body,
        provider_message_id, delivery_status, mode, sent_at, delivered_at, read_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'sandbox', ?, ?, ?)`,
      [
        enqRes.lastInsertRowid,
        tpl1.lastInsertRowid,
        e.mobile,
        e.contact,
        msgBody,
        `wamid.HBgM${Math.random().toString(36).slice(2, 12).toUpperCase()}`,
        e.waStatus,
        createdAt,
        e.waStatus === 'delivered' || e.waStatus === 'read' ? createdAt : null,
        e.waStatus === 'read' ? createdAt : null,
      ]
    );
  }

  printSeedCredentials(seedCredentials);
  return { seeded: true, credentials: seedCredentials };
}

async function closeDb() {
  if (sqliteDb) {
    sqliteDb.close();
    sqliteDb = null;
  }
  if (mysqlPool) {
    await mysqlPool.end();
    mysqlPool = null;
  }
}

module.exports = {
  initDb,
  seedInitialData,
  closeDb,
  query,
  get,
  run,
  execRaw,
  transaction,
};
