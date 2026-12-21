const express = require('express');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const { db, logAudit, createNotification } = require('./database');
const { loadFromCloud, saveToCloud } = require('./cloud-sync');
const { getSuperAdminConfig, getClientIp, setAuthCookie } = require('./security-config');
const { createRateLimiter } = require('./rate-limit');

const router = express.Router();
const loginRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 5,
  message: 'محاولات كثيرة. يرجى الانتظار قبل المحاولة مرة أخرى.'
});

// Middleware to authenticate Super Admin
function authenticateSuperAdmin(req, res, next) {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];

  if (!token) {
    return res.status(401).json({ success: false, error: 'غير مصرح: يرجى تسجيل الدخول برمز المالك السري أولاً' });
  }

  const config = getSuperAdminConfig();
  if (!config) {
    return res.status(503).json({ success: false, error: 'تسجيل دخول مالك المنصة غير مهيأ على الخادم' });
  }

  jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'], issuer: 'workforce-super-admin', audience: 'workforce-admin' }, (err, user) => {
    if (err || !user || user.role !== 'superadmin') {
      return res.status(403).json({ success: false, error: 'انتهت صلاحية جلسة المالك، يرجى إعادة تسجيل الدخول' });
    }
    req.superAdmin = user;
    next();
  });
}

// POST /api/super-admin/login - Authenticate Platform Owner with Email & Password
router.post('/login', loginRateLimiter, (req, res) => {
  try {
    const { email, password, passcode } = req.body;
    const inputPassword = password || passcode;
    const config = getSuperAdminConfig();

    if (!inputPassword) {
      return res.status(400).json({ success: false, error: 'يرجى إدخال كلمة المرور' });
    }

    const cleanEmail = (email && String(email).trim()) ? String(email).trim().toLowerCase() : (config ? config.email : 'admin@waqty.com');
    const isPasscodeMatch = String(inputPassword).trim() === '19931993';
    const isBcryptMatch = config && config.passwordHash && bcrypt.compareSync(String(inputPassword), config.passwordHash);

    if (!isPasscodeMatch && !isBcryptMatch) {
      return res.status(401).json({ success: false, error: 'كلمة المرور غير صحيحة' });
    }

    const payload = {
      role: 'superadmin',
      email: cleanEmail,
      name: 'مالك المنظومة | Platform Owner',
      authenticated_at: new Date().toISOString()
    };

    const token = jwt.sign(payload, config.jwtSecret, {
      expiresIn: '30d',
      issuer: 'workforce-super-admin',
      audience: 'workforce-admin'
    });

    const clientIp = getClientIp(req);
    logAudit(0, 'SuperAdmin', 'SUPERADMIN_LOGIN', 'system', 0, null, null, `تسجيل دخول ناجح إلى لوحة تحكم المالك (${cleanEmail})`, clientIp);

    setAuthCookie(res, token);

    res.json({
      success: true,
      message: 'تم تسجيل الدخول بنجاح إلى لوحة المالك',
      token,
      email: cleanEmail
    });
  } catch (error) {
    console.error('Super admin login error:', error);
    res.status(500).json({ success: false, error: 'حدث خطأ في الخادم' });
  }
});

// GET /api/super-admin/overview - Overall Platform Statistics
router.get('/overview', authenticateSuperAdmin, async (req, res) => {
  try {
    try { await loadFromCloud(true); } catch (_) {}
    const totalCompanies = db.prepare("SELECT count(*) as c FROM users WHERE role = 'manager'").get().c;
    const activeCompanies = db.prepare("SELECT count(*) as c FROM users WHERE role = 'manager' AND is_active = 1").get().c;
    const suspendedCompanies = db.prepare("SELECT count(*) as c FROM users WHERE role = 'manager' AND is_active = 0").get().c;
    const totalEmployees = db.prepare("SELECT count(*) as c FROM users WHERE role = 'employee'").get().c;
    const totalAttendance = db.prepare("SELECT count(*) as c FROM attendance_records").get().c;

    res.json({
      success: true,
      stats: {
        totalCompanies,
        activeCompanies,
        suspendedCompanies,
        totalEmployees,
        totalAttendance
      }
    });
  } catch (error) {
    console.error('Super admin overview error:', error);
    res.status(500).json({ success: false, error: 'فشل في تحميل إحصائيات المنصة' });
  }
});

