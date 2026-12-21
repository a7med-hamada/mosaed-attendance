const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const fs = require('fs');
const path = require('path');
const { db, logAudit, uploadsDir, getTodayString, getCurrentTimeString, getCompanyFeatures } = require('./database');
const { PACKAGES, SUPPORT_WHATSAPP } = require('./support');
const {
  JWT_SECRET,
  getClientIp,
  parseDeviceInfo,
  validatePasswordStrength,
  setAuthCookie,
  clearAuthCookie,
  extractToken,
  normalizeDigits,
  getPhoneVariants,
  isValidPhone,
  normalizeEmail,
  isValidEmailFormat
} = require('./security-config');
const { createRateLimiter } = require('./rate-limit');

const router = express.Router();
const registrationRateLimiter = createRateLimiter({
  windowMs: 60 * 60 * 1000,
  max: 10,
  message: 'تم تجاوز عدد محاولات إنشاء الحساب. يرجى المحاولة لاحقاً.'
});

const LOGIN_MAX_FAILED = 5;
const LOGIN_IP_MAX_FAILED = 15;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOCK_DURATIONS_SEC = [120, 300, 900]; // 2m -> 5m -> 15m

function formatArabicWaitTime(totalSeconds) {
  const sec = Math.max(1, Math.ceil(totalSeconds));
  const mins = Math.floor(sec / 60);
  const remSec = sec % 60;
  if (mins <= 0) return `${sec} ثانية`;
  if (mins === 1 && remSec === 0) return 'دقيقة واحدة';
  if (mins === 2 && remSec === 0) return 'دقيقتين';
  const minText = mins === 1 ? 'دقيقة' : (mins === 2 ? 'دقيقتين' : `${mins} دقائق`);
  return remSec > 0 ? `${minText} و ${remSec} ثانية` : minText;
}

function getActiveLoginLock(keys) {
  const now = Date.now();
  let maxLockedUntil = 0;
  const selectStmt = db.prepare('SELECT locked_until FROM login_attempts WHERE attempt_key = ?');
  for (const key of keys) {
    if (!key) continue;
    const row = selectStmt.get(key);
    if (row && row.locked_until > now && row.locked_until > maxLockedUntil) {
      maxLockedUntil = row.locked_until;
    }
  }
  return maxLockedUntil > now ? Math.max(1, Math.ceil((maxLockedUntil - now) / 1000)) : 0;
}

function recordFailedLoginAttempt(keys, maxAttemptsByKey) {
  const now = Date.now();
  const selectStmt = db.prepare('SELECT * FROM login_attempts WHERE attempt_key = ?');
  const upsertStmt = db.prepare(`
    INSERT INTO login_attempts (attempt_key, failed_count, first_failed_at, locked_until, lock_level, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(attempt_key) DO UPDATE SET
      failed_count = excluded.failed_count,
      first_failed_at = excluded.first_failed_at,
      locked_until = excluded.locked_until,
      lock_level = excluded.lock_level,
      updated_at = excluded.updated_at
  `);

  let lockedSeconds = 0;
  let minRemainingAttempts = Infinity;

  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (!key) continue;
    const maxAttempts = maxAttemptsByKey[i] || LOGIN_MAX_FAILED;
    const row = selectStmt.get(key);

    let failedCount = 0;
    let firstFailedAt = now;
    let lockLevel = row ? (row.lock_level || 0) : 0;

    if (row && row.locked_until > now) {
      const rem = Math.max(1, Math.ceil((row.locked_until - now) / 1000));
      if (rem > lockedSeconds) lockedSeconds = rem;
      continue;
    }

    if (row && (now - (row.first_failed_at || 0)) <= LOGIN_WINDOW_MS && (!row.locked_until || row.locked_until <= row.first_failed_at)) {
      failedCount = (row.failed_count || 0) + 1;
      firstFailedAt = row.first_failed_at || now;
    } else if (row && row.locked_until && row.locked_until <= now && (now - row.locked_until) <= LOGIN_WINDOW_MS) {
      // Failed again after a previous cooldown within the window -> start next round keeping lockLevel
      failedCount = (row.failed_count || 0) + 1;
      if (failedCount > maxAttempts) failedCount = 1;
      firstFailedAt = row.first_failed_at || now;
    } else {
      failedCount = 1;
      firstFailedAt = now;
      if (row && (now - (row.updated_at || 0)) > LOGIN_WINDOW_MS) {
        lockLevel = 0;
      }
    }

    let lockedUntil = 0;
    if (failedCount >= maxAttempts) {
      const idx = Math.min(lockLevel, LOCK_DURATIONS_SEC.length - 1);
      const waitSec = LOCK_DURATIONS_SEC[idx];
      lockedUntil = now + waitSec * 1000;
      lockLevel = lockLevel + 1;
      failedCount = 0;
      if (waitSec > lockedSeconds) lockedSeconds = waitSec;
    } else {
      const remaining = maxAttempts - failedCount;
      if (remaining < minRemainingAttempts && maxAttempts === LOGIN_MAX_FAILED) {
        minRemainingAttempts = remaining;
      }
    }

    upsertStmt.run(key, failedCount, firstFailedAt, lockedUntil, lockLevel, now);
  }

  return { lockedSeconds, remainingAttempts: minRemainingAttempts === Infinity ? null : minRemainingAttempts };
}

