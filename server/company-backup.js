const { db } = require('./database');
const crypto = require('node:crypto');
const zlib = require('node:zlib');

function getMasterEncryptionKey() {
  if (process.env.CLOUD_SYNC_ENCRYPTION_KEY) {
    const raw = Buffer.from(process.env.CLOUD_SYNC_ENCRYPTION_KEY, 'base64');
    if (raw.length === 32) return raw;
  }
  return crypto.createHash('sha256')
    .update('mosaed_cloud_sync_master_encryption_secure_key_2026_salt_98412')
    .digest();
}

function encryptPayload(data) {
  const key = getMasterEncryptionKey();
  const iv = crypto.randomBytes(12);
  const compressed = zlib.gzipSync(Buffer.from(JSON.stringify(data), 'utf8'));
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([
    cipher.update(compressed),
    cipher.final()
  ]);
  return JSON.stringify({
    version: 2,
    algorithm: 'aes-256-gcm',
    encoding: 'gzip',
    iv: iv.toString('base64'),
    authTag: cipher.getAuthTag().toString('base64'),
    ciphertext: ciphertext.toString('base64')
  });
}

function decryptPayload(envelopeStr) {
  if (!envelopeStr) return null;
  let parsed;
  try {
    parsed = typeof envelopeStr === 'string' ? JSON.parse(envelopeStr) : envelopeStr;
  } catch (e) {
    return null;
  }

  if (parsed && parsed.version === 2 && parsed.algorithm === 'aes-256-gcm') {
    const key = getMasterEncryptionKey();
    const decipher = crypto.createDecipheriv(
      'aes-256-gcm',
      key,
      Buffer.from(parsed.iv, 'base64')
    );
    decipher.setAuthTag(Buffer.from(parsed.authTag, 'base64'));
    const decryptedBuf = Buffer.concat([
      decipher.update(Buffer.from(parsed.ciphertext, 'base64')),
      decipher.final()
    ]);
    const plaintext = parsed.encoding === 'gzip'
      ? zlib.gunzipSync(decryptedBuf).toString('utf8')
      : decryptedBuf.toString('utf8');
    return JSON.parse(plaintext);
  }

  // Plain JSON fallback
  return parsed;
}

/**
 * Strip heavy base64 check-in/out selfie images from attendance rows inside snapshots
 * while keeping all attendance timestamps, deductions, statuses, notes, and user biometric descriptors.
 */
function stripAttendancePhotos(records) {
  if (!Array.isArray(records)) return [];
  return records.map(({ check_in_photo, check_out_photo, ...rest }) => rest);
}

function resolveManagerId(identifier, { allowNullFallback = false } = {}) {
  if (identifier === null || identifier === undefined || identifier === '') {
    return allowNullFallback ? 1 : null;
  }
  const str = String(identifier).trim();
  if (/^\d+$/.test(str)) {
    const num = parseInt(str, 10);
    if (num > 0) {
      const u = db.prepare('SELECT id, role, manager_id, parent_manager_id FROM users WHERE id = ?').get(num);
      if (u) {
        if (u.role === 'manager') return u.parent_manager_id || u.id;
        return u.manager_id || 1;
      }
    }
    return null;
  }

  // Try matching by exact email
  const byEmail = db.prepare('SELECT id, role, manager_id, parent_manager_id FROM users WHERE email IS NOT NULL AND LOWER(email) = LOWER(?)').get(str);
  if (byEmail) {
    if (byEmail.role === 'manager') return byEmail.parent_manager_id || byEmail.id;
    return byEmail.manager_id || 1;
  }

  // Try matching by phone
  const { getPhoneVariants } = require('./security-config');
  const phoneVars = getPhoneVariants(str);
  if (phoneVars.size > 0) {
    const phoneRows = db.prepare("SELECT id, role, manager_id, parent_manager_id, phone FROM users WHERE phone IS NOT NULL AND TRIM(phone) != ''").all();
    for (const r of phoneRows) {
      const rVars = getPhoneVariants(r.phone);
      for (const v of phoneVars) {
        if (rVars.has(v)) {
          if (r.role === 'manager') return r.parent_manager_id || r.id;
          return r.manager_id || 1;
        }
      }
    }
  }

  // Try matching by workplace company name
  const byWp = db.prepare('SELECT manager_id FROM workplaces WHERE company_name LIKE ? LIMIT 1').get(`%${str}%`);
  if (byWp && byWp.manager_id) return byWp.manager_id;

  // Try matching by company_backups
  const byBackup = db.prepare('SELECT manager_id FROM company_backups WHERE company_name LIKE ? ORDER BY id DESC LIMIT 1').get(`%${str}%`);
  if (byBackup && byBackup.manager_id) return byBackup.manager_id;

  return allowNullFallback ? 1 : null;
}