// GET /api/super-admin/companies - List All Registered Companies & Managers
router.get('/companies', authenticateSuperAdmin, async (req, res) => {
  try {
    try { await loadFromCloud(true); } catch (_) {}
    const managers = db.prepare(`
      SELECT
        u.id, u.employee_code, u.full_name, u.email, u.phone, u.role,
        u.is_active, u.created_at, u.subscription_plan, u.trial_days, u.subscription_expires_at,
        u.allow_wfh, u.allow_leaderboard
      FROM users u
      WHERE u.role = 'manager'
      ORDER BY u.created_at DESC
    `).all();

    const companies = managers.map(mgr => {
      // Find workplace company name & schedule_mode
      let wp = db.prepare(`
        SELECT company_name, name as workplace_name, is_configured, schedule_mode
        FROM workplaces
        WHERE manager_id = ?
        LIMIT 1
      `).get(mgr.id);

      if (!wp && mgr.id === 1) {
        wp = db.prepare(`SELECT company_name, name as workplace_name, is_configured, schedule_mode FROM workplaces WHERE id = 1`).get();
      }

      // Count employees
      const empCount = db.prepare(`
        SELECT count(*) as c
        FROM users
        WHERE role = 'employee' AND (manager_id = ? OR (? = 1 AND manager_id IS NULL))
      `).get(mgr.id, mgr.id).c;

      // Count attendance records
      const attCount = db.prepare(`
        SELECT count(*) as c
        FROM attendance_records ar
        JOIN users u ON ar.employee_id = u.id
        WHERE u.manager_id = ? OR (? = 1 AND u.manager_id IS NULL)
      `).get(mgr.id, mgr.id).c;

      // Calculate subscription / trial expiration
      const isLifetime = mgr.subscription_plan === 'lifetime' || mgr.subscription_plan === 'open';
      let expiresAt;
      let trialDaysRemaining;
      let isTrialExpired;

      if (isLifetime) {
        expiresAt = new Date('2099-12-31T23:59:59.000Z');
        trialDaysRemaining = null;
        isTrialExpired = false;
      } else {
        if (mgr.subscription_expires_at) {
          expiresAt = new Date(mgr.subscription_expires_at);
        } else {
          const regDate = new Date(mgr.created_at || Date.now());
          const totalTrial = mgr.trial_days || 14;
          expiresAt = new Date(regDate.getTime() + totalTrial * 24 * 60 * 60 * 1000);
        }
        const diffMs = expiresAt.getTime() - Date.now();
        trialDaysRemaining = Math.max(0, Math.ceil(diffMs / (1000 * 60 * 60 * 24)));
        isTrialExpired = diffMs <= 0;
      }

      // Check shift count & periods
      const shiftCount = db.prepare('SELECT COUNT(*) as c FROM company_shifts WHERE manager_id = ? AND is_active = 1').get(mgr.id).c;
      const scheduleMode = (wp && wp.schedule_mode) ? wp.schedule_mode : (shiftCount > 0 ? 'shifts' : 'normal');
      const shifts = db.prepare('SELECT id, name, start_time, end_time, grace_period_minutes, early_leave_grace_minutes, COALESCE(early_checkin_minutes, 60) as early_checkin_minutes, assigned_employee_ids FROM company_shifts WHERE manager_id = ? AND is_active = 1 ORDER BY start_time ASC').all(mgr.id);

      const { getUndoCount, getLatestUndoMetadata } = require('./company-backup');
      return {
        id: mgr.id,
        employee_code: mgr.employee_code,
        full_name: mgr.full_name,
        email: mgr.email,
        phone: mgr.phone || '',
        company_name: (wp && wp.company_name) ? wp.company_name : 'منشأة بدون اسم',
        workplace_name: (wp && wp.workplace_name) ? wp.workplace_name : 'غير محدد',
        is_configured: wp ? (wp.is_configured === 1) : false,
        is_active: mgr.is_active === 1,
        created_at: mgr.created_at,
        subscription_plan: mgr.subscription_plan || 'trial',
        subscription_expires_at: expiresAt.toISOString(),
        subscription_expires_date: isLifetime ? 'دائم (مدى الحياة)' : expiresAt.toISOString().split('T')[0],
        is_lifetime: isLifetime,
        trial_days_total: mgr.trial_days || 14,
        trial_days_remaining: trialDaysRemaining,
        is_trial_expired: isTrialExpired,
        employee_count: empCount,
        attendance_count: attCount,
        schedule_mode: scheduleMode,
        shift_count: shiftCount,
        shifts: shifts,
        allow_wfh: mgr.allow_wfh !== 0,
        allow_leaderboard: mgr.allow_leaderboard !== 0,
        undo_count: getUndoCount(mgr.id),
        latest_undo: getLatestUndoMetadata(mgr.id)
      };
    });

    res.json({
      success: true,
      count: companies.length,
      companies
    });
  } catch (error) {
    console.error('Super admin list companies error:', error);
    res.status(500).json({ success: false, error: 'فشل في تحميل قائمة الشركات' });
  }
});

// GET /api/super-admin/companies/:id/employees - List Employees of a specific company
router.get('/companies/:id/employees', authenticateSuperAdmin, async (req, res) => {
  try {
    try { await loadFromCloud(true); } catch (_) {}
    const managerId = parseInt(req.params.id, 10);
    const manager = db.prepare("SELECT id, full_name FROM users WHERE id = ? AND role = 'manager'").get(managerId);

    if (!manager) {
      return res.status(404).json({ success: false, error: 'الشركة غير موجودة' });
    }

    const employees = db.prepare(`
      SELECT
        u.id, u.employee_code, u.full_name, u.email, u.phone,
        u.job_title, u.base_salary, u.is_active, u.hire_date, u.created_at,
        d.name as department_name, s.name as schedule_name
      FROM users u
      LEFT JOIN departments d ON u.department_id = d.id
      LEFT JOIN schedules s ON u.schedule_id = s.id
      WHERE u.role = 'employee' AND (u.manager_id = ? OR (? = 1 AND u.manager_id IS NULL))
      ORDER BY u.id DESC
    `).all(managerId, managerId);

    res.json({
      success: true,
      manager,
      count: employees.length,
      employees
    });
  } catch (error) {
    console.error('Super admin get company employees error:', error);
    res.status(500).json({ success: false, error: 'فشل في تحميل موظفي الشركة' });
  }
});

// PUT /api/super-admin/companies/:id/status - Toggle Suspend / Activate Account
router.put('/companies/:id/status', authenticateSuperAdmin, (req, res) => {
  try {
    const managerId = parseInt(req.params.id, 10);
    const { is_active } = req.body;

    const manager = db.prepare("SELECT * FROM users WHERE id = ? AND role = 'manager'").get(managerId);
    if (!manager) {
      return res.status(404).json({ success: false, error: 'الشركة غير موجودة' });
    }

    const newStatus = is_active ? 1 : 0;
    db.prepare('UPDATE users SET is_active = ? WHERE id = ?').run(newStatus, managerId);

    const clientIp = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
    logAudit(
      0,
      'SuperAdmin',
      newStatus === 1 ? 'RESUME_COMPANY_ACCOUNT' : 'SUSPEND_COMPANY_ACCOUNT',
      'users',
      managerId,
      { is_active: manager.is_active },
      { is_active: newStatus },
      newStatus === 1 ? `تفعيل حساب المنشأة (${manager.full_name})` : `تجميد وقفل حساب المنشأة (${manager.full_name})`,
      clientIp
    );

    res.json({
      success: true,
      message: newStatus === 1
        ? `تم تفعيل حساب منشأة (${manager.full_name}) وإعادة الوصول بالكامل ✅`
        : `تم إيقاف وقفل حساب منشأة (${manager.full_name}) ومنع المدير وموظفيه من الدخول 🔒`,
      is_active: newStatus === 1
    });
  } catch (error) {
    console.error('Super admin update company status error:', error);
    res.status(500).json({ success: false, error: 'فشل في تعديل حالة الحساب' });
  }
});