function clearLoginAttempts(keys) {
  const delStmt = db.prepare('DELETE FROM login_attempts WHERE attempt_key = ?');
  for (const key of keys) {
    if (key) delStmt.run(key);
  }
}

function findUserByPhone(rawPhone) {
  const targetVariants = getPhoneVariants(rawPhone);
  if (targetVariants.size === 0) return null;
  const candidates = db.prepare(`
    SELECT id, role, phone, is_active FROM users
    WHERE phone IS NOT NULL AND TRIM(phone) != ''
  `).all();
  for (const cand of candidates) {
    const candVariants = getPhoneVariants(cand.phone);
    for (const v of targetVariants) {
      if (candVariants.has(v)) return cand;
    }
  }
  return null;
}

function isPhoneInBranchRequests(rawPhone) {
  const targetVariants = getPhoneVariants(rawPhone);
  if (targetVariants.size === 0) return false;
  const reqs = db.prepare(`
    SELECT id, branch_phone FROM branch_requests
    WHERE status != 'rejected' AND branch_phone IS NOT NULL AND TRIM(branch_phone) != ''
  `).all();
  for (const r of reqs) {
    const rVariants = getPhoneVariants(r.branch_phone);
    for (const v of targetVariants) {
      if (rVariants.has(v)) return true;
    }
  }
  return false;
}

function getSubscriptionDetails(managerId) {
  const mgr = db.prepare('SELECT id, is_active, subscription_plan, subscription_expires_at, trial_days, created_at FROM users WHERE id = ?').get(managerId);
  if (!mgr) {
    return {
      isExpired: false,
      expired: false,
      daysRemaining: 14,
      remainingDays: 14,
      days_remaining: 14,
      plan: 'trial',
      expiresAt: null
    };
  }

  // Lifetime / Open Subscription Plan (مدى الحياة - بدون انتهاء)
  if (mgr.subscription_plan === 'lifetime' || mgr.subscription_plan === 'open') {
    return {
      isExpired: false,
      expired: false,
      isLifetime: true,
      daysRemaining: null,
      remainingDays: null,
      days_remaining: null,
      plan: 'lifetime',
      expiresAt: null
    };
  }

  let expiresAt;
  if (mgr.subscription_expires_at) {
    expiresAt = new Date(mgr.subscription_expires_at);
  } else {
    const regDate = new Date(mgr.created_at || Date.now());
    const totalTrial = mgr.trial_days || 14;
    expiresAt = new Date(regDate.getTime() + totalTrial * 24 * 60 * 60 * 1000);
  }

  const diffMs = expiresAt.getTime() - Date.now();
  const daysRemaining = Math.max(0, Math.ceil(diffMs / (1000 * 60 * 60 * 24)));
  const isExpired = diffMs <= 0;

  return {
    isExpired,
    expired: isExpired,
    daysRemaining,
    remainingDays: daysRemaining,
    days_remaining: daysRemaining,
    plan: mgr.subscription_plan || 'trial',
    expiresAt: expiresAt.toISOString()
  };
}

// Middleware to authenticate JWT
function authenticateToken(req, res, next) {
  const token = extractToken(req);

  if (!token) {
    return res.status(401).json({ success: false, error: 'غير مصرح: يرجى تسجيل الدخول أولاً' });
  }

  jwt.verify(token, JWT_SECRET, (err, user) => {
    if (err) {
      return res.status(403).json({ success: false, error: 'انتهت صلاحية الجلسة، يرجى تسجيل الدخول مجدداً' });
    }

    // Verify user account is still active (real-time suspension enforcement)
    const activeCheck = db.prepare('SELECT id, is_active, role, manager_id, parent_manager_id FROM users WHERE id = ?').get(user.id);
    if (!activeCheck || !activeCheck.is_active) {
      return res.status(403).json({ success: false, error: 'تم إيقاف حسابك مؤقتاً، يرجى مراجعة إدارة المنظومة' });
    }
    user.role = activeCheck.role;
    // If employee or sub-manager, verify primary manager company account is also active
    const primaryMgrId = activeCheck.role === 'manager' ? (activeCheck.parent_manager_id || null) : activeCheck.manager_id;
    if (primaryMgrId) {
      const mgrCheck = db.prepare('SELECT is_active FROM users WHERE id = ?').get(primaryMgrId);
      if (mgrCheck && !mgrCheck.is_active) {
        return res.status(403).json({ success: false, error: 'تم إيقاف حساب هذه المنشأة مؤقتاً، يرجى مراجعة إدارة المنظومة' });
      }
    }

    // Check subscription expiration
    const effectiveMgrId = activeCheck.role === 'manager' ? (activeCheck.parent_manager_id || activeCheck.id) : (activeCheck.manager_id || 1);
    const subCheck = getSubscriptionDetails(effectiveMgrId);
    user.subscription = subCheck;
    user.parent_manager_id = activeCheck.parent_manager_id || null;
    user.manager_id = effectiveMgrId;
    user.effective_manager_id = effectiveMgrId;

    if (subCheck.isExpired && req.method !== 'GET' && !req.path.includes('/support')) {
      return res.status(403).json({
        success: false,
        subscription_expired: true,
        error: 'لقد نفذت المدة المجانية لمنشأتكم، يرجى تجديد الاشتراك للاستمرار',
        support_phone: SUPPORT_WHATSAPP
      });
    }

    req.user = user;
    next();
  });
}