function getLiveCompanyUserIds(managerId) {
  const rows = db.prepare(`
    SELECT id FROM users
    WHERE id = ?
       OR manager_id = ?
       OR parent_manager_id = ?
       OR (? = 1 AND role = 'employee' AND manager_id IS NULL)
  `).all(managerId, managerId, managerId, managerId);
  return rows.map(r => r.id);
}

/**
 * Capture and encrypt complete company snapshot
 */
function createCompanySnapshot(targetManagerId, triggerAction = 'auto_snapshot', customSummary = null) {
  try {
    const managerId = resolveManagerId(targetManagerId, { allowNullFallback: false });
    if (!managerId) {
      console.warn(`[CompanyBackup] Invalid manager identifier: ${targetManagerId}`);
      return null;
    }
    const manager = db.prepare("SELECT * FROM users WHERE id = ? AND role = 'manager'").get(managerId);

    if (!manager) {
      console.warn(`[CompanyBackup] No manager found for ID ${managerId}`);
      return null;
    }

    // Determine company name
    let companyName = 'المنشأة';
    const wp = db.prepare('SELECT company_name FROM workplaces WHERE manager_id = ? OR (id = 1 AND ? = 1) LIMIT 1').get(manager.id, manager.id);
    if (wp && wp.company_name) {
      companyName = wp.company_name;
    } else if (manager.full_name) {
      companyName = manager.full_name;
    }

    // Collect branch sub-managers and all employees strictly under this company
    const subManagers = db.prepare(`
      SELECT * FROM users WHERE role = 'manager' AND parent_manager_id = ?
    `).all(manager.id);
    const subMgrIds = subManagers.map(m => m.id);

    const employees = db.prepare(`
      SELECT * FROM users
      WHERE role = 'employee' AND (manager_id = ? OR (? = 1 AND manager_id IS NULL))
    `).all(manager.id, manager.id);

    const allUserIds = [...new Set([manager.id, ...subMgrIds, ...employees.map(e => e.id)])];
    const placeholders = allUserIds.map(() => '?').join(',');

    // Collect all company entities strictly scoped to this managerId
    const mgrScopeIds = [manager.id, ...subMgrIds];
    const mgrPlaceholders = mgrScopeIds.map(() => '?').join(',');
    const workplaces = db.prepare(`SELECT * FROM workplaces WHERE manager_id IN (${mgrPlaceholders}) OR (? = 1 AND id = 1)`).all(...mgrScopeIds, manager.id);
    const shifts = db.prepare(`SELECT * FROM company_shifts WHERE manager_id IN (${mgrPlaceholders}) OR (? = 1 AND manager_id IS NULL)`).all(...mgrScopeIds, manager.id);
    const schedules = db.prepare(`SELECT * FROM schedules WHERE manager_id IN (${mgrPlaceholders}) OR (? = 1 AND (id = 1 OR manager_id IS NULL))`).all(...mgrScopeIds, manager.id);
    const departments = db.prepare(`SELECT * FROM departments WHERE manager_id IN (${mgrPlaceholders}) OR (? = 1 AND manager_id IS NULL)`).all(...mgrScopeIds, manager.id);
    const holidays = db.prepare(`SELECT * FROM holidays WHERE manager_id IN (${mgrPlaceholders}) OR (? = 1 AND manager_id IS NULL)`).all(...mgrScopeIds, manager.id);

    const rawAttendanceRecords = db.prepare(`SELECT * FROM attendance_records WHERE employee_id IN (${placeholders})`).all(...allUserIds);
    const attendanceRecords = stripAttendancePhotos(rawAttendanceRecords);
    const attendanceCorrections = db.prepare(`SELECT * FROM attendance_corrections WHERE employee_id IN (${placeholders})`).all(...allUserIds);
    const deductions = db.prepare(`SELECT * FROM employee_deductions WHERE employee_id IN (${placeholders})`).all(...allUserIds);
    const bonuses = db.prepare(`SELECT * FROM employee_bonuses WHERE employee_id IN (${placeholders})`).all(...allUserIds);
    const advances = db.prepare(`SELECT * FROM salary_advances WHERE employee_id IN (${placeholders})`).all(...allUserIds);
    const leaves = db.prepare(`SELECT * FROM leave_requests WHERE employee_id IN (${placeholders})`).all(...allUserIds);
    const permissions = db.prepare(`SELECT * FROM permission_requests WHERE employee_id IN (${placeholders})`).all(...allUserIds);
    const faceResets = db.prepare(`SELECT * FROM face_reset_requests WHERE employee_id IN (${placeholders})`).all(...allUserIds);
    const workFromHomeSchedules = db.prepare(`SELECT * FROM work_from_home_schedules WHERE employee_id IN (${placeholders})`).all(...allUserIds);
    const notifications = db.prepare(`SELECT * FROM notifications WHERE user_id IN (${placeholders})`).all(...allUserIds);
    const settings = db.prepare(`SELECT * FROM company_settings WHERE key LIKE ?`).all(`company:${manager.id}:%`);

    const snapshotPayload = {
      snapshotVersion: 3,
      createdAt: new Date().toISOString(),
      managerId: manager.id,
      companyName,
      triggerAction,
      tables: {
        manager,
        subManagers,
        employees,
        workplaces,
        shifts,
        schedules,
        departments,
        holidays,
        attendanceRecords,
        attendanceCorrections,
        deductions,
        bonuses,
        advances,
        leaves,
        permissions,
        faceResets,
        workFromHomeSchedules,
        notifications,
        settings
      }
    };

    const encryptedData = encryptPayload(snapshotPayload);
    const employeeCount = employees.length;
    const recordsCount = attendanceRecords.length;
    const summary = customSummary || `${employeeCount + 1} مستخدم (${employeeCount} موظف + مدير), ${recordsCount} سجل حضور, ${workplaces.length} مقر, ${shifts.length} وردية`;

    const result = db.prepare(`
      INSERT INTO company_backups (
        manager_id, company_name, trigger_action, summary,
        employee_count, records_count, encrypted_data, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
    `).run(manager.id, companyName, triggerAction, summary, employeeCount, recordsCount, encryptedData);

    // Prune auto_undo steps beyond 10 separately from manual/archive snapshots (keep 5 manual/archive)
    try {
      const isAuto = String(triggerAction).startsWith('auto_');
      const oldBackups = db.prepare(
        isAuto
          ? `SELECT id FROM company_backups WHERE manager_id = ? AND trigger_action LIKE 'auto_%' ORDER BY id DESC LIMIT -1 OFFSET 10`
          : `SELECT id FROM company_backups WHERE manager_id = ? AND trigger_action NOT LIKE 'auto_%' ORDER BY id DESC LIMIT -1 OFFSET 5`
      ).all(manager.id);
      if (oldBackups.length > 0) {
        const delIds = oldBackups.map(b => b.id).join(',');
        db.exec(`DELETE FROM company_backups WHERE id IN (${delIds});`);
      }
    } catch (_) {}

    return {
      backupId: result.lastInsertRowid,
      managerId: manager.id,
      companyName,
      employeeCount,
      recordsCount,
      summary,
      createdAt: new Date().toISOString()
    };
  } catch (err) {
    console.error('[CompanyBackup] createCompanySnapshot error:', err);
    return null;
  }
}