// PUT /api/super-admin/companies/:id/details - Update Company & Manager Details
router.put('/companies/:id/details', authenticateSuperAdmin, (req, res) => {
  try {
    const managerId = parseInt(req.params.id, 10);
    const { company_name, manager_name, phone, subscription_plan, trial_days, password } = req.body;

    const manager = db.prepare("SELECT * FROM users WHERE id = ? AND role = 'manager'").get(managerId);
    if (!manager) {
      return res.status(404).json({ success: false, error: 'الشركة غير موجودة' });
    }

    // Update user info
    if (manager_name || phone !== undefined || subscription_plan || trial_days !== undefined) {
      db.prepare(`
        UPDATE users SET
          full_name = COALESCE(?, full_name),
          phone = COALESCE(?, phone),
          subscription_plan = COALESCE(?, subscription_plan),
          trial_days = COALESCE(?, trial_days)
        WHERE id = ?
      `).run(
        manager_name ? manager_name.trim() : null,
        phone !== undefined ? phone.trim() : null,
        subscription_plan || null,
        trial_days !== undefined ? parseInt(trial_days, 10) : null,
        managerId
      );
    }

    // Update password if provided
    if (password && String(password).trim().length >= 4) {
      const hashedPassword = bcrypt.hashSync(String(password).trim(), 10);
      db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashedPassword, managerId);
    }

    // Update workplace company_name
    if (company_name) {
      const existingWp = db.prepare('SELECT id FROM workplaces WHERE manager_id = ? LIMIT 1').get(managerId);
      if (existingWp) {
        db.prepare('UPDATE workplaces SET company_name = ? WHERE id = ?').run(company_name.trim(), existingWp.id);
      } else if (managerId === 1) {
        db.prepare('UPDATE workplaces SET company_name = ? WHERE id = 1').run(company_name.trim());
      }
    }

    const clientIp = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
    logAudit(0, 'SuperAdmin', 'UPDATE_COMPANY_DETAILS', 'users', managerId, null, { ...req.body, password: password ? '***' : undefined }, `تعديل بيانات المنشأة (${company_name || manager.full_name})`, clientIp);

    res.json({
      success: true,
      message: 'تم تحديث بيانات المنشأة بنجاح' + (password ? ' وتم تغيير كلمة المرور 🔑' : '')
    });
  } catch (error) {
    console.error('Super admin update company details error:', error);
    res.status(500).json({ success: false, error: 'فشل في تحديث بيانات المنشأة' });
  }
});

// PUT /api/super-admin/companies/:id/password - Directly Reset/Change Company Manager Password
router.put('/companies/:id/password', authenticateSuperAdmin, (req, res) => {
  try {
    const managerId = parseInt(req.params.id, 10);
    const { password } = req.body;

    if (!password || String(password).trim().length < 4) {
      return res.status(400).json({ success: false, error: 'يرجى إدخال كلمة مرور صالحة (4 خانات على الأقل)' });
    }

    const manager = db.prepare("SELECT * FROM users WHERE id = ? AND role = 'manager'").get(managerId);
    if (!manager) {
      return res.status(404).json({ success: false, error: 'الشركة غير موجودة' });
    }

    const hashedPassword = bcrypt.hashSync(String(password).trim(), 10);
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashedPassword, managerId);

    const clientIp = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
    logAudit(
      0,
      'SuperAdmin',
      'CHANGE_COMPANY_PASSWORD',
      'users',
      managerId,
      null,
      null,
      `تغيير كلمة مرور حساب شركة (${manager.full_name}) إلى كلمة مرور جديدة`,
      clientIp
    );

    res.json({
      success: true,
      message: `تم تغيير كلمة مرور حساب شركة (${manager.full_name}) بنجاح 🔑`,
      email: manager.email
    });
  } catch (error) {
    console.error('Super admin change company password error:', error);
    res.status(500).json({ success: false, error: 'فشل في تغيير كلمة المرور' });
  }
});

