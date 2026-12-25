const path = require('node:path');
const express = require('express');
const config = require('./config');
const db = require('./db');

const authRoutes = require('./routes/auth');
const scanRoutes = require('./routes/scan');
const exhibitionRoutes = require('./routes/exhibitions');
const salespersonRoutes = require('./routes/salespeople');
const catalogRoutes = require('./routes/catalog');
const enquiryRoutes = require('./routes/enquiries');
const followupRoutes = require('./routes/followups');
const inboxRoutes = require('./routes/inbox');
const channelRoutes = require('./routes/channels');
const welcomeTemplateRoutes = require('./routes/welcomeTemplates');
const reportRoutes = require('./routes/reports');
const documentRoutes = require('./routes/documents');
const paymentRoutes = require('./routes/payments');
const customerRoutes = require('./routes/customers');
const salesSetupRoutes = require('./routes/salesSetup');
const importRoutes = require('./routes/imports');

function createApp() {
  const app = express();

  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy);
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(self), microphone=()');
    next();
  });

  app.use(express.json({
    limit: '10mb',
    verify: (req, res, buf) => {
      req.rawBody = buf;
    },
  }));
  app.use(express.urlencoded({ extended: true }));
  // A NUL character is never meant and PostgreSQL can't store it: it is dropped from every text the
  // browser sends, before any check reads it, so a required field of only NULs counts as empty.
  // (Objects are cleaned in place; only text values are replaced. A list of what is left to clean,
  // not a function calling itself, so a deeply nested body can't overflow the stack.)
  const dropNul = (root) => {
    const todo = root && typeof root === 'object' ? [root] : [];
    while (todo.length) {
      const v = todo.pop();
      for (const k of Object.keys(v)) {
        const x = v[k];
        if (typeof x === 'string') {
          if (x.includes('\u0000')) v[k] = x.replace(/\u0000/g, '');
        } else if (x && typeof x === 'object') {
          todo.push(x);
        }
      }
    }
  };
  app.use((req, res, next) => {
    dropNul(req.body);
    dropNul(req.query);
    next();
  });

  // Serve vendor libraries locally so QR & OCR work reliably without external CDN blocks
  app.use('/vendor/jsqr', express.static(path.join(__dirname, '..', 'node_modules', 'jsqr', 'dist')));
  app.use('/vendor/tesseract', express.static(path.join(__dirname, '..', 'node_modules', 'tesseract.js', 'dist')));

  // Serve static frontend assets & uploaded product images
  app.use(express.static(path.join(__dirname, '..', 'public')));

  app.get('/favicon.ico', (req, res) => {
    res.sendFile(path.join(__dirname, '..', 'public', 'assets', 'icon-192.svg'));
  });

  app.get('/api/health', async (req, res) => {
    try {
      await db.get('SELECT 1 AS ok');
      return res.status(200).json({
        status: 'ok',
        database: 'connected',
        dbClient: config.dbClient,
        whatsapp: config.whatsapp.phoneNumberId && config.whatsapp.accessToken ? 'configured' : 'not_configured',
        email: config.email.smtpHost || config.email.transport === 'json' ? 'configured' : 'not_configured',
        timestamp: new Date().toISOString(),
      });
    } catch {
      return res.status(503).json({
        status: 'unhealthy',
        database: 'unavailable',
        timestamp: new Date().toISOString(),
      });
    }
  });

  app.use('/api/auth', authRoutes);
  app.use('/api/scan', scanRoutes);
  app.use('/api/exhibitions', exhibitionRoutes);
  app.use('/api/salespeople', salespersonRoutes);
  app.use('/api', catalogRoutes);
  app.use('/api/enquiries', enquiryRoutes);
  app.use('/api/followups', followupRoutes);
  app.use('/api/inbox', inboxRoutes);
  app.use('/api/channels', channelRoutes);
  app.use('/api/whatsapp/webhook', channelRoutes.webhook);
  app.use('/api/welcome-templates', welcomeTemplateRoutes);
  app.use('/api/reports', reportRoutes);
  app.use('/api/documents', documentRoutes);
  app.use('/api/payments', paymentRoutes);
  app.use('/api/customers', customerRoutes);
  app.use('/api/sales-setup', salesSetupRoutes);
  app.use('/api/import', importRoutes);
  app.use('/d', documentRoutes.publicRouter);

  // Page routes
  app.get(/^\/admin(\/[A-Za-z0-9/_-]*)?$/, (req, res) => {
    res.sendFile(path.join(__dirname, '..', 'public', 'admin.html'));
  });
  app.get([/^\/app(\/[A-Za-z0-9/_-]*)?$/, '/sales'], (req, res) => {
    res.sendFile(path.join(__dirname, '..', 'public', 'app.html'));
  });

  // Unknown API paths answer in JSON like the rest of the API, not with an HTML page.
  app.use('/api', (req, res) => {
    res.status(404).json({ error: 'Not found' });
  });

  app.use((err, req, res, next) => {
    if (err) {
      // Keep the status body-parser gives (413 too large, 400 bad JSON) without echoing parser internals.
      const status = Number(err.status || err.statusCode) >= 400 && Number(err.status || err.statusCode) < 500
        ? Number(err.status || err.statusCode)
        : 400;
      let message = err.message || 'Request failed';
      if (err.type === 'entity.parse.failed') message = 'Request body is not valid JSON';
      if (err.type === 'entity.too.large') message = 'Request body is too large';
      return res.status(status).json({ error: message });
    }
    next();
  });

  return app;
}

async function startServer() {
  await db.initDb();
  const app = createApp();
  // Replies by email are fetched every EMAIL_POLL_SECONDS; snoozed chats reopen when due.
  const email = require('./utils/email');
  const inbox = require('./utils/inbox');
  if (email.startPolling()) console.log(`- Email replies:   checking ${config.email.fromAddress} every ${config.email.pollSeconds}s`);
  setInterval(() => inbox.wakeSnoozed().catch(() => {}), 60 * 1000).unref();
  require('./utils/overdue').startOverdueChecks();
  const server = app.listen(config.port, () => {
    console.log(`Digital Exhibition Lead Management System running at http://localhost:${config.port}`);
    console.log(`- Portal:          http://localhost:${config.port}/`);
    console.log(`- Admin Dashboard: http://localhost:${config.port}/admin`);
    console.log(`- Salesperson PWA: http://localhost:${config.port}/app`);
  });
  return { app, server };
}

if (require.main === module) {
  startServer().catch((err) => {
    console.error('Failed to start server:', err);
    process.exit(1);
  });
}

module.exports = {
  createApp,
  startServer,
};