// Middleware to require Manager role
function requireManager(req, res, next) {
  if (!req.user || req.user.role !== 'manager') {
    return res.status(403).json({ success: false, error: 'صلاحيات غير كافية: هذا الإجراء مخصص لمدير النظام فقط' });
  }
  next();
}

function isManagedUser(managerId, userId) {
  if (managerId === userId) return true;
  return !!db.prepare(`
    SELECT 1 FROM users
    WHERE id = ?
      AND (
        (role = 'employee' AND (manager_id = ? OR (manager_id IS NULL AND ? = 1)))
        OR (role = 'manager' AND parent_manager_id = ?)
      )
  `).get(userId, managerId, managerId, managerId);
}

function isManagedEmployee(managerId, employeeId) {
  if (managerId === employeeId) return true;
  return !!db.prepare(`
    SELECT 1 FROM users
    WHERE id = ? AND (role = 'employee' OR id = ?)
      AND (manager_id = ? OR (manager_id IS NULL AND ? = 1) OR id = ?)
  `).get(employeeId, managerId, managerId, managerId, managerId);
}

function isManagedResource(table, managerId, resourceId) {
  const allowedTables = new Set(['departments', 'schedules', 'company_shifts']);
  if (!allowedTables.has(table)) return false;
  return !!db.prepare(`
    SELECT 1 FROM ${table}
    WHERE id = ? AND (manager_id = ? OR (manager_id IS NULL AND ? = 1))
  `).get(resourceId, managerId, managerId);
}

