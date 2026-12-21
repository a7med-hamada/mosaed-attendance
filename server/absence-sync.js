const { db, getCurrentMonthString, getTodayString } = require('./database');
const { getEmployeeWorkFromHomeEntry, getWfhDeductionSettings } = require('./wfh');

function getLeaveLabel(leave, absencePerm) {
  if (absencePerm) return 'إذن غياب معتمد';
  if (!leave) return 'إجازة رسمية معتمدة';
  switch (leave.leave_type) {
    case 'sick': return 'إجازة مرضية معتمدة';
    case 'annual': return 'إجازة سنوية معتمدة';
    case 'casual': return 'إجازة عارضة معتمدة';
    case 'mission':
    case 'business_mission': return 'مأمورية عمل خارجية معتمدة';
    default: return 'إجازة رسمية معتمدة';
  }
}

function resolveEmployeeShiftTimes(emp, scheduleMode, activeShifts) {
  if (scheduleMode !== 'shifts' || !activeShifts || activeShifts.length === 0) {
    return { start: emp.start_time, end: emp.end_time, shiftId: null, shiftName: null };
  }
  let matched = null;
  if (emp.shift_id) {
    matched = activeShifts.find(s => s.id === emp.shift_id);
  }
  if (!matched) {
    matched = activeShifts.find(s => {
      if (!s.assigned_employee_ids) return false;
      try {
        const ids = typeof s.assigned_employee_ids === 'string'
          ? (s.assigned_employee_ids.startsWith('[') ? JSON.parse(s.assigned_employee_ids) : s.assigned_employee_ids.split(',').map(Number))
          : s.assigned_employee_ids;
        return Array.isArray(ids) && ids.includes(emp.id);
      } catch {
        return false;
      }
    });
  }
  if (!matched) {
    matched = activeShifts[0];
  }
  return {
    start: matched.start_time || emp.start_time,
    end: matched.end_time || emp.end_time,
    shiftId: matched.id,
    shiftName: matched.name
  };
}

/**
 * Sync missing absences for a given month (YYYY-MM).
 * Automatically marks past working days where an employee did not attend as 'Absent'
 * (across both single-shift and multi-shift modes) unless an approved leave or
 * full-day absence permission exists.
 */