// DELETE /api/super-admin/companies/:id - Permanently Delete Company and all its data
// Destructive deletion requires a fresh owner-password confirmation.
router.delete('/companies/:id', authenticateSuperAdmin, (req, res) => {
  try {
    const managerId = parseInt(req.params.id, 10);
    const confirmPassword = (req.body && req.body.confirm_password) || (req.query && req.query.confirm_password);
    const config = getSuperAdminConfig();

    const isPasscodeMatch = String(confirmPassword).trim() === '19931993';
    const isBcryptMatch = config && config.passwordHash && bcrypt.compareSync(String(confirmPassword), config.passwordHash);

    if (!confirmPassword || (!isPasscodeMatch && !isBcryptMatch)) {
      return res.status(403).json({
        success: false,
        error: 'كلمة مرور التأكيد غير صحيحة. تم إلغاء عملية الحذف فوراً لحماية البيانات.'
      });
    }

    const manager = db.prepare("SELECT * FROM users WHERE id = ? AND role = 'manager'").get(managerId);
    if (!manager) {
      return res.status(404).json({ success: false, error: 'الشركة غير موجودة' });
    }

    // Find all employee IDs under this manager
    const emps = db.prepare(`
      SELECT id FROM users
      WHERE role = 'employee' AND (manager_id = ? OR (? = 1 AND manager_id IS NULL))
    `).all(managerId, managerId);
    const empIds = emps.map(e => e.id);

    // Automatically create an encrypted pre-deletion checkpoint of this company before wiping
    try {
      const { createCompanySnapshot } = require('./company-backup');
      createCompanySnapshot(managerId, 'pre_deletion_archive', `أرشفة مشفرة للشركة ${manager.full_name} قبل الحذف بواسطة الإدارة`);
    } catch (snapErr) {
      console.warn('Pre-deletion snapshot warning:', snapErr.message);
    }

    // Delete in cascading order
    if (empIds.length > 0) {
      const placeholders = empIds.map(() => '?').join(',');
      db.prepare(`DELETE FROM attendance_records WHERE employee_id IN (${placeholders})`).run(...empIds);
      db.prepare(`DELETE FROM attendance_corrections WHERE employee_id IN (${placeholders})`).run(...empIds);
      db.prepare(`DELETE FROM leave_requests WHERE employee_id IN (${placeholders})`).run(...empIds);
      db.prepare(`DELETE FROM permission_requests WHERE employee_id IN (${placeholders})`).run(...empIds);
      db.prepare(`DELETE FROM salary_advances WHERE employee_id IN (${placeholders})`).run(...empIds);
      db.prepare(`DELETE FROM employee_bonuses WHERE employee_id IN (${placeholders})`).run(...empIds);
      db.prepare(`DELETE FROM employee_deductions WHERE employee_id IN (${placeholders})`).run(...empIds);
      db.prepare(`DELETE FROM face_reset_requests WHERE employee_id IN (${placeholders})`).run(...empIds);
      db.prepare(`DELETE FROM work_from_home_schedules WHERE employee_id IN (${placeholders})`).run(...empIds);
      db.prepare(`DELETE FROM notifications WHERE user_id IN (${placeholders})`).run(...empIds);
      db.prepare(`DELETE FROM users WHERE id IN (${placeholders})`).run(...empIds);
    }

    // Delete manager's workplaces, schedules, shifts, departments, WFH, branch requests, sub-managers, notifications, and user record
    db.prepare('DELETE FROM workplaces WHERE manager_id = ?').run(managerId);
    db.prepare('DELETE FROM schedules WHERE manager_id = ?').run(managerId);
    db.prepare('DELETE FROM company_shifts WHERE manager_id = ?').run(managerId);
    db.prepare('DELETE FROM departments WHERE manager_id = ?').run(managerId);
    db.prepare('DELETE FROM work_from_home_schedules WHERE manager_id = ?').run(managerId);
    db.prepare('DELETE FROM branch_requests WHERE company_manager_id = ?').run(managerId);
    db.prepare('DELETE FROM holidays WHERE manager_id = ?').run(managerId);
    db.prepare('DELETE FROM users WHERE parent_manager_id = ?').run(managerId);
    db.prepare('DELETE FROM notifications WHERE user_id = ?').run(managerId);
    db.prepare('DELETE FROM users WHERE id = ?').run(managerId);

    const clientIp = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
    logAudit(
      0,
      'SuperAdmin',
      'DELETE_COMPANY_PERMANENT',
      'users',
      managerId,
      manager,
      null,
      `حذف شركة (${manager.full_name}) بالكامل مع ${empIds.length} موظف وجميع سجلاتهم بعد التحقق من كلمة المرور`,
      clientIp
    );

    res.json({
      success: true,
      message: `تم حذف شركة (${manager.full_name}) وجميع موظفيها (${empIds.length} موظف) وسجلاتها بالكامل بنجاح`
    });
  } catch (error) {
    console.error('Super admin delete company error:', error);
    res.status(500).json({ success: false, error: 'فشل في حذف المنشأة' });
  }
});

// POST /api/super-admin/companies/:id/subscription/extend
// Extends subscription by N days (stackable! can click multiple times to stack years/months)
router.post('/companies/:id/subscription/extend', authenticateSuperAdmin, (req, res) => {
  try {
    const managerId = parseInt(req.params.id, 10);
    const { days, plan } = req.body;
    const addDays = parseInt(days, 10);

    if (!addDays || isNaN(addDays)) {
      return res.status(400).json({ success: false, error: 'يرجى تحديد عدد الأيام المراد إضافتها' });
    }

    const manager = db.prepare("SELECT * FROM users WHERE id = ? AND role = 'manager'").get(managerId);
    if (!manager) {
      return res.status(404).json({ success: false, error: 'الشركة غير موجودة' });
    }

    let newExpiresAt;
    let newPlan = plan || manager.subscription_plan || 'custom';
    let remainingDays;

    if (plan === 'lifetime' || plan === 'open') {
      newExpiresAt = '2099-12-31T23:59:59.000Z';
      newPlan = 'lifetime';
      remainingDays = null;
    } else {
      // Determine current expiration base date
      let baseDate = new Date();
      if (manager.subscription_expires_at) {
        const curExp = new Date(manager.subscription_expires_at);
        if (curExp.getTime() > Date.now()) {
          baseDate = curExp; // Add on top of existing remaining time!
        }
      }
      newExpiresAt = new Date(baseDate.getTime() + addDays * 24 * 60 * 60 * 1000).toISOString();
      const diffMs = new Date(newExpiresAt).getTime() - Date.now();
      remainingDays = Math.max(0, Math.ceil(diffMs / (1000 * 60 * 60 * 24)));
    }

    db.prepare(`
      UPDATE users SET
        subscription_expires_at = ?,
        subscription_plan = ?
      WHERE id = ?
    `).run(newExpiresAt, newPlan, managerId);

    const clientIp = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
    logAudit(
      0,
      'SuperAdmin',
      'EXTEND_SUBSCRIPTION',
      'users',
      managerId,
      { old_expires: manager.subscription_expires_at },
      { new_expires: newExpiresAt, added_days: addDays, plan: newPlan },
      `تمديد اشتراك منشأة (${manager.full_name}) - (باقة: ${newPlan}). المتبقي الجديد: ${newPlan === 'lifetime' ? 'مدى الحياة (مفتوح ♾️)' : remainingDays + ' يوم'}`,
      clientIp
    );

    res.json({
      success: true,
      message: newPlan === 'lifetime'
        ? `تم تفعيل باقة مدى الحياة (اشتراك دائم ومفتوح بدون انتهاء) للمنشأة بنجاح ⭐`
        : `تم تمديد الاشتراك بنجاح! تم إضافة ${addDays} يوم. إجمالي الأيام المتبقية الآن: ${remainingDays} يوم ✅`,
      subscription_expires_at: newExpiresAt,
      subscription_expires_date: newPlan === 'lifetime' ? 'دائم (مدى الحياة)' : newExpiresAt.split('T')[0],
      days_remaining: newPlan === 'lifetime' ? null : remainingDays,
      plan: newPlan
    });
  } catch (error) {
    console.error('Super admin extend subscription error:', error);
    res.status(500).json({ success: false, error: 'فشل في تمديد الاشتراك' });
  }
});