/**
 * Restore an entire company dataset from an encrypted snapshot
 */
async function restoreCompanyData(companyIdentifier, specificBackupId = null, options = {}) {
  const { expectedManagerId = null, consumeUndoBackup = false } = options || {};
  const managerId = resolveManagerId(companyIdentifier, { allowNullFallback: false });
  const scopedOwnerId = expectedManagerId ? resolveManagerId(expectedManagerId, { allowNullFallback: false }) : managerId;

  let backupRow = null;
  if (specificBackupId) {
    backupRow = db.prepare('SELECT * FROM company_backups WHERE id = ?').get(specificBackupId);
    if (backupRow && expectedManagerId && backupRow.manager_id !== scopedOwnerId) {
      const err = new Error('غير مصرح باستعادة نسخة احتياطية تخص شركة أخرى');
      err.statusCode = 403;
      throw err;
    }
  } else if (scopedOwnerId) {
    backupRow = db.prepare(`
      SELECT * FROM company_backups
      WHERE manager_id = ?
      ORDER BY id DESC LIMIT 1
    `).get(scopedOwnerId);
  } else if (typeof companyIdentifier === 'string' && !/^\d+$/.test(companyIdentifier.trim())) {
    backupRow = db.prepare(`
      SELECT * FROM company_backups
      WHERE company_name LIKE ?
      ORDER BY id DESC LIMIT 1
    `).get(`%${companyIdentifier.trim()}%`);
  }

  if (!backupRow) {
    throw new Error(`لا توجد نسخ احتياطية مسجلة للشركة: ${companyIdentifier}`);
  }
  if (expectedManagerId && backupRow.manager_id !== scopedOwnerId) {
    const err = new Error('غير مصرح باستعادة نسخة احتياطية تخص شركة أخرى');
    err.statusCode = 403;
    throw err;
  }

  const payload = decryptPayload(backupRow.encrypted_data);
  if (!payload || !payload.tables) {
    throw new Error('فشل فك تشفير بيانات النسخة الاحتياطية للشركة');
  }

  const {
    manager,
    subManagers = [],
    employees = [],
    workplaces = [],
    shifts = [],
    schedules = [],
    departments = [],
    holidays = [],
    attendanceRecords = [],
    attendanceCorrections = [],
    deductions = [],
    bonuses = [],
    advances = [],
    leaves = [],
    permissions = [],
    faceResets = [],
    workFromHomeSchedules = [],
    notifications = [],
    settings = []
  } = payload.tables;

  const targetMgrId = (manager && manager.id) || backupRow.manager_id;
  if (expectedManagerId && targetMgrId !== scopedOwnerId) {
    const err = new Error('بيانات النسخة الاحتياطية لا تطابق هذه الشركة');
    err.statusCode = 403;
    throw err;
  }

  const snapshotUserIds = [targetMgrId, ...subManagers.map(m => m.id), ...employees.map(e => e.id)].filter(Boolean);
  const liveUserIds = getLiveCompanyUserIds(targetMgrId);
  const allUserIds = [...new Set([...snapshotUserIds, ...liveUserIds])];
  const liveSubMgrIds = db.prepare(`SELECT id FROM users WHERE role = 'manager' AND parent_manager_id = ?`).all(targetMgrId).map(r => r.id);
  const allMgrIds = [...new Set([targetMgrId, ...subManagers.map(m => m.id), ...liveSubMgrIds])];
  const liveMgrPolicy = db.prepare(`
    SELECT is_active, subscription_plan, trial_days, subscription_expires_at, allow_wfh, allow_leaderboard
    FROM users WHERE id = ?
  `).get(targetMgrId);

  db.exec('PRAGMA foreign_keys = OFF;');
  db.exec('BEGIN IMMEDIATE;');

  try {
    // 1. Purge BOTH live and snapshot data strictly for THIS company (clean undo of additions as well as deletions)
    if (allUserIds.length > 0) {
      const p = allUserIds.map(() => '?').join(',');
      db.prepare(`DELETE FROM attendance_records WHERE employee_id IN (${p})`).run(...allUserIds);
      db.prepare(`DELETE FROM attendance_corrections WHERE employee_id IN (${p})`).run(...allUserIds);
      db.prepare(`DELETE FROM employee_deductions WHERE employee_id IN (${p})`).run(...allUserIds);
      db.prepare(`DELETE FROM employee_bonuses WHERE employee_id IN (${p})`).run(...allUserIds);
      db.prepare(`DELETE FROM salary_advances WHERE employee_id IN (${p})`).run(...allUserIds);
      db.prepare(`DELETE FROM leave_requests WHERE employee_id IN (${p})`).run(...allUserIds);
      db.prepare(`DELETE FROM permission_requests WHERE employee_id IN (${p})`).run(...allUserIds);
      db.prepare(`DELETE FROM face_reset_requests WHERE employee_id IN (${p})`).run(...allUserIds);
      db.prepare(`DELETE FROM work_from_home_schedules WHERE employee_id IN (${p})`).run(...allUserIds);
      db.prepare(`DELETE FROM notifications WHERE user_id IN (${p})`).run(...allUserIds);
      db.prepare(`DELETE FROM users WHERE id IN (${p})`).run(...allUserIds);
    }

    const mp = allMgrIds.map(() => '?').join(',');
    db.prepare(`DELETE FROM workplaces WHERE manager_id IN (${mp}) OR (? = 1 AND id = 1)`).run(...allMgrIds, targetMgrId);
    db.prepare(`DELETE FROM company_shifts WHERE manager_id IN (${mp}) OR (? = 1 AND manager_id IS NULL)`).run(...allMgrIds, targetMgrId);
    db.prepare(`DELETE FROM schedules WHERE manager_id IN (${mp}) OR (? = 1 AND (id = 1 OR manager_id IS NULL))`).run(...allMgrIds, targetMgrId);
    db.prepare(`DELETE FROM departments WHERE manager_id IN (${mp}) OR (? = 1 AND manager_id IS NULL)`).run(...allMgrIds, targetMgrId);
    db.prepare(`DELETE FROM holidays WHERE manager_id IN (${mp}) OR (? = 1 AND manager_id IS NULL)`).run(...allMgrIds, targetMgrId);
    db.prepare(`DELETE FROM work_from_home_schedules WHERE manager_id IN (${mp})`).run(...allMgrIds);

    // 2. Helper to dynamically insert rows matching current table schema
    function insertDynamic(table, rows) {
      if (!Array.isArray(rows) || rows.length === 0) return 0;
      const validCols = db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name);
      if (validCols.length === 0) return 0;

      const sampleCols = Object.keys(rows[0]).filter(k => validCols.includes(k));
      if (sampleCols.length === 0) return 0;

      const placeholders = sampleCols.map(() => '?').join(', ');
      const stmt = db.prepare(`INSERT OR REPLACE INTO ${table} (${sampleCols.join(', ')}) VALUES (${placeholders})`);

      for (const row of rows) {
        const values = sampleCols.map(c => (row[c] === undefined ? null : row[c]));
        stmt.run(...values);
      }
      return rows.length;
    }

    // 3. Restore Manager, Branch Sub-Managers & Employees (preserving live Super Admin flags/subscription if active)
    if (manager) {
      const mergedMgr = liveMgrPolicy ? { ...manager, ...liveMgrPolicy } : manager;
      insertDynamic('users', [mergedMgr]);
    }
    const mergedSubMgrs = liveMgrPolicy
      ? subManagers.map(m => ({ ...m, allow_wfh: liveMgrPolicy.allow_wfh, allow_leaderboard: liveMgrPolicy.allow_leaderboard }))
      : subManagers;
    insertDynamic('users', mergedSubMgrs);
    insertDynamic('users', employees);

    // 4. Restore Workplaces, Shifts, Schedules, Departments, Holidays
    insertDynamic('workplaces', workplaces);
    insertDynamic('company_shifts', shifts);
    insertDynamic('schedules', schedules);
    insertDynamic('departments', departments);
    insertDynamic('holidays', holidays);

    // 5. Restore Attendance & Financials
    insertDynamic('attendance_records', attendanceRecords);
    insertDynamic('attendance_corrections', attendanceCorrections);
    insertDynamic('employee_deductions', deductions);
    insertDynamic('employee_bonuses', bonuses);
    insertDynamic('salary_advances', advances);
    insertDynamic('leave_requests', leaves);
    insertDynamic('permission_requests', permissions);
    insertDynamic('face_reset_requests', faceResets);
    insertDynamic('work_from_home_schedules', workFromHomeSchedules);
    insertDynamic('notifications', notifications);

    // 6. Restore ONLY settings strictly scoped to THIS company (`company:<targetMgrId>:*`) — never overwrite global or other companies' settings
    const scopedPrefix = `company:${targetMgrId}:`;
    db.prepare(`DELETE FROM company_settings WHERE key LIKE ?`).run(`${scopedPrefix}%`);
    if (Array.isArray(settings) && settings.length > 0) {
      const upsertSetting = db.prepare(`
        INSERT OR REPLACE INTO company_settings (key, value, category, description)
        VALUES (?, ?, ?, ?)
      `);
      for (const s of settings) {
        if (s && s.key && String(s.key).startsWith(scopedPrefix) && s.value !== undefined) {
          upsertSetting.run(s.key, String(s.value), s.category || 'general', s.description || null);
        }
      }
    }

    // 7. If step-by-step undo consumed this checkpoint, pop it cleanly so clicking Undo again steps back further
    if (consumeUndoBackup) {
      db.prepare(`DELETE FROM company_backups WHERE id = ? AND manager_id = ?`).run(backupRow.id, targetMgrId);
    }

    db.exec('COMMIT;');
  } catch (err) {
    try { db.exec('ROLLBACK;'); } catch (_) {}
    throw err;
  } finally {
    try { db.exec('PRAGMA foreign_keys = ON;'); } catch (_) {}
  }

  // 7. Persist restored state to cloud immediately
  try {
    const { saveToCloud } = require('./cloud-sync');
    await saveToCloud();
  } catch (cloudErr) {
    console.warn('[CompanyBackup] Cloud sync after restore warning:', cloudErr.message);
  }

  return {
    success: true,
    message: `تم استعادة بيانات شركة (${backupRow.company_name}) بالكامل من النسخة الاحتياطية بنجاح`,
    companyName: backupRow.company_name,
    managerId: targetMgrId,
    backupDate: backupRow.created_at,
    restored: {
      users: 1 + employees.length,
      employeesCount: employees.length,
      attendanceRecords: attendanceRecords.length,
      workplaces: workplaces.length,
      shifts: shifts.length,
      schedules: schedules.length,
      deductions: deductions.length,
      bonuses: bonuses.length,
      advances: advances.length,
      leaves: leaves.length
    }
  };
}