// POST /api/auth/register-manager (New Manager Registration)
router.post('/register-manager', registrationRateLimiter, (req, res) => {
  try {
    // Allow public manager registration unless explicitly disabled
    const allowRegistration = process.env.ALLOW_PUBLIC_REGISTRATION !== 'false';
    const registrationSecret = process.env.REGISTRATION_SECRET_PIN || '';

    if (!allowRegistration) {
      const providedPin = req.body.registration_pin || req.headers['x-registration-pin'];
      if (!registrationSecret || providedPin !== registrationSecret) {
        return res.status(403).json({
          success: false,
          error: 'التسجيل العام لمدراء جدد مغلق مؤقتاً لأسباب أمنية. يرجى التواصل مع إدارة المنظومة.'
        });
      }
    }

    const { company_name, full_name, email, password, confirm_password, phone } = req.body;

    if (!full_name || !String(full_name).trim() || !phone || !String(phone).trim() || !password) {
      return res.status(400).json({ success: false, error: 'اسم المدير، رقم الهاتف، وكلمة المرور حقول إلزامية' });
    }

    const phoneCheck = isValidPhone(phone);
    if (!phoneCheck.valid) {
      return res.status(400).json({ success: false, error: phoneCheck.error });
    }
    const cleanPhone = phoneCheck.canonical;

    const cleanEmail = normalizeEmail(email);
    if (cleanEmail && !isValidEmailFormat(cleanEmail)) {
      return res.status(400).json({ success: false, error: 'صيغة البريد الإلكتروني غير صحيحة' });
    }

    if (confirm_password && password !== confirm_password) {
      return res.status(400).json({ success: false, error: 'كلمتا المرور غير متطابقتين' });
    }

    const passStrength = validatePasswordStrength(password);
    if (!passStrength.valid) {
      return res.status(400).json({ success: false, error: passStrength.error });
    }

    // Enforce unique phone across all registered companies/accounts
    if (findUserByPhone(cleanPhone) || isPhoneInBranchRequests(cleanPhone)) {
      return res.status(400).json({ success: false, error: 'رقم الهاتف مسجل مسبقاً لشركة أو حساب آخر في النظام' });
    }

    // Enforce unique email when provided
    if (cleanEmail) {
      const existingEmail = db.prepare(`SELECT id FROM users WHERE email IS NOT NULL AND LOWER(TRIM(email)) = LOWER(?)`).get(cleanEmail);
      const existingBranchEmail = db.prepare(`SELECT id FROM branch_requests WHERE status != 'rejected' AND LOWER(TRIM(branch_email)) = LOWER(?)`).get(cleanEmail);
      if (existingEmail || existingBranchEmail) {
        return res.status(400).json({ success: false, error: 'البريد الإلكتروني مسجل مسبقاً لشركة أو حساب آخر في النظام' });
      }
    }

    const hash = bcrypt.hashSync(password, 10);
    const mgrCode = 'MGR-' + Math.floor(100 + Math.random() * 900);

    const defaultExp = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toISOString();
    const userStmt = db.prepare(`
      INSERT INTO users (employee_code, full_name, email, password_hash, role, manager_id, is_active, phone, subscription_plan, trial_days, subscription_expires_at, allow_wfh, allow_leaderboard)
      VALUES (?, ?, ?, ?, 'manager', NULL, 1, ?, 'trial', 14, ?, 0, 0)
    `);
    const newMgrResult = userStmt.run(mgrCode, full_name.trim(), cleanEmail, hash, cleanPhone, defaultExp);
    const newManagerId = newMgrResult.lastInsertRowid;

    // Create unconfigured workplace placeholder for this new manager
    db.prepare(`
      INSERT INTO workplaces (company_name, name, latitude, longitude, allowed_radius_meters, max_gps_accuracy_meters, manager_id, is_configured)
      VALUES (?, 'المقر الرئيسي', 30.0444, 31.2357, 100, 150, ?, 0)
    `).run(company_name ? company_name.trim() : 'منشأتي الجديدة', newManagerId);

    // Create unconfigured schedule placeholder for this new manager
    db.prepare(`
      INSERT INTO schedules (name, start_time, end_time, grace_period_minutes, half_day_threshold, absence_threshold, working_days, manager_id, is_configured, is_default)
      VALUES ('الدوام الرسمي العام', '09:00', '17:00', 15, '12:00', '13:00', '0,1,2,3,4', ?, 0, 1)
    `).run(newManagerId);

    // Create default department placeholder for this new manager
    db.prepare(`
      INSERT INTO departments (name, description, manager_name, manager_id)
      VALUES ('الإدارة العامة', 'القسم الافتراضي للشركة', ?, ?)
    `).run(full_name.trim(), newManagerId);

    const clientIp = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
    logAudit(newManagerId, full_name, 'CREATE_MANAGER_ACCOUNT', 'users', newManagerId, null, { email: cleanEmail, phone: cleanPhone }, 'إنشاء حساب مدير جديد مستقل', clientIp);

    const payload = {
      id: newManagerId,
      employee_code: mgrCode,
      full_name: full_name.trim(),
      email: cleanEmail,
      phone: cleanPhone,
      role: 'manager',
      manager_id: newManagerId
    };

    const token = jwt.sign(payload, JWT_SECRET, {
      expiresIn: '7d',
      issuer: 'workforce-attendance',
      audience: 'workforce-api'
    });

    setAuthCookie(res, token);

    res.json({
      success: true,
      message: 'تم إنشاء حساب المدير بنجاح',
      token,
      user: {
        id: newManagerId,
        employee_code: mgrCode,
        full_name: full_name.trim(),
        email: cleanEmail,
        phone: cleanPhone,
        role: 'manager',
        manager_id: newManagerId,
        company_name: company_name || 'منشأتي الجديدة',
        features: { wfh: false, leaderboard: false }
      }
    });
  } catch (error) {
    console.error('Register manager error:', error);
    res.status(500).json({ success: false, error: 'فشل في إنشاء حساب المدير' });
  }
});