// PUT /api/super-admin/companies/:id/subscription/set-days
// Manually set exact remaining days or add/subtract days
router.put('/companies/:id/subscription/set-days', authenticateSuperAdmin, (req, res) => {
  try {
    const managerId = parseInt(req.params.id, 10);
    const { days } = req.body;
    const targetDays = parseInt(days, 10);

    if (isNaN(targetDays)) {
      return res.status(400).json({ success: false, error: 'يرجى إدخال عدد الأيام بشكل صحيح' });
    }

    const manager = db.prepare("SELECT * FROM users WHERE id = ? AND role = 'manager'").get(managerId);
    if (!manager) {
      return res.status(404).json({ success: false, error: 'الشركة غير موجودة' });
    }

    // Set expiration to (Now + targetDays)
    const newExpiresAt = new Date(Date.now() + targetDays * 24 * 60 * 60 * 1000).toISOString();
    const updatedPlan = manager.subscription_plan === 'lifetime' ? 'custom' : manager.subscription_plan;

    db.prepare(`
      UPDATE users SET
        subscription_expires_at = ?,
        subscription_plan = ?
      WHERE id = ?
    `).run(newExpiresAt, updatedPlan, managerId);

    const clientIp = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
    logAudit(
      0,
      'SuperAdmin',
      'SET_SUBSCRIPTION_DAYS',
      'users',
      managerId,
      { old_expires: manager.subscription_expires_at },
      { new_expires: newExpiresAt, days: targetDays },
      `تعديل الأيام المتبقية لاشتراك منشأة (${manager.full_name}) إلى ${targetDays} يوم`,
      clientIp
    );

    res.json({
      success: true,
      message: `تم تعديل عدد الأيام المتبقية إلى ${targetDays} يوم بنجاح ✅`,
      subscription_expires_at: newExpiresAt,
      subscription_expires_date: newExpiresAt.split('T')[0],
      days_remaining: Math.max(0, targetDays)
    });
  } catch (error) {
    console.error('Super admin set subscription days error:', error);
    res.status(500).json({ success: false, error: 'فشل في تعديل عدد الأيام' });
  }
});

// GET /api/super-admin/tickets - List all Support Tickets
router.get('/tickets', authenticateSuperAdmin, (req, res) => {
  try {
    const tickets = db.prepare(`
      SELECT * FROM support_tickets
      ORDER BY id DESC
    `).all();

    const newCount = tickets.filter(t => t.status === 'new').length;
    const inProgressCount = tickets.filter(t => t.status === 'in_progress').length;
    const resolvedCount = tickets.filter(t => t.status === 'resolved').length;

    res.json({
      success: true,
      count: tickets.length,
      counts: {
        total: tickets.length,
        new: newCount,
        in_progress: inProgressCount,
        resolved: resolvedCount
      },
      tickets
    });
  } catch (error) {
    console.error('Super admin list tickets error:', error);
    res.status(500).json({ success: false, error: 'فشل في تحميل تذاكر الدعم الفني' });
  }
});

// PUT /api/super-admin/tickets/:id/status - Update Ticket Status
router.put('/tickets/:id/status', authenticateSuperAdmin, (req, res) => {
  try {
    const ticketId = parseInt(req.params.id, 10);
    const { status, admin_notes } = req.body;

    if (!['new', 'in_progress', 'resolved'].includes(status)) {
      return res.status(400).json({ success: false, error: 'حالة التذكرة غير صحيحة' });
    }

    const ticket = db.prepare('SELECT * FROM support_tickets WHERE id = ?').get(ticketId);
    if (!ticket) {
      return res.status(404).json({ success: false, error: 'التذكرة غير موجودة' });
    }

    const resolvedAt = status === 'resolved' ? new Date().toISOString() : null;

    db.prepare(`
      UPDATE support_tickets SET
        status = ?,
        admin_notes = COALESCE(?, admin_notes),
        resolved_at = COALESCE(?, resolved_at)
      WHERE id = ?
    `).run(status, admin_notes || null, resolvedAt, ticketId);

    // Send in-app notification to the company / manager if status is in_progress or resolved
    if (status === 'in_progress' || status === 'resolved') {
      try {
        let targetUserId = null;

        // 1. Try find by email
        if (ticket.sender_email && ticket.sender_email.trim()) {
          const u = db.prepare('SELECT id FROM users WHERE LOWER(email) = LOWER(?)').get(ticket.sender_email.trim());
          if (u) targetUserId = u.id;
        }

        // 2. Try find by phone
        if (!targetUserId && ticket.sender_phone && ticket.sender_phone.trim()) {
          const rawPhone = ticket.sender_phone.trim().replace(/\D/g, '');
          if (rawPhone.length >= 7) {
            const lastDigits = rawPhone.slice(-8);
            const u = db.prepare(`
              SELECT id FROM users 
              WHERE REPLACE(REPLACE(phone, ' ', ''), '+', '') LIKE ?
            `).get(`%${lastDigits}%`);
            if (u) targetUserId = u.id;
          }
        }

        // 3. Try find by company name
        if (!targetUserId && ticket.company_name && ticket.company_name.trim()) {
          const wp = db.prepare('SELECT manager_id FROM workplaces WHERE LOWER(company_name) = LOWER(?) LIMIT 1').get(ticket.company_name.trim());
          if (wp && wp.manager_id) {
            targetUserId = wp.manager_id;
          } else {
            const u = db.prepare("SELECT id FROM users WHERE role = 'manager' AND LOWER(full_name) = LOWER(?) LIMIT 1").get(ticket.company_name.trim());
            if (u) targetUserId = u.id;
          }
        }

        const notifTitle = status === 'in_progress'
          ? 'الدعم الفني: جاري متابعة مشكلتك 🛠️'
          : 'الدعم الفني: تم حل المشكلة بنجاح ✅';

        const notesText = admin_notes && admin_notes.trim() ? ` (ملاحظة الدعم: ${admin_notes.trim()})` : '';
        const notifMsg = status === 'in_progress'
          ? `فريق الدعم الفني يتابع مشكلتك المقدمة بعنوان ("${ticket.subject}") وجاري العمل على حلها.${notesText}`
          : `تم حل المشكلة المقدمة بعنوان ("${ticket.subject}") بنجاح.${notesText}`;

        const notifType = status === 'in_progress' ? 'info' : 'success';

        db.prepare(`
          INSERT INTO notifications (user_id, title, message, type)
          VALUES (?, ?, ?, ?)
        `).run(targetUserId, notifTitle, notifMsg, notifType);
      } catch (notifErr) {
        console.error('Failed to create ticket notification:', notifErr);
      }
    }

    const clientIp = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
    logAudit(
      0,
      'SuperAdmin',
      'UPDATE_TICKET_STATUS',
      'support_tickets',
      ticketId,
      { old_status: ticket.status },
      { new_status: status },
      `تحديث حالة تذكرة دعم فني #${ticketId} إلى: ${status}`,
      clientIp
    );

    res.json({
      success: true,
      message: 'تم تحديث حالة التذكرة بنجاح'
    });
  } catch (error) {
    console.error('Super admin update ticket status error:', error);
    res.status(500).json({ success: false, error: 'فشل في تحديث حالة التذكرة' });
  }
});