/**
 * List all backup points
 */
function listCompanyBackups(companyIdentifier = null) {
  try {
    if (!companyIdentifier) {
      return db.prepare(`
        SELECT id, manager_id, company_name, trigger_action, summary,
               employee_count, records_count, created_at
        FROM company_backups
        ORDER BY id DESC
      `).all();
    }

    const str = String(companyIdentifier).trim();
    const managerId = resolveManagerId(str, { allowNullFallback: false });
    if (/^\d+$/.test(str)) {
      if (!managerId) return [];
      return db.prepare(`
        SELECT id, manager_id, company_name, trigger_action, summary,
               employee_count, records_count, created_at
        FROM company_backups
        WHERE manager_id = ?
        ORDER BY id DESC
      `).all(managerId);
    }

    if (managerId) {
      return db.prepare(`
        SELECT id, manager_id, company_name, trigger_action, summary,
               employee_count, records_count, created_at
        FROM company_backups
        WHERE manager_id = ? OR company_name LIKE ?
        ORDER BY id DESC
      `).all(managerId, `%${str}%`);
    }

    return db.prepare(`
      SELECT id, manager_id, company_name, trigger_action, summary,
             employee_count, records_count, created_at
      FROM company_backups
      WHERE company_name LIKE ?
      ORDER BY id DESC
    `).all(`%${str}%`);
  } catch (err) {
    return [];
  }
}