// POST /api/auth/login
router.post('/login', (req, res) => {
  try {
    const { identifier, password } = req.body;
    if (!identifier || !password) {
      return res.status(400).json({ success: false, error: 'يرجى إدخال البريد الإلكتروني أو رقم الهاتف أو الرقم الوظيفي وكلمة المرور' });
    }

    const rawIdent = normalizeDigits(String(identifier)).trim();
    const normIdent = rawIdent.toLowerCase();
    const clientIp = getClientIp(req);

    // Find user by email, employee_code, or normalized phone number
    let user = db.prepare(`
      SELECT u.*, d.name as department_name, s.name as schedule_name,
             s.start_time, s.end_time, s.grace_period_minutes, s.half_day_threshold, s.absence_threshold, s.working_days
      FROM users u
      LEFT JOIN departments d ON u.department_id = d.id
      LEFT JOIN schedules s ON u.schedule_id = s.id
      WHERE ((u.email IS NOT NULL AND LOWER(TRIM(u.email)) = LOWER(?)) OR UPPER(TRIM(u.employee_code)) = UPPER(?))
    `).get(rawIdent, rawIdent);

    if (!user) {
      const phoneMatched = findUserByPhone(rawIdent);
      if (phoneMatched) {
        user = db.prepare(`
          SELECT u.*, d.name as department_name, s.name as schedule_name,
                 s.start_time, s.end_time, s.grace_period_minutes, s.half_day_threshold, s.absence_threshold, s.working_days
          FROM users u
          LEFT JOIN departments d ON u.department_id = d.id
          LEFT JOIN schedules s ON u.schedule_id = s.id
          WHERE u.id = ?
        `).get(phoneMatched.id);
      }
    }

    const lockKeys = [
      `ip:${clientIp}`,
      `ident:${normIdent}`,
      user ? `acct:${user.id}` : null
    ];
    const maxAttemptsMap = [LOGIN_IP_MAX_FAILED, LOGIN_MAX_FAILED, LOGIN_MAX_FAILED];

    const activeLockSec = getActiveLoginLock(lockKeys);
    if (activeLockSec > 0) {
      res.setHeader('Retry-After', activeLockSec);
      return res.status(429).json({
        success: false,
        locked: true,
        retry_after_seconds: activeLockSec,
        error: `تم إيقاف تسجيل الدخول مؤقتاً بسبب كثرة المحاولات الخاطئة. يرجى الانتظار ${formatArabicWaitTime(activeLockSec)} ثم المحاولة مرة أخرى.`
      });
    }

    if (!user) {
      const attemptState = recordFailedLoginAttempt(lockKeys, maxAttemptsMap);
      if (attemptState.lockedSeconds > 0) {
        res.setHeader('Retry-After', attemptState.lockedSeconds);
        return res.status(429).json({
          success: false,
          locked: true,
          retry_after_seconds: attemptState.lockedSeconds,
          error: `تم إيقاف تسجيل الدخول مؤقتاً بسبب تكرار المحاولات الخاطئة. يرجى الانتظار ${formatArabicWaitTime(attemptState.lockedSeconds)} ثم المحاولة مرة أخرى.`
        });
      }
      return res.status(401).json({ success: false, error: 'بيانات الدخول غير صحيحة' });
    }

    if (!user.is_active) {
      return res.status(403).json({ success: false, error: 'تم تعطيل هذا الحساب، يرجى مراجعة إدارة المنظومة' });
    }

    if (user.role === 'employee' && user.manager_id) {
      const mgr = db.prepare('SELECT is_active FROM users WHERE id = ?').get(user.manager_id);
      if (mgr && !mgr.is_active) {
        return res.status(403).json({ success: false, error: 'تم إيقاف حساب هذه المنشأة مؤقتاً، يرجى مراجعة إدارة المنظومة' });
      }
    }

    const isMatch = bcrypt.compareSync(password, user.password_hash);
    if (!isMatch) {
      const attemptState = recordFailedLoginAttempt(lockKeys, maxAttemptsMap);
      if (attemptState.lockedSeconds > 0) {
        res.setHeader('Retry-After', attemptState.lockedSeconds);
        return res.status(429).json({
          success: false,
          locked: true,
          retry_after_seconds: attemptState.lockedSeconds,
          error: `تم إيقاف تسجيل الدخول مؤقتاً بسبب تكرار إدخال كلمة مرور خاطئة. يرجى الانتظار ${formatArabicWaitTime(attemptState.lockedSeconds)} ثم المحاولة مرة أخرى.`
        });
      }
      const remMsg = (attemptState.remainingAttempts !== null && attemptState.remainingAttempts <= 3)
        ? ` (متبقي ${attemptState.remainingAttempts} ${attemptState.remainingAttempts === 1 ? 'محاولة واحدة' : 'محاولات'} قبل الإيقاف المؤقت)`
        : '';
      return res.status(401).json({ success: false, error: `بيانات الدخول غير صحيحة${remMsg}` });
    }

    // Successful password verification -> reset failed attempt counters
    clearLoginAttempts([`ident:${normIdent}`, `acct:${user.id}`, `ip:${clientIp}`]);

    const effectiveManagerId = user.role === 'manager' ? (user.parent_manager_id || user.id) : (user.manager_id || 1);
    const subStatus = getSubscriptionDetails(effectiveManagerId);

    // If subscription has expired, return subscription_expired gate with packages and WhatsApp
    if (subStatus.isExpired) {
      return res.status(200).json({
        success: false,
        subscription_expired: true,
        error: 'لقد نفذت المدة المجانية',
        message: 'لقد نفذت المدة المجانية لمنشأتكم. يرجى تجديد الاشتراك للاستمرار في استخدام المنظومة.',
        support_phone: SUPPORT_WHATSAPP,
        whatsapp_url: `https://wa.me/201093320211`,
        company_id: effectiveManagerId,
        user_name: user.full_name,
        role: user.role,
        packages: PACKAGES
      });
    }

    const payload = {
      id: user.id,
      employee_code: user.employee_code,
      full_name: user.full_name,
      email: user.email,
      role: user.role,
      department_id: user.department_id,
      schedule_id: user.schedule_id,
      manager_id: effectiveManagerId
    };

    const token = jwt.sign(payload, JWT_SECRET, {
      expiresIn: '7d',
      issuer: 'workforce-attendance',
      audience: 'workforce-api'
    });

    // Safe user profile without password hash
    const { password_hash, ...safeUser } = user;
    safeUser.manager_id = effectiveManagerId;
    safeUser.subscription = subStatus;
    safeUser.features = getCompanyFeatures(effectiveManagerId);
    safeUser.has_face_enrolled = !!user.face_descriptor;
    safeUser.face_enrolled_at = user.face_enrolled_at || null;
    safeUser.face_descriptor = user.face_descriptor ? (typeof user.face_descriptor === 'string' ? JSON.parse(user.face_descriptor) : user.face_descriptor) : null;

    let wpLogin = db.prepare('SELECT company_name FROM workplaces WHERE manager_id = ? LIMIT 1').get(effectiveManagerId);
    if (!wpLogin && effectiveManagerId === 1) {
      wpLogin = db.prepare('SELECT company_name FROM workplaces WHERE id = 1').get();
    }
    safeUser.company_name = (wpLogin && wpLogin.company_name) ? wpLogin.company_name : (user.role === 'manager' ? user.full_name : '');

    // Set HttpOnly Secure Cookie
    setAuthCookie(res, token);

    // Track login IP and device, and alert on suspicious / new device login
    const userAgent = req.headers['user-agent'] || 'غير معروف';
    const deviceInfo = parseDeviceInfo(userAgent);
    const isNewDeviceOrIp = user.last_login_ip && (user.last_login_ip !== clientIp || user.last_login_device !== deviceInfo);

    try {
      db.prepare(`
        UPDATE users
        SET last_login_ip = ?, last_login_at = CURRENT_TIMESTAMP, last_login_device = ?
        WHERE id = ?
      `).run(clientIp, deviceInfo, user.id);
    } catch (dbErr) {
      console.warn('Failed to update login tracking:', dbErr);
    }

    logAudit(user.id, user.full_name, 'USER_LOGIN', 'users', user.id, null, { ip: clientIp, device: deviceInfo, isNewDevice: isNewDeviceOrIp }, 'تسجيل دخول ناجح للمنظومة', clientIp);

    // If manager and phone exists, send instant WhatsApp security alert for new device/IP or first recorded login
    if (user.role === 'manager' && user.phone && (isNewDeviceOrIp || !user.last_login_ip)) {
      try {
        const { sendWhatsAppMessage } = require('./whatsapp');
        const cairoTime = getCurrentTimeString ? getCurrentTimeString() : '';
        const cairoDate = getTodayString ? getTodayString() : '';
        const waMsg = `تنبيه أمني - وقتي | WAQTY\n` +
          `مرحباً ${user.full_name}،\n` +
          `تم تسجيل الدخول إلى حسابك الإداري:\n` +
          `• التاريخ: ${cairoDate} الساعة ${cairoTime}\n` +
          `• الجهاز: ${deviceInfo}\n` +
          `• عنوان الشبكة (IP): ${clientIp}\n\n` +
          `إذا لم تكن أنت من قام بالدخول، يرجى تغيير كلمة المرور فوراً من داخل المنظومة لحماية بيانات منشأتك.`;
        sendWhatsAppMessage({
          phone: user.phone,
          name: user.full_name,
          role: 'manager',
          type: 'security_alert',
          message: waMsg
        }).catch(err => console.warn('Security WhatsApp alert error:', err));
      } catch (waErr) {
        console.warn('WhatsApp alert trigger warning:', waErr);
      }
    }

    res.json({
      success: true,
      token,
      user: safeUser
    });
  } catch (error) {
    console.error('Login error:', error);
    res.status(500).json({ success: false, error: 'حدث خطأ في الخادم أثناء تسجيل الدخول' });
  }
});