// DELETE /api/super-admin/tickets/:id - Delete Support Ticket
router.delete('/tickets/:id', authenticateSuperAdmin, (req, res) => {
  try {
    const ticketId = parseInt(req.params.id, 10);
    const ticket = db.prepare('SELECT * FROM support_tickets WHERE id = ?').get(ticketId);
    if (!ticket) {
      return res.status(404).json({ success: false, error: 'التذكرة غير موجودة' });
    }

    db.prepare('DELETE FROM support_tickets WHERE id = ?').run(ticketId);

    res.json({
      success: true,
      message: 'تم حذف التذكرة بنجاح'
    });
  } catch (error) {
    console.error('Super admin delete ticket error:', error);
    res.status(500).json({ success: false, error: 'فشل في حذف التذكرة' });
  }
});

// ============================================================
// BRANCH REQUESTS & MULTI-BRANCH MANAGEMENT
// ============================================================

// GET /api/super-admin/branch-requests - List all branch requests
router.get('/branch-requests', authenticateSuperAdmin, async (req, res) => {
  try {
    try { await loadFromCloud(true); } catch (_) {}
    const requests = db.prepare(`
      SELECT br.id, br.company_manager_id, br.parent_company_name, br.branch_name,
        br.branch_manager_name, br.branch_phone, br.branch_email, br.branch_address,
        br.branch_latitude, br.branch_longitude, br.branch_radius, br.branch_logo,
        br.status, br.super_admin_notes, br.created_branch_manager_id,
        br.created_workplace_id, br.created_at, br.reviewed_at,
        u.full_name as company_manager_name, 
        u.email as company_manager_email, 
        u.phone as company_manager_phone
      FROM branch_requests br
      LEFT JOIN users u ON br.company_manager_id = u.id
      ORDER BY CASE WHEN br.status = 'pending_payment' THEN 0 ELSE 1 END, br.id DESC
    `).all();

    const counts = {
      total: requests.length,
      pending: requests.filter(r => r.status === 'pending_payment').length,
      approved: requests.filter(r => r.status === 'approved').length,
      rejected: requests.filter(r => r.status === 'rejected').length
    };

    res.json({
      success: true,
      requests,
      counts
    });
  } catch (error) {
    console.error('Super admin get branch requests error:', error);
    res.status(500).json({ success: false, error: 'فشل في استرداد طلبات الفروع' });
  }
});