function getUndoCount(managerId) {
  try {
    const resolved = resolveManagerId(managerId, { allowNullFallback: false });
    if (!resolved) return 0;
    const row = db.prepare(`
      SELECT count(*) as c FROM company_backups
      WHERE manager_id = ? AND trigger_action LIKE 'auto_%'
    `).get(resolved);
    return row ? row.c : 0;
  } catch {
    return 0;
  }
}

function getLatestUndoMetadata(managerId) {
  try {
    const resolved = resolveManagerId(managerId, { allowNullFallback: false });
    if (!resolved) return null;
    return db.prepare(`
      SELECT id, manager_id, company_name, trigger_action, summary, created_at
      FROM company_backups
      WHERE manager_id = ? AND trigger_action LIKE 'auto_%'
      ORDER BY id DESC
      LIMIT 1
    `).get(resolved) || null;
  } catch {
    return null;
  }
}

/**
 * Pop and restore the most recent automatic undo checkpoint for a single company.
 */
async function undoLastCompanyChange(companyIdentifier, expectedManagerId = null) {
  const managerId = resolveManagerId(companyIdentifier, { allowNullFallback: false });
  if (!managerId) {
    return { success: false, empty: true, remainingUndoCount: 0, error: 'لم يتم العثور على الشركة المحددة' };
  }
  if (expectedManagerId && parseInt(expectedManagerId, 10) !== managerId) {
    const err = new Error('غير مصرح بالتراجع عن تعديلات شركة أخرى');
    err.statusCode = 403;
    throw err;
  }

  const latest = getLatestUndoMetadata(managerId);
  if (!latest) {
    return {
      success: false,
      empty: true,
      remainingUndoCount: 0,
      latestUndo: null,
      error: 'لا توجد خطوات تعديل أو حذف سابقة للاستعادة لهذه الشركة'
    };
  }

  const restoreRes = await restoreCompanyData(managerId, latest.id, {
    expectedManagerId: managerId,
    consumeUndoBackup: true
  });

  const remainingUndoCount = getUndoCount(managerId);
  const nextLatest = getLatestUndoMetadata(managerId);

  return {
    ...restoreRes,
    undoneBackupId: latest.id,
    undoneSummary: latest.summary,
    undoneAt: latest.created_at,
    remainingUndoCount,
    latestUndo: nextLatest,
    message: `تم التراجع واستعادة بيانات (${restoreRes.companyName}) قبل: ${latest.summary || 'آخر تعديل/حذف'}`
  };
}