// GET /api/auth/me
router.get('/me', authenticateToken, (req, res) => {
  try {
    const user = db.prepare(`
      SELECT u.id, u.employee_code, u.full_name, u.email, u.role, u.department_id, u.manager_id, u.parent_manager_id,
             u.job_title, u.phone, u.hire_date, u.base_salary, u.schedule_id, u.is_active, u.profile_photo,
             u.payout_method, u.payout_account_number, u.payout_provider_name, u.payout_notes,
             u.face_descriptor, u.face_photo, u.face_enrolled_at,
             u.payout_method, u.payout_account_number, u.payout_provider_name, u.payout_notes,
             d.name as department_name,
             s.name as schedule_name, s.start_time, s.end_time, s.grace_period_minutes, s.half_day_threshold, s.absence_threshold, s.working_days
      FROM users u
      LEFT JOIN departments d ON u.department_id = d.id
      LEFT JOIN schedules s ON u.schedule_id = s.id
      WHERE u.id = ?
    `).get(req.user.id);

    if (!user || !user.is_active) {
      return res.status(404).json({ success: false, error: 'المستخدم غير موجود أو تم تعطيل حسابه' });
    }

    const effectiveCompanyManagerId = user.role === 'manager' ? (user.parent_manager_id || user.id) : (user.manager_id || 1);
    user.effective_manager_id = effectiveCompanyManagerId;
    user.manager_id = effectiveCompanyManagerId;
    user.is_primary_manager = user.role === 'manager' && !user.parent_manager_id;

    let wp = db.prepare('SELECT company_name FROM workplaces WHERE manager_id = ? LIMIT 1').get(user.manager_id);
    if (!wp && user.manager_id === 1) {
      wp = db.prepare('SELECT company_name FROM workplaces WHERE id = 1').get();
    }
    user.company_name = (wp && wp.company_name) ? wp.company_name : (user.role === 'manager' ? user.full_name : '');

    user.subscription = getSubscriptionDetails(user.manager_id);
    user.features = getCompanyFeatures(user.manager_id);
    user.has_face_enrolled = !!user.face_descriptor;
    user.face_descriptor = user.face_descriptor ? (typeof user.face_descriptor === 'string' ? JSON.parse(user.face_descriptor) : user.face_descriptor) : null;

    res.json({ success: true, user });
  } catch (error) {
    console.error('Me endpoint error:', error);
    res.status(500).json({ success: false, error: 'فشل في استرداد بيانات المستخدم' });
  }
});