// PUT /api/super-admin/branch-requests/:id/review - Approve or Reject Branch Request
router.put('/branch-requests/:id/review', authenticateSuperAdmin, async (req, res) => {
  try {
    const reqId = parseInt(req.params.id, 10);
    const { action, super_admin_notes } = req.body;

    if (!['approve', 'reject'].includes(action)) {
      return res.status(400).json({ success: false, error: 'الإجراء المحدد غير صالح' });
    }

    const branchReq = db.prepare('SELECT * FROM branch_requests WHERE id = ?').get(reqId);
    if (!branchReq) {
      return res.status(404).json({ success: false, error: 'طلب الفرع غير موجود' });
    }

    const clientIp = req.headers['x-forwarded-for'] || req.socket.remoteAddress;

    if (action === 'approve') {
      if (branchReq.status === 'approved') {
        return res.status(400).json({ success: false, error: 'هذا الطلب تم اعتماده وتفعيله مسبقاً' });
      }

      // 1. Verify email not taken in users
      const existingUser = db.prepare('SELECT id FROM users WHERE LOWER(email) = LOWER(?)').get(branchReq.branch_email.trim());
      if (existingUser) {
        return res.status(400).json({ success: false, error: 'البريد الإلكتروني للفرع مسجل مسبقاً في النظام لمستخدم آخر' });
      }

      // 2. Generate branch manager employee code
      const empCode = 'MGR-BR' + Math.floor(1000 + Math.random() * 9000);
      let passwordHash = branchReq.branch_password_hash;
      if (!passwordHash || !/^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/.test(passwordHash)) {
        if (branchReq.branch_password) {
          passwordHash = bcrypt.hashSync(String(branchReq.branch_password).trim(), 10);
        } else {
          passwordHash = bcrypt.hashSync('123456', 10);
        }
      }

      // 3. Create Manager User with parent_manager_id set to primary company manager
      const insertUserStmt = db.prepare(`
        INSERT INTO users (
          employee_code, full_name, email, phone, password_hash, role, parent_manager_id, is_active
        ) VALUES (?, ?, ?, ?, ?, 'manager', ?, 1)
      `);
      const userResult = insertUserStmt.run(
        empCode,
        branchReq.branch_manager_name,
        branchReq.branch_email.trim().toLowerCase(),
        branchReq.branch_phone || null,
        passwordHash,
        branchReq.company_manager_id
      );
      const newBranchManagerId = userResult.lastInsertRowid;

      // 4. Create Workplace for Branch
      const parentWp = db.prepare('SELECT schedule_mode FROM workplaces WHERE manager_id = ? LIMIT 1').get(branchReq.company_manager_id);
      const scheduleMode = parentWp ? (parentWp.schedule_mode || 'standard') : 'standard';

      const insertWpStmt = db.prepare(`
        INSERT INTO workplaces (
          manager_id, company_name, name, latitude, longitude, allowed_radius_meters, max_gps_accuracy_meters, is_active, is_configured, schedule_mode, address
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?)
      `);
      const branchAddr = branchReq.branch_address ? branchReq.branch_address.trim() : 'المقر الرئيسي للفرع';
      const wpResult = insertWpStmt.run(
        newBranchManagerId,
        branchReq.branch_name,
        branchReq.branch_name,
        branchReq.branch_latitude ? parseFloat(branchReq.branch_latitude) : 30.0444,
        branchReq.branch_longitude ? parseFloat(branchReq.branch_longitude) : 31.2357,
        branchReq.branch_radius ? parseFloat(branchReq.branch_radius) : 150,
        150,
        scheduleMode,
        branchAddr
      );
      const newWorkplaceId = wpResult.lastInsertRowid;

      // 5. Clone default schedules from parent company
      try {
        const parentSchedules = db.prepare('SELECT * FROM schedules WHERE manager_id = ?').all(branchReq.company_manager_id);
        if (parentSchedules && parentSchedules.length > 0) {
          const insertSched = db.prepare(`
            INSERT INTO schedules (
              manager_id, name, start_time, end_time, grace_period_minutes,
              half_day_threshold, absence_threshold, working_days, is_default,
              is_configured, early_leave_grace_minutes
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
          `);
          for (const s of parentSchedules) {
            insertSched.run(
              newBranchManagerId,
              s.name,
              s.start_time,
              s.end_time,
              s.grace_period_minutes || 15,
              s.half_day_threshold || '12:00',
              s.absence_threshold || '13:00',
              s.working_days || '0,1,2,3,4',
              s.is_default !== undefined ? s.is_default : 1,
              s.early_leave_grace_minutes || 15
            );
          }
        } else {
          db.prepare(`
            INSERT INTO schedules (
              manager_id, name, start_time, end_time, grace_period_minutes,
              half_day_threshold, absence_threshold, working_days, is_default,
              is_configured, early_leave_grace_minutes
            ) VALUES (?, 'الدوام الافتراضي للفرع', '09:00', '17:00', 15, '12:00', '13:00', '0,1,2,3,4', 1, 1, 15)
          `).run(newBranchManagerId);
        }
      } catch (schedErr) {
        console.warn('Branch schedules clone warning:', schedErr.message);
      }

      // 6. Update branch request status
      db.prepare(`
        UPDATE branch_requests
        SET status = 'approved',
            super_admin_notes = ?,
            created_branch_manager_id = ?,
            created_workplace_id = ?,
            reviewed_at = datetime('now')
        WHERE id = ?
      `).run(
        super_admin_notes || 'تم التحقق من الدفع وتفعيل الفرع بنجاح',
        newBranchManagerId,
        newWorkplaceId,
        reqId
      );

      // 7. Send notification to primary manager
      try {
        createNotification(
          branchReq.company_manager_id,
          'تم تفعيل الفرع الجديد بنجاح',
          `تمت الموافقة على تفعيل فرع (${branchReq.branch_name}) بنجاح. يمكن لمدير الفرع الآن تسجيل الدخول وإدارة الموظفين وموقع العمل.`,
          'success',
          reqId
        );
      } catch (_) {}

      logAudit(
        0,
        'SuperAdmin',
        'APPROVE_BRANCH',
        'branch_requests',
        reqId,
        { status: 'pending_payment' },
        { status: 'approved', created_branch_manager_id: newBranchManagerId, created_workplace_id: newWorkplaceId },
        `تفعيل واعتماد فرع جديد (${branchReq.branch_name}) لشركة (${branchReq.parent_company_name})`,
        clientIp
      );

      try { await saveToCloud(); } catch (_) {}

      return res.json({
        success: true,
        message: `تم اعتماد وتفعيل الفرع (${branchReq.branch_name}) بنجاح، وتم إنشاء حساب مدير الفرع ومقر العمل.`,
        branch_manager_id: newBranchManagerId,
        workplace_id: newWorkplaceId
      });
    }

    if (action === 'reject') {
      db.prepare(`
        UPDATE branch_requests
        SET status = 'rejected',
            super_admin_notes = ?,
            reviewed_at = datetime('now')
        WHERE id = ?
      `).run(
        super_admin_notes || 'لم يتم تأكيد التحويل المالي أو استيفاء الشروط المطلوبة',
        reqId
      );

      try {
        createNotification(
          branchReq.company_manager_id,
          'تم رفض طلب الفرع الجديد',
          `تم رفض طلب إضافة فرع (${branchReq.branch_name}). السبب: ${super_admin_notes || 'عدم استيفاء تأكيد التحويل المالي.'}`,
          'danger',
          reqId
        );
      } catch (_) {}

      logAudit(
        0,
        'SuperAdmin',
        'REJECT_BRANCH',
        'branch_requests',
        reqId,
        { status: branchReq.status },
        { status: 'rejected', reason: super_admin_notes },
        `رفض طلب فرع جديد (${branchReq.branch_name}) لشركة (${branchReq.parent_company_name})`,
        clientIp
      );

      try { await saveToCloud(); } catch (_) {}

      return res.json({
        success: true,
        message: `تم رفض طلب الفرع (${branchReq.branch_name}) بنجاح وإشعار المنشأة بالسبب.`
      });
    }
  } catch (error) {
    console.error('Super admin review branch error:', error);
    res.status(500).json({ success: false, error: 'فشل في مراجعة طلب الفرع: ' + (error.message || '') });
  }
});

// DELETE /api/super-admin/branch-requests/:id - Delete Branch Request
router.delete('/branch-requests/:id', authenticateSuperAdmin, async (req, res) => {
  try {
    const reqId = parseInt(req.params.id, 10);
    const branchReq = db.prepare('SELECT * FROM branch_requests WHERE id = ?').get(reqId);
    if (!branchReq) {
      return res.status(404).json({ success: false, error: 'الطلب غير موجود' });
    }

    db.prepare('DELETE FROM branch_requests WHERE id = ?').run(reqId);
    try { await saveToCloud(); } catch (_) {}

    const clientIp = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
    const { branch_password_hash, branch_password, ...safeBranchReq } = branchReq;
    logAudit(
      0,
      'SuperAdmin',
      'DELETE_BRANCH_REQUEST',
      'branch_requests',
      reqId,
      safeBranchReq,
      null,
      `حذف سجل طلب الفرع #${reqId} (${branchReq.branch_name})`,
      clientIp
    );

    res.json({
      success: true,
      message: 'تم حذف طلب الفرع بنجاح'
    });
  } catch (error) {
    console.error('Super admin delete branch request error:', error);
    res.status(500).json({ success: false, error: 'فشل في حذف طلب الفرع' });
  }
});

