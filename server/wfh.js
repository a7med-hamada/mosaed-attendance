const express = require('express');
const { db, logAudit, createNotification, getTodayString } = require('./database');
const { authenticateToken, requireManager, isManagedEmployee } = require('./auth');

const router = express.Router();

const ARABIC_WEEKDAYS = ['الأحد', 'الإثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];

/**
 * Format YYYY-MM-DD as "DD / MM / YYYY , اسم اليوم"
 */
function formatArabicWeekdayDate(dateStr) {
  if (!dateStr || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return dateStr || '';
  const [y, m, d] = dateStr.split('-');
  const dayIdx = new Date(`${dateStr}T12:00:00`).getDay();
  const weekday = ARABIC_WEEKDAYS[dayIdx] || '';
  return `${d} / ${m} / ${y} , ${weekday}`;
}

/**
 * Check whether the Work From Home feature is currently enabled in company_settings.
 */
function isWorkFromHomeEnabled() {
  try {
    const row = db.prepare(`SELECT value FROM company_settings WHERE key = 'work_from_home_enabled'`).get();
    return !!(row && row.value === '1');
  } catch {
    return false;
  }
}

/**
 * Return the WFH schedule row if WFH is enabled and the employee is scheduled for dateStr.
 */
function getEmployeeWorkFromHomeEntry(employeeId, dateStr = getTodayString()) {
  if (!isWorkFromHomeEnabled()) return null;
  try {
    return db.prepare(`
      SELECT * FROM work_from_home_schedules
      WHERE employee_id = ? AND work_date = ?
      LIMIT 1
    `).get(employeeId, dateStr) || null;
  } catch {
    return null;
  }
}

/**
 * Return all upcoming (from `fromDate` onwards) WFH schedules for an employee, ordered ascending.
 */
function getEmployeeUpcomingWfhSchedules(employeeId, fromDate = getTodayString()) {
  if (!isWorkFromHomeEnabled()) return [];
  try {
    const rows = db.prepare(`
      SELECT id, work_date, notes, created_at
      FROM work_from_home_schedules
      WHERE employee_id = ? AND work_date >= ?
      ORDER BY work_date ASC
    `).all(employeeId, fromDate);
    return rows.map(r => ({
      ...r,
      formatted_date: formatArabicWeekdayDate(r.work_date)
    }));
  } catch {
    return [];
  }
}

/**
 * Get Work From Home deduction policy (disabled by default: 0 deduction).
 */
function getWfhDeductionSettings() {
  try {
    const rows = db.prepare(`
      SELECT key, value FROM company_settings
      WHERE key IN ('wfh_deduction_enabled', 'wfh_deduction_amount')
    `).all();
    const map = {};
    rows.forEach(r => { map[r.key] = r.value; });
    const enabled = map['wfh_deduction_enabled'] === '1';
    const rawAmount = Math.max(0, parseFloat(map['wfh_deduction_amount'] || '0') || 0);
    return { enabled, amount: enabled ? rawAmount : 0, rawAmount };
  } catch {
    return { enabled: false, amount: 0, rawAmount: 0 };
  }
}

// GET /api/wfh - Manager gets WFH toggle status & all scheduled WFH days
router.get('/', authenticateToken, requireManager, (req, res) => {
  try {
    const managerId = req.user.manager_id || req.user.id;
    const enabled = isWorkFromHomeEnabled();
    const dedSettings = getWfhDeductionSettings();

    const schedules = db.prepare(`
      SELECT
        w.id, w.manager_id, w.employee_id, w.work_date, w.notes, w.created_at,
        u.full_name, u.employee_code, u.job_title, u.profile_photo,
        d.name as department_name
      FROM work_from_home_schedules w
      JOIN users u ON w.employee_id = u.id
      LEFT JOIN departments d ON u.department_id = d.id
      WHERE (w.manager_id = ? OR u.manager_id = ? OR (u.manager_id IS NULL AND ? = 1))
      ORDER BY w.work_date DESC, u.full_name ASC
    `).all(managerId, managerId, managerId);

    res.json({
      success: true,
      enabled,
      deduction_enabled: dedSettings.enabled,
      deduction_amount: dedSettings.rawAmount,
      today: getTodayString(),
      schedules
    });
  } catch (error) {
    console.error('Get WFH schedules error:', error);
    res.status(500).json({ success: false, error: 'فشل في تحميل جدول العمل من المنزل' });
  }
});

// PUT /api/wfh/toggle - Manager enables/disables WFH feature
router.put('/toggle', authenticateToken, requireManager, (req, res) => {
  try {
    const enabled = req.body && (req.body.enabled === true || req.body.enabled === 1 || req.body.enabled === '1' || req.body.enabled === 'true');
    const val = enabled ? '1' : '0';

    db.prepare(`
      INSERT INTO company_settings (key, value, category, description)
      VALUES ('work_from_home_enabled', ?, 'wfh', 'تفعيل نظام العمل من المنزل (شغل من البيت)')
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(val);

    const clientIp = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
    logAudit(
      req.user.id,
      req.user.full_name,
      'TOGGLE_WORK_FROM_HOME',
      'company_settings',
      'work_from_home_enabled',
      null,
      { enabled },
      enabled ? 'تفعيل نظام العمل من المنزل' : 'إيقاف نظام العمل من المنزل',
      clientIp
    );

    res.json({
      success: true,
      enabled,
      message: enabled
        ? 'تم تفعيل نظام العمل من المنزل بنجاح 🏠'
        : 'تم إيقاف نظام العمل من المنزل'
    });
  } catch (error) {
    console.error('Toggle WFH error:', error);
    res.status(500).json({ success: false, error: 'فشل في تحديث حالة العمل من المنزل' });
  }
});

// PUT /api/wfh/deduction-settings - Manager sets optional daily deduction for WFH days
router.put('/deduction-settings', authenticateToken, requireManager, (req, res) => {
  try {
    const enabled = req.body && (req.body.enabled === true || req.body.enabled === 1 || req.body.enabled === '1' || req.body.enabled === 'true');
    const amount = Math.max(0, parseFloat((req.body && req.body.amount) || '0') || 0);

    const upsert = db.prepare(`
      INSERT INTO company_settings (key, value, category, description)
      VALUES (?, ?, 'wfh', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `);
    upsert.run('wfh_deduction_enabled', enabled ? '1' : '0', 'تفعيل خصم مالي على أيام العمل من المنزل');
    upsert.run('wfh_deduction_amount', String(amount), 'قيمة الخصم اليومي عند العمل من المنزل');

    const clientIp = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
    logAudit(
      req.user.id,
      req.user.full_name,
      'UPDATE_WFH_DEDUCTION_SETTINGS',
      'company_settings',
      'wfh_deduction',
      null,
      { enabled, amount },
      enabled ? `تفعيل خصم العمل من المنزل (${amount} ج.م/يوم)` : 'إيقاف خصم العمل من المنزل (0 خصم)',
      clientIp
    );

    res.json({
      success: true,
      deduction_enabled: enabled,
      deduction_amount: amount,
      message: enabled
        ? `تم تفعيل خصم العمل من المنزل بمقدار ${amount} ج.م لليوم بنجاح`
        : 'تم إيقاف خصم العمل من المنزل (بدون أي خصم) بنجاح'
    });
  } catch (error) {
    console.error('Update WFH deduction settings error:', error);
    res.status(500).json({ success: false, error: 'فشل في حفظ إعدادات خصم العمل من المنزل' });
  }
});

// POST /api/wfh - Manager schedules one or more WFH days
router.post('/', authenticateToken, requireManager, (req, res) => {
  try {
    const managerId = req.user.manager_id || req.user.id;
    const entries = Array.isArray(req.body && req.body.entries) ? req.body.entries : [];

    if (entries.length === 0) {
      return res.status(400).json({ success: false, error: 'يرجى إضافة يوم واحد على الأقل مع اختيار الموظف والتاريخ' });
    }

    const validated = [];
    for (let i = 0; i < entries.length; i++) {
      const item = entries[i] || {};
      const employeeId = parseInt(item.employee_id, 10);
      const workDate = String(item.work_date || '').trim();
      const notes = item.notes ? String(item.notes).trim() : null;

      if (!employeeId || !/^\d{4}-\d{2}-\d{2}$/.test(workDate)) {
        return res.status(400).json({
          success: false,
          error: `يرجى اختيار الموظف وتاريخ صحيح في السطر رقم (${i + 1})`
        });
      }

      if (!isManagedEmployee(managerId, employeeId)) {
        return res.status(403).json({
          success: false,
          error: 'غير مصرح بتعيين أيام عمل من المنزل لموظف لا يتبع منشأتك'
        });
      }

      validated.push({ employeeId, workDate, notes });
    }

    const upsertStmt = db.prepare(`
      INSERT INTO work_from_home_schedules (manager_id, employee_id, work_date, notes, created_by)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(employee_id, work_date) DO UPDATE SET
        manager_id = excluded.manager_id,
        notes = excluded.notes,
        created_by = excluded.created_by
    `);

    const saved = [];
    db.exec('BEGIN IMMEDIATE;');
    try {
      for (const row of validated) {
        upsertStmt.run(managerId, row.employeeId, row.workDate, row.notes, req.user.id);
        saved.push(row);
      }
      db.exec('COMMIT;');
    } catch (txErr) {
      try { db.exec('ROLLBACK;'); } catch (_) {}
      throw txErr;
    }

    // Notify affected employees
    const notifiedKeys = new Set();
    for (const row of saved) {
      const k = `${row.employeeId}:${row.workDate}`;
      if (notifiedKeys.has(k)) continue;
      notifiedKeys.add(k);
      const formattedDate = formatArabicWeekdayDate(row.workDate);
      createNotification(
        row.employeeId,
        'تكليف بالعمل من المنزل 🏠',
        `تمت الموافقة لك على العمل من المنزل يوم ${formattedDate}.${row.notes ? ` (${row.notes})` : ''}`,
        'info'
      );
    }

    const clientIp = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
    logAudit(
      req.user.id,
      req.user.full_name,
      'SCHEDULE_WORK_FROM_HOME',
      'work_from_home_schedules',
      null,
      null,
      saved,
      `جدولة ${saved.length} يوم للعمل من المنزل`,
      clientIp
    );

    res.json({
      success: true,
      count: saved.length,
      message: `تم حفظ ${saved.length} ${saved.length === 1 ? 'يوم' : 'أيام'} عمل من المنزل بنجاح 🏠`
    });
  } catch (error) {
    console.error('Save WFH schedules error:', error);
    res.status(500).json({ success: false, error: 'فشل في حفظ جدول العمل من المنزل' });
  }
});

// DELETE /api/wfh/:id - Manager removes a scheduled WFH day
router.delete('/:id', authenticateToken, requireManager, (req, res) => {
  try {
    const managerId = req.user.manager_id || req.user.id;
    const id = parseInt(req.params.id, 10);

    const existing = db.prepare(`
      SELECT w.*, u.manager_id as emp_manager_id
      FROM work_from_home_schedules w
      JOIN users u ON w.employee_id = u.id
      WHERE w.id = ?
    `).get(id);

    if (!existing) {
      return res.status(404).json({ success: false, error: 'السجل غير موجود' });
    }

    const ownsEntry = existing.manager_id === managerId || existing.emp_manager_id === managerId || (managerId === 1 && !existing.emp_manager_id);
    if (!ownsEntry) {
      return res.status(403).json({ success: false, error: 'غير مصرح بحذف هذا السجل' });
    }

    db.prepare('DELETE FROM work_from_home_schedules WHERE id = ?').run(id);

    const clientIp = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
    logAudit(
      req.user.id,
      req.user.full_name,
      'DELETE_WORK_FROM_HOME',
      'work_from_home_schedules',
      id,
      existing,
      null,
      `إلغاء يوم عمل من المنزل (${existing.work_date})`,
      clientIp
    );

    res.json({ success: true, message: 'تم حذف يوم العمل من المنزل بنجاح' });
  } catch (error) {
    console.error('Delete WFH schedule error:', error);
    res.status(500).json({ success: false, error: 'فشل في حذف السجل' });
  }
});

// GET /api/wfh/my-schedule - Authenticated employee gets their upcoming WFH days
router.get('/my-schedule', authenticateToken, (req, res) => {
  try {
    const today = getTodayString();
    const enabled = isWorkFromHomeEnabled();
    const schedules = getEmployeeUpcomingWfhSchedules(req.user.id, today);
    res.json({
      success: true,
      enabled,
      today,
      schedules
    });
  } catch (error) {
    console.error('Get employee WFH schedule error:', error);
    res.status(500).json({ success: false, error: 'فشل في تحميل جدول العمل من المنزل' });
  }
});

module.exports = {
  router,
  isWorkFromHomeEnabled,
  getEmployeeWorkFromHomeEntry,
  getEmployeeUpcomingWfhSchedules,
  getWfhDeductionSettings,
  formatArabicWeekdayDate
};