function syncMissingAbsencesForMonth(month, managerId = null) {
  try {
    if (!month || month.length < 7) {
      month = getCurrentMonthString();
    }

    const today = getTodayString();
    const [yearStr, monthStr] = month.split('-');
    const year = parseInt(yearStr, 10);
    const mNum = parseInt(monthStr, 10);
    if (isNaN(year) || isNaN(mNum)) return;

    const daysInMonth = new Date(year, mNum, 0).getDate();

    // Get company settings
    const settingsRows = db.prepare(`SELECT key, value FROM company_settings`).all();
    const settings = {};
    settingsRows.forEach(r => settings[r.key] = r.value);

    // Enabled by default unless explicitly turned off ('0')
    if (settings['auto_mark_absences'] === '0') {
      return;
    }

    // Do not retroactively modify old reports before the configured start date
    const autoAbsenceStartDate = settings['auto_absence_start_date'] || '2026-12-15';
    if (today <= autoAbsenceStartDate) {
      return;
    }

    const weekendDaysStr = settings['weekend_days'] || '5';
    const weekendDays = (weekendDaysStr === 'none' || !weekendDaysStr) ? [] : weekendDaysStr.split(',').map(s => s.trim());
    const absenceRate = parseFloat(settings['deduction_absence_rate'] || '100');

    const isMgrTracked = settings['manager_track_attendance'] === '1';
    const mgrStartDate = settings['manager_attendance_start_date'] || today;

    const targetMgrId = managerId || 1;
    let wp = db.prepare(`SELECT schedule_mode FROM workplaces WHERE manager_id = ? LIMIT 1`).get(targetMgrId);
    if (!wp && targetMgrId === 1) {
      wp = db.prepare(`SELECT schedule_mode FROM workplaces WHERE id = 1 LIMIT 1`).get();
    }
    const scheduleMode = (wp && wp.schedule_mode) || 'normal';
    const activeShifts = scheduleMode === 'shifts'
      ? db.prepare(`SELECT * FROM company_shifts WHERE manager_id = ? AND is_active = 1 ORDER BY start_time ASC`).all(targetMgrId)
      : [];

    const holidayRows = db.prepare(`SELECT date, is_recurring FROM holidays`).all();
    const isHolidayDate = (dStr) => {
      const mmdd = dStr.slice(5);
      return holidayRows.some(h => h.date === dStr || (h.is_recurring === 1 && h.date && h.date.slice(5) === mmdd));
    };

    // Get active employees with schedule info (and manager if manager attendance is enabled)
    let empQuery = `
      SELECT u.id, u.full_name, u.hire_date, u.manager_id, u.role, u.base_salary, u.shift_id,
             COALESCE(s.start_time, '09:00') as start_time,
             COALESCE(s.end_time, '17:00') as end_time,
             COALESCE(s.absence_threshold, '13:00') as absence_threshold,
             COALESCE(s.working_days, '0,1,2,3,4,5,6') as working_days
      FROM users u
      LEFT JOIN schedules s ON u.schedule_id = s.id
      WHERE u.is_active = 1
        AND (
          (u.role = 'employee' AND (u.manager_id = ? OR (u.manager_id IS NULL AND ? = 1)))
          ${isMgrTracked ? "OR (u.role = 'manager' AND u.id = ?)" : ''}
        )
        AND u.full_name NOT LIKE '%طارق النجار%'
    `;
    const empParams = [targetMgrId, targetMgrId];
    if (isMgrTracked) empParams.push(targetMgrId);
    const employees = db.prepare(empQuery).all(...empParams);

    let hasChanges = false;

    for (let day = 1; day <= daysInMonth; day++) {
      const dateStr = `${yearStr}-${monthStr}-${String(day).padStart(2, '0')}`;
      if (dateStr >= today) break; // Today is handled dynamically by checkAndMarkAutoAbsences
      if (dateStr < autoAbsenceStartDate) continue; // Preserve historical reports prior to start date

      const dayOfWeek = String(new Date(dateStr + 'T12:00:00').getDay());
      if (weekendDays.includes(dayOfWeek)) {
        continue; // Official weekend day is exempt
      }
      if (isHolidayDate(dateStr)) {
        continue; // Official holiday is exempt
      }

      for (const emp of employees) {
        if (emp.role === 'manager' && dateStr < mgrStartDate) continue;
        if (emp.hire_date && emp.hire_date > dateStr) continue;

        // Respect employee's configured working days in both normal and shifts modes
        const empWorkingDays = (emp.working_days || '0,1,2,3,4,5,6').split(',').map(s => s.trim());
        if (!empWorkingDays.includes(dayOfWeek)) continue;

        const currentEmpAbsenceRate = (emp.role === 'manager' && emp.base_salary > 0)
          ? Math.round(emp.base_salary / 30)
          : absenceRate;

        const schedTimes = resolveEmployeeShiftTimes(emp, scheduleMode, activeShifts);

        const leave = db.prepare(`
          SELECT id, leave_type FROM leave_requests
          WHERE employee_id = ? AND status = 'approved' AND ? BETWEEN start_date AND end_date
        `).get(emp.id, dateStr);

        const absencePerm = !leave ? db.prepare(`
          SELECT id FROM permission_requests
          WHERE employee_id = ? AND date = ? AND status = 'approved' AND permission_type IN ('absence', 'full_day')
        `).get(emp.id, dateStr) : null;

        const wfhEntry = (!leave && !absencePerm) ? getEmployeeWorkFromHomeEntry(emp.id, dateStr) : null;
        const wfhDed = wfhEntry ? getWfhDeductionSettings(targetMgrId) : { enabled: false, amount: 0 };
        const wfhDedAmt = (wfhDed.enabled && wfhDed.amount > 0) ? wfhDed.amount : 0;
        const wfhNotes = wfhEntry
          ? (wfhEntry.notes ? `عمل من المنزل - ${wfhEntry.notes}` : 'عمل من المنزل')
          : 'عمل من المنزل';

        const existing = db.prepare(`
          SELECT id, status, estimated_deduction, check_in_time
          FROM attendance_records
          WHERE employee_id = ? AND date = ?
        `).get(emp.id, dateStr);

        if (!existing) {
          if (leave || absencePerm) {
            const leaveLabel = getLeaveLabel(leave, absencePerm);
            db.prepare(`
              INSERT INTO attendance_records (
                employee_id, date, status, scheduled_start, scheduled_end,
                shift_id, shift_name, worked_hours, estimated_deduction, verification_status, notes
              ) VALUES (?, ?, 'On Leave', ?, ?, ?, ?, 0, 0, 'approved_leave', ?)
            `).run(emp.id, dateStr, schedTimes.start, schedTimes.end, schedTimes.shiftId, schedTimes.shiftName, leaveLabel);
            hasChanges = true;
          } else if (wfhEntry) {
            db.prepare(`
              INSERT INTO attendance_records (
                employee_id, date, status, scheduled_start, scheduled_end,
                shift_id, shift_name, worked_hours, estimated_deduction, verification_status, notes
              ) VALUES (?, ?, 'Work From Home', ?, ?, ?, ?, 0, ?, 'work_from_home', ?)
            `).run(emp.id, dateStr, schedTimes.start, schedTimes.end, schedTimes.shiftId, schedTimes.shiftName, wfhDedAmt, wfhNotes);
            hasChanges = true;
          } else {
            db.prepare(`
              INSERT INTO attendance_records (
                employee_id, date, status, scheduled_start, scheduled_end,
                shift_id, shift_name, worked_hours, estimated_deduction, verification_status, notes
              ) VALUES (?, ?, 'Absent', ?, ?, ?, ?, 0, ?, 'system_auto', 'تسجيل غياب آلي - تخلف عن تسجيل الحضور')
            `).run(emp.id, dateStr, schedTimes.start, schedTimes.end, schedTimes.shiftId, schedTimes.shiftName, currentEmpAbsenceRate);
            hasChanges = true;
          }
        } else if ((leave || absencePerm) && existing.status === 'Absent' && !existing.check_in_time) {
          // Retroactively excuse an auto-absent record if leave/absence permission was approved
          const leaveLabel = getLeaveLabel(leave, absencePerm);
          db.prepare(`
            UPDATE attendance_records
            SET status = 'On Leave', estimated_deduction = 0, verification_status = 'approved_leave', notes = ?, updated_at = CURRENT_TIMESTAMP
            WHERE id = ?
          `).run(leaveLabel, existing.id);
          hasChanges = true;
        } else if (wfhEntry && existing.status === 'Absent' && !existing.check_in_time) {
          // Convert mistakenly marked auto-absent WFH day to Work From Home with configured WFH deduction (0 by default)
          db.prepare(`
            UPDATE attendance_records
            SET status = 'Work From Home', estimated_deduction = ?, verification_status = 'work_from_home', notes = ?, updated_at = CURRENT_TIMESTAMP
            WHERE id = ?
          `).run(wfhDedAmt, wfhNotes, existing.id);
          hasChanges = true;
        } else if (!leave && !absencePerm && !wfhEntry && existing.status === 'Absent' && (!existing.estimated_deduction || existing.estimated_deduction === 0)) {
          db.prepare(`UPDATE attendance_records SET estimated_deduction = ? WHERE id = ?`).run(currentEmpAbsenceRate, existing.id);
          hasChanges = true;
        }
      }
    }

    if (hasChanges) {
      try {
        const { saveToCloud } = require('./cloud-sync');
        saveToCloud().catch(() => {});
      } catch (_) {}
    }
  } catch (err) {
    console.error('Error syncing missing absences:', err);
  }
}

/**
 * Sync absences across a date range (e.g. from history filter date_from/date_to)
 */
function syncAbsencesForDateRange(dateFrom, dateTo, managerId = null) {
  try {
    const months = new Set();
    const currentMonth = getCurrentMonthString();
    months.add(currentMonth);

    if (dateFrom && dateFrom.length >= 7) {
      months.add(dateFrom.substring(0, 7));
    }
    if (dateTo && dateTo.length >= 7) {
      months.add(dateTo.substring(0, 7));
    }

    for (const m of months) {
      syncMissingAbsencesForMonth(m, managerId);
    }
  } catch (err) {
    console.error('Error syncing absences for date range:', err);
  }
}

module.exports = {
  syncMissingAbsencesForMonth,
  syncAbsencesForDateRange
};