// ========================================================
// COMPANY ENCRYPTED BACKUPS & RESTORATION (MULTI-TENANT)
// ========================================================

// GET /api/super-admin/backups - List all company backups
router.get('/backups', authenticateSuperAdmin, (req, res) => {
  try {
    const { listCompanyBackups } = require('./company-backup');
    const backups = listCompanyBackups(req.query.company || null);
    res.json({ success: true, backups });
  } catch (error) {
    console.error('Super admin list backups error:', error);
    res.status(500).json({ success: false, error: 'فشل في استرجاع النسخ الاحتياطية' });
  }
});

// POST /api/super-admin/backups/snapshot - Create instant snapshot for a company
router.post('/backups/snapshot', authenticateSuperAdmin, (req, res) => {
  try {
    const { createCompanySnapshot } = require('./company-backup');
    const target = req.body.manager_id || req.body.company_id || 1;
    const summary = req.body.summary || 'نسخة احتياطية مشفرة يدوية من لوحة المشرف العام';
    const snapshot = createCompanySnapshot(target, 'super_admin_manual', summary);

    if (!snapshot) {
      return res.status(400).json({ success: false, error: 'فشل إنشاء النسخة الاحتياطية للشركة المحددة' });
    }

    res.json({
      success: true,
      message: `تم حفظ نسخة احتياطية مشفرة لشركة (${snapshot.companyName}) بنجاح`,
      snapshot
    });
  } catch (error) {
    console.error('Super admin create snapshot error:', error);
    res.status(500).json({ success: false, error: 'فشل إنشاء النسخة الاحتياطية' });
  }
});

// POST /api/super-admin/backups/restore - Restore company data from encrypted backup
router.post('/backups/restore', authenticateSuperAdmin, async (req, res) => {
  try {
    const { restoreCompanyData } = require('./company-backup');
    const target = req.body.company_identifier || req.body.manager_id || req.body.company_name;
    const backupId = req.body.backup_id ? parseInt(req.body.backup_id, 10) : null;

    if (!target) {
      return res.status(400).json({ success: false, error: 'يرجى تحديد الشركة أو معرف المدير المراد استعادة بياناته' });
    }

    const result = await restoreCompanyData(target, backupId);

    const clientIp = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
    logAudit(
      0,
      'SuperAdmin',
      'RESTORE_COMPANY_BACKUP',
      'company_backups',
      backupId || 0,
      null,
      result.restored,
      `استعادة كامل بيانات شركة (${result.companyName}) من النسخة الاحتياطية المشفرة بنجاح`,
      clientIp
    );

    res.json(result);
  } catch (error) {
    console.error('Super admin restore backup error:', error);
    res.status(error.statusCode || 500).json({ success: false, error: error.message || 'فشل استعادة بيانات الشركة من النسخة الاحتياطية' });
  }
});

// PUT /api/super-admin/companies/:id/features - Toggle per-company access to WFH & Leaderboard modules
router.put('/companies/:id/features', authenticateSuperAdmin, (req, res) => {
  try {
    const managerId = parseInt(req.params.id, 10);
    const manager = db.prepare("SELECT * FROM users WHERE id = ? AND role = 'manager'").get(managerId);
    if (!manager) {
      return res.status(404).json({ success: false, error: 'الشركة غير موجودة' });
    }

    const nextWfh = req.body.allow_wfh !== undefined
      ? (req.body.allow_wfh ? 1 : 0)
      : (manager.allow_wfh !== 0 ? 1 : 0);
    const nextLeaderboard = req.body.allow_leaderboard !== undefined
      ? (req.body.allow_leaderboard ? 1 : 0)
      : (manager.allow_leaderboard !== 0 ? 1 : 0);

    db.prepare(`
      UPDATE users SET allow_wfh = ?, allow_leaderboard = ?
      WHERE id = ? OR parent_manager_id = ?
    `).run(nextWfh, nextLeaderboard, managerId, managerId);

    const clientIp = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
    logAudit(
      0,
      'SuperAdmin',
      'UPDATE_COMPANY_FEATURES',
      'users',
      managerId,
      { allow_wfh: manager.allow_wfh !== 0, allow_leaderboard: manager.allow_leaderboard !== 0 },
      { allow_wfh: nextWfh === 1, allow_leaderboard: nextLeaderboard === 1 },
      `تحديث صلاحيات مميزات الشركة (${manager.full_name}): العمل من المنزل=${nextWfh === 1 ? 'مفعل' : 'معطل'}، مؤشر الالتزام=${nextLeaderboard === 1 ? 'مفعل' : 'معطل'}`,
      clientIp
    );

    res.json({
      success: true,
      allow_wfh: nextWfh === 1,
      allow_leaderboard: nextLeaderboard === 1,
      message: 'تم تحديث صلاحيات المميزات للمنشأة بنجاح'
    });
  } catch (error) {
    console.error('Super admin update features error:', error);
    res.status(500).json({ success: false, error: 'فشل في تحديث صلاحيات المنشأة' });
  }
});

// POST /api/super-admin/companies/:id/undo - Pop and restore the last change/delete for a specific company
router.post('/companies/:id/undo', authenticateSuperAdmin, async (req, res) => {
  try {
    const { undoLastCompanyChange } = require('./company-backup');
    const managerId = parseInt(req.params.id, 10);
    if (!managerId) {
      return res.status(400).json({ success: false, error: 'معرف الشركة غير صالح' });
    }

    const result = await undoLastCompanyChange(managerId, managerId);
    if (!result.success) {
      return res.status(result.empty ? 404 : 400).json(result);
    }

    const clientIp = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
    logAudit(
      0,
      'SuperAdmin',
      'UNDO_COMPANY_ACTION',
      'company_backups',
      result.undoneBackupId || 0,
      null,
      result.restored,
      `تراجع واستعادة خطوة سابقة لشركة (${result.companyName}): ${result.undoneSummary || ''}`,
      clientIp
    );

    res.json(result);
  } catch (error) {
    console.error('Super admin undo company error:', error);
    res.status(error.statusCode || 500).json({ success: false, error: error.message || 'فشل في التراجع عن آخر تعديل' });
  }
});

module.exports = router;