// PUT /api/auth/profile (Update current logged-in user profile)
router.put('/profile', authenticateToken, (req, res) => {
  try {
    const userId = req.user.id;
    const { full_name, email, phone, job_title, password, confirm_password, company_name, profile_photo, payout_method, payout_account_number, payout_provider_name, payout_notes } = req.body;

    if (!full_name || !String(full_name).trim()) {
      return res.status(400).json({ success: false, error: 'الاسم الكامل حقل إلزامي' });
    }

    const cleanEmail = normalizeEmail(email);
    if (cleanEmail && !isValidEmailFormat(cleanEmail)) {
      return res.status(400).json({ success: false, error: 'صيغة البريد الإلكتروني غير صحيحة' });
    }

    // Check email uniqueness if provided
    if (cleanEmail) {
      const existing = db.prepare('SELECT id FROM users WHERE email IS NOT NULL AND LOWER(TRIM(email)) = LOWER(?) AND id != ?').get(cleanEmail, userId);
      if (existing) {
        return res.status(400).json({ success: false, error: 'البريد الإلكتروني مستخدم بالفعل لحساب آخر' });
      }
    }

    let cleanPhone = null;
    if (phone && String(phone).trim()) {
      const phoneCheck = isValidPhone(phone);
      if (!phoneCheck.valid) {
        return res.status(400).json({ success: false, error: phoneCheck.error });
      }
      cleanPhone = phoneCheck.canonical;
      const phoneOwner = findUserByPhone(cleanPhone);
      if (phoneOwner && phoneOwner.id !== userId) {
        return res.status(400).json({ success: false, error: 'رقم الهاتف مستخدم بالفعل لحساب آخر' });
      }
    }

    // Password change check
    let newHash = null;
    if (password && password.trim().length > 0) {
      if (confirm_password && password !== confirm_password) {
        return res.status(400).json({ success: false, error: 'كلمتا المرور غير متطابقتين' });
      }
      if (password.length < 6) {
        return res.status(400).json({ success: false, error: 'يجب ألا تقل كلمة المرور عن 6 خانات' });
      }
      newHash = bcrypt.hashSync(password, 10);
    }

    // Handle avatar update if base64 provided
    let photoUrl = null;
    if (profile_photo && profile_photo.startsWith('data:image')) {
      photoUrl = profile_photo;
      try {
        if (!process.env.VERCEL) {
          const matches = profile_photo.match(/^data:([A-Za-z-+\/]+);base64,(.+)$/);
          let buffer;
          let ext = 'jpg';
          if (matches && matches.length === 3) {
            ext = matches[1].includes('png') ? 'png' : 'jpg';
            buffer = Buffer.from(matches[2], 'base64');
          } else {
            buffer = Buffer.from(profile_photo, 'base64');
          }
          const fileName = `avatar_user${userId}_${Date.now()}.${ext}`;
          const filePath = path.join(uploadsDir, fileName);
          fs.writeFileSync(filePath, buffer);
        }
      } catch (imgErr) {
        console.warn('Optional local avatar file write skipped:', imgErr.message);
      }
    }

    // Update query
    let query = `
      UPDATE users SET
        full_name = ?, email = ?, phone = ?, job_title = ?,
        payout_method = COALESCE(?, payout_method),
        payout_account_number = COALESCE(?, payout_account_number),
        payout_provider_name = COALESCE(?, payout_provider_name),
        payout_notes = COALESCE(?, payout_notes)
    `;
    const params = [
      full_name.trim(),
      cleanEmail,
      cleanPhone,
      job_title ? job_title.trim() : null,
      payout_method !== undefined ? payout_method : null,
      payout_account_number !== undefined ? (payout_account_number ? String(payout_account_number).trim() : '') : null,
      payout_provider_name !== undefined ? (payout_provider_name ? String(payout_provider_name).trim() : '') : null,
      payout_notes !== undefined ? (payout_notes ? String(payout_notes).trim() : '') : null
    ];

    if (newHash) {
      query += `, password_hash = ? `;
      params.push(newHash);
    }

    if (photoUrl) {
      query += `, profile_photo = ? `;
      params.push(photoUrl);
    }

    query += ` WHERE id = ? `;
    params.push(userId);

    db.prepare(query).run(...params);

    // If manager updated company_name
    if (req.user.role === 'manager' && company_name) {
      const effectiveMgrId = req.user.manager_id || userId;
      db.prepare(`UPDATE workplaces SET company_name = ? WHERE manager_id = ? OR (manager_id IS NULL AND ? = 1)`).run(company_name.trim(), effectiveMgrId, effectiveMgrId);
    }

    // Fetch updated user
    const updatedUser = db.prepare(`
      SELECT u.id, u.employee_code, u.full_name, u.email, u.role, u.department_id, u.manager_id,
             u.job_title, u.phone, u.hire_date, u.base_salary, u.schedule_id, u.is_active, u.profile_photo,
             d.name as department_name,
             s.name as schedule_name
      FROM users u
      LEFT JOIN departments d ON u.department_id = d.id
      LEFT JOIN schedules s ON u.schedule_id = s.id
      WHERE u.id = ?
    `).get(userId);

    updatedUser.manager_id = updatedUser.role === 'manager' ? (req.user.manager_id || updatedUser.id) : (updatedUser.manager_id || 1);
    updatedUser.features = getCompanyFeatures(updatedUser.manager_id);

    const clientIp = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
    logAudit(userId, full_name, 'UPDATE_PROFILE', 'users', userId, null, { full_name, email, phone, job_title }, 'تحديث الملف الشخصي للمستخدم', clientIp);

    res.json({
      success: true,
      message: 'تم تحديث البيانات الشخصية بنجاح',
      user: updatedUser
    });
  } catch (error) {
    console.error('Update profile error:', error);
    res.status(500).json({ success: false, error: 'فشل في تحديث الملف الشخصي' });
  }
});

