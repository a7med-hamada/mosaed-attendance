const express = require('express');
const cors = require('cors');
const compression = require('compression');
const path = require('path');
const fs = require('fs');
const dotenv = require('dotenv');

dotenv.config();

const { seedDatabase } = require('./seed');
const authModule = require('./auth');
const attendanceRouter = require('./attendance');
const correctionsRouter = require('./corrections');
const employeesRouter = require('./employees');
const departmentsRouter = require('./departments');
const schedulesRouter = require('./schedules');
const settingsRouter = require('./settings');
const reportsRouter = require('./reports');
const notificationsRouter = require('./notifications');
const auditRouter = require('./audit');
const { advancesRouter, bonusesRouter, deductionsRouter } = require('./advances-bonuses');
const { leavesRouter, permissionsRouter } = require('./leaves-permissions');
const whatsappModule = require('./whatsapp');
const superAdminRouter = require('./super-admin');
const branchesRouter = require('./branches');
const supportModule = require('./support');
const wfhModule = require('./wfh');
const { cloudSyncMiddleware, loadFromCloud } = require('./cloud-sync');

// Auto seed on boot
seedDatabase();
loadFromCloud(true).catch((error) => {
  console.error('[CloudSync] Initial load failed:', error.message);
});

const app = express();
const PORT = process.env.PORT || 3000;

const allowedOrigins = new Set(
  (process.env.CORS_ORIGINS || '')
    .split(',')
    .map(origin => origin.trim().replace(/\/+$/, ''))
    .filter(Boolean)
);

app.disable('x-powered-by');
app.use(compression({ threshold: 1024 }));
const proxyHops = Number.parseInt(process.env.TRUST_PROXY_HOPS || '1', 10);
app.set('trust proxy', (Number.isInteger(proxyHops) && proxyHops >= 0) ? proxyHops : 1);

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(self), geolocation=(self), microphone=()');
  if (process.env.NODE_ENV === 'production') {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  // Cloudflare trace reflection (useful for debugging WAF blocks and incident tracking)
  const cfRay = req.headers['cf-ray'];
  if (cfRay) {
    res.setHeader('CF-Ray', String(cfRay));
  }
  next();
});

app.use(cors({
  origin(origin, callback) {
    if (allowedOrigins.size === 0 || !origin || allowedOrigins.has(origin.replace(/\/+$/, ''))) {
      return callback(null, true);
    }
    callback(null, false);
  }
}));
// Support large body for camera selfies in base64
app.use(express.json({ limit: '15mb' }));
app.use(express.urlencoded({ extended: true, limit: '15mb' }));

// Static files directory
const publicDir = path.join(__dirname, '..', 'public');

// Dedicated secret URL routes for Platform Owner Dashboard (strictly isolated from main site navigation)
app.use((req, res, next) => {
  const normPath = req.path.toLowerCase().replace(/\/+$/, '');
  if (
    normPath === '/super-admin' ||
    normPath === '/super-admin/index.html' ||
    normPath === '/super-admin.html' ||
    normPath === '/owner' ||
    normPath === '/owner/index.html' ||
    normPath === '/owner-portal' ||
    normPath === '/owner-portal/index.html' ||
    normPath === '/platform-admin'
  ) {
    const targetFile = fs.existsSync(path.join(publicDir, 'super-admin', 'index.html'))
      ? path.join(publicDir, 'super-admin', 'index.html')
      : path.join(publicDir, 'super-admin.html');
    return res.sendFile(targetFile, { dotfiles: 'allow' });
  }
  next();
});

// Dedicated routes for Register Page
app.get(['/register', '/signup', '/login'], (req, res) => {
  res.sendFile('index.html', { root: publicDir });
});

// Prevent stale caching of HTML and Service Worker
app.use((req, res, next) => {
  if (req.path === '/' || req.path.endsWith('.html') || req.path === '/sw.js') {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
  }
  next();
});

// Serve static assets with safe path validation
app.use('/uploads', (req, res, next) => {
  const safeFilename = path.basename(req.path);
  if (req.path.includes('..') || !/\.(svg|png|jpe?g|webp|gif)$/i.test(safeFilename)) {
    return res.sendStatus(404);
  }
  next();
});
app.use(express.static(publicDir));
app.use('/uploads', express.static(path.join(publicDir, 'uploads')));

// Cloud Persistence Sync Middleware (preserves all settings, attendance check-in/out, and user data across deployments)
app.use(cloudSyncMiddleware);

// API Routes
app.use('/api/auth', authModule.router);
app.use('/api/attendance', attendanceRouter);
app.use('/api/corrections', correctionsRouter);
app.use('/api/employees', employeesRouter);
app.use('/api/departments', departmentsRouter);
app.use('/api/schedules', schedulesRouter);
app.use('/api/settings', settingsRouter);
app.use('/api/reports', reportsRouter);
app.use('/api/notifications', notificationsRouter);
app.use('/api/audit', auditRouter);
app.use('/api/advances', advancesRouter);
app.use('/api/bonuses', bonusesRouter);
app.use('/api/deductions', deductionsRouter);
app.use('/api/leaves', leavesRouter);
app.use('/api/permissions', permissionsRouter);
app.use('/api/whatsapp', whatsappModule.router);
app.use('/api/branches', branchesRouter);
app.use('/api/super-admin', superAdminRouter);
app.use('/api/support', supportModule.router);
app.use('/api/wfh', wfhModule.router);

// Fallback to SPA index.html
app.use((req, res) => {
  if (req.path.startsWith('/api')) {
    return res.status(404).json({ success: false, error: 'نقطة النهاية غير موجودة' });
  }
  res.sendFile(path.join(publicDir, 'index.html'), { dotfiles: 'allow' }, (err) => {
    if (err && !res.headersSent) res.status(404).end();
  });
});

// Start server
if (!process.env.VERCEL) {
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`=======================================================`);
    console.log(`🚀 Workforce Attendance & HR System is running!`);
    console.log(`📡 URL: http://0.0.0.0:${PORT}`);
    console.log('🔐 Use manager registration to create an account.');
    console.log(`=======================================================`);
  });
}

module.exports = app;