/**
 * Re-compress legacy oversized backup snapshots (> maxBytes) by stripping duplicate selfie photos and gzipping.
 */
function compactOversizedBackups(maxBytes = 300000) {
  try {
    const oversized = db.prepare(`
      SELECT id, encrypted_data FROM company_backups
      WHERE length(encrypted_data) > ?
    `).all(maxBytes);
    if (!oversized.length) return 0;

    const updateStmt = db.prepare(`UPDATE company_backups SET encrypted_data = ? WHERE id = ?`);
    let compacted = 0;
    for (const row of oversized) {
      try {
        const payload = decryptPayload(row.encrypted_data);
        if (!payload || !payload.tables) continue;
        if (Array.isArray(payload.tables.attendanceRecords)) {
          payload.tables.attendanceRecords = stripAttendancePhotos(payload.tables.attendanceRecords);
        }
        const reEncrypted = encryptPayload(payload);
        if (reEncrypted.length < row.encrypted_data.length) {
          updateStmt.run(reEncrypted, row.id);
          compacted++;
        }
      } catch (_) {}
    }
    return compacted;
  } catch (_) {
    return 0;
  }
}

module.exports = {
  getMasterEncryptionKey,
  encryptPayload,
  decryptPayload,
  stripAttendancePhotos,
  compactOversizedBackups,
  resolveManagerId,
  createCompanySnapshot,
  restoreCompanyData,
  listCompanyBackups,
  getUndoCount,
  getLatestUndoMetadata,
  undoLastCompanyChange
};