// POST /api/auth/verify-password (Manager verification before sensitive admin actions)
router.post('/verify-password', authenticateToken, (req, res) => {
  try {
    const { password } = req.body;
    if (!password) {
      return res.status(400).json({ success: false, error: 'يرجى إدخال كلمة المرور' });
    }

    const user = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(req.user.id);
    if (!user) {
      return res.status(404).json({ success: false, error: 'المستخدم غير موجود' });
    }

    const isValid = bcrypt.compareSync(password, user.password_hash);
    if (!isValid) {
      return res.status(400).json({ success: false, error: 'كلمة المرور غير صحيحة، يرجى المحاولة مجدداً' });
    }

    res.json({
      success: true,
      verified: true,
      message: 'تم تأكيد الهوية بنجاح'
    });
  } catch (error) {
    console.error('Verify password error:', error);
    res.status(500).json({ success: false, error: 'فشل في التحقق من كلمة المرور' });
  }
});

// POST /api/auth/face-enroll (Biometric Face ID Enrollment for Employee)
router.post('/face-enroll', authenticateToken, (req, res) => {
  try {
    const { descriptor, photo } = req.body;
    if (!descriptor || !Array.isArray(descriptor) || descriptor.length !== 128) {
      return res.status(400).json({
        success: false,
        error: 'بيانات ملامح بصمة الوجه غير مكتملة، يرجى إعادة المحاولة والتأكد من وضوح الإضاءة ومواجهة الكاميرا مباشرة'
      });
    }

    const userId = req.user.id;
    const enrolledAt = new Date().toISOString();

    db.prepare(`
      UPDATE users SET
        face_descriptor = ?,
        face_photo = COALESCE(?, face_photo),
        face_enrolled_at = ?
      WHERE id = ?
    `).run(JSON.stringify(descriptor), photo || null, enrolledAt, userId);

    const clientIp = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
    logAudit(userId, req.user.full_name, 'FACE_ID_ENROLLED', 'users', userId, null, null, 'تسجيل بصمة الوجه البيومترية للمرة الأولى بنجاح', clientIp);

    res.json({
      success: true,
      message: 'تم تسجيل وتوثيق بصمة وجهك بنجاح! يمكنك الآن تسجيل الحضور بسهولة وأمان.',
      face_enrolled_at: enrolledAt
    });
  } catch (err) {
    console.error('Face enroll error:', err);
    res.status(500).json({ success: false, error: 'حدث خطأ أثناء حفظ بصمة الوجه' });
  }
});

// POST /api/auth/logout
router.post('/logout', (req, res) => {
  clearAuthCookie(res);
  res.json({ success: true, message: 'تم تسجيل الخروج بنجاح' });
});

module.exports = {
  router,
  authenticateToken,
  requireManager,
  getSubscriptionDetails,
  isManagedUser,
  isManagedEmployee,
  isManagedResource
};
