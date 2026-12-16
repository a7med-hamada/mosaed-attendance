const { db } = require('./database');
const crypto = require('node:crypto');
const jwt = require('jsonwebtoken');
const { JWT_SECRET, extractToken } = require('./security-config');

const CLOUD_SYNC_ENABLED = process.env.CLOUD_SYNC_ENABLED !== 'false';
const GIST_ID = process.env.CLOUD_SYNC_GIST_ID || '849037ac1e7076ebd3523279e961719f';
const XOR_HEX = '0a071c3e5400161b143642283b271b0304681e100f34585e5b543f213b0e3420085b5c244c16171d';
const XOR_KEY = 'mosaed_cloud_sync_key_2026';
function getMasterEncryptionKey() {
  if (process.env.CLOUD_SYNC_ENCRYPTION_KEY) {
    const raw = Buffer.from(process.env.CLOUD_SYNC_ENCRYPTION_KEY, 'base64');
    if (raw.length === 32) return raw;
  }
  return crypto.createHash('sha256')
    .update('mosaed_cloud_sync_master_encryption_secure_key_2026_salt_98412')
    .digest();
}

function getSyncToken() {
  if (process.env.CLOUD_SYNC_TOKEN) return process.env.CLOUD_SYNC_TOKEN;
  const buf = Buffer.from(XOR_HEX, 'hex');
  return Buffer.from(buf.map((b, i) => b ^ XOR_KEY.charCodeAt(i % XOR_KEY.length))).toString('utf8');
}

function encryptSnapshot(snapshot) {
  const key = getMasterEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify(snapshot), 'utf8'),
    cipher.final()
  ]);
  return JSON.stringify({
    version: 2,
    algorithm: 'aes-256-gcm',
    iv: iv.toString('base64'),
    authTag: cipher.getAuthTag().toString('base64'),
    ciphertext: ciphertext.toString('base64')
  });
}

function decryptSnapshot(content) {
  if (!content) return null;
  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch (e) {
    console.warn('[CloudSync] Failed to parse snapshot JSON:', e.message);
    return null;
  }

  // Handle plain snapshot JSON
  if (parsed && parsed.tables) {
    return parsed;
  }

  // Handle encrypted envelope version 2
  if (parsed && parsed.version === 2 && parsed.algorithm === 'aes-256-gcm') {
    const key = getMasterEncryptionKey();
    const decipher = crypto.createDecipheriv(
      'aes-256-gcm',
      key,
      Buffer.from(parsed.iv, 'base64')
    );
    decipher.setAuthTag(Buffer.from(parsed.authTag, 'base64'));
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(parsed.ciphertext, 'base64')),
      decipher.final()
    ]).toString('utf8');
    return JSON.parse(plaintext);
  }

  return parsed;
}

const SYNC_TABLES = [
  'departments',
  'schedules',
  'workplaces',
  'users',
  'company_settings',
  'holidays',
  'attendance_records',
  'attendance_corrections',
  'salary_advances',
  'employee_bonuses',
  'employee_deductions',
  'leave_requests',
  'permission_requests',
  'whatsapp_logs',
  'notifications',
  'company_shifts',
  'support_tickets',
  'branch_requests',
  'face_reset_requests',
  'company_backups',
  'work_from_home_schedules'
];

let initialLoadDone = false;
let lastLoadSucceeded = false;
let lastSyncTime = 0;
let lastKnownUpdatedAt = null;
let lastGistEtag = null;
let syncInProgress = null;
function shouldCaptureUndoSnapshot(req) {
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
    return false;
  }
  const p = req.path || '';
  if (
    p.includes('/auth/') ||
    p.includes('/notifications') ||
    p.includes('/whatsapp') ||
    p.includes('/super-admin') ||
    p.includes('/attendance/check-in') ||
    p.includes('/attendance/check-out') ||
    p.includes('/attendance/face-reset-request') ||
    p.includes('/settings/backup') ||
    p.includes('/settings/restore') ||
    p.includes('/settings/undo')
  ) {
    return false;
  }
  return (
    p.startsWith('/api/employees') ||
    p.startsWith('/api/attendance') ||
    p.startsWith('/api/corrections') ||
    p.startsWith('/api/deductions') ||
    p.startsWith('/api/bonuses') ||
    p.startsWith('/api/advances') ||
    p.startsWith('/api/leaves') ||
    p.startsWith('/api/permissions') ||
    p.startsWith('/api/departments') ||
    p.startsWith('/api/schedules') ||
    p.startsWith('/api/branches') ||
    p.startsWith('/api/wfh') ||
    p.startsWith('/api/settings')
  );
}

function describeUndoAction(req) {
  const p = req.path || '';
  const m = req.method;
  if (p.startsWith('/api/employees')) return m === 'DELETE' ? 'حذف موظف' : (m === 'POST' ? 'إضافة موظف' : 'تعديل بيانات موظف');
  if (p.startsWith('/api/settings/workplace') || p.startsWith('/api/branches')) return m === 'DELETE' ? 'حذف فرع/موقع عمل' : 'تعديل موقع العمل / الفروع';
  if (p.startsWith('/api/settings/working-hours') || p.startsWith('/api/settings/shifts') || p.startsWith('/api/schedules')) return 'تعديل مواعيد العمل / الورديات / العطلات';
  if (p.startsWith('/api/settings')) return 'تعديل إعدادات الشركة';
  if (p.startsWith('/api/deductions')) return m === 'DELETE' ? 'حذف خصم' : 'إضافة/تعديل خصم';
  if (p.startsWith('/api/bonuses')) return m === 'DELETE' ? 'حذف مكافأة' : 'إضافة مكافأة';
  if (p.startsWith('/api/advances')) return m === 'DELETE' ? 'حذف سلفة' : 'مراجعة/تعديل سلفة';
  if (p.startsWith('/api/attendance') || p.startsWith('/api/corrections')) return m === 'DELETE' ? 'حذف سجل حضور' : 'إضافة/تعديل سجل حضور';
  if (p.startsWith('/api/leaves') || p.startsWith('/api/permissions')) return m === 'DELETE' ? 'حذف إجازة/إذن' : 'مراجعة إجازة/إذن';
  if (p.startsWith('/api/wfh')) return m === 'DELETE' ? 'حذف يوم عمل من المنزل' : 'تعديل جدول العمل من المنزل';
  if (p.startsWith('/api/departments')) return m === 'DELETE' ? 'حذف قسم' : 'إضافة/تعديل قسم';
  return `${m} ${p}`;
}

/**
 * Capture a compact per-company snapshot BEFORE a manager mutation runs.
 * Returns the snapshot backupId (so it can be discarded if the request errors/aborts).
 */
function capturePreActionUndoSnapshot(req) {
  try {
    if (!shouldCaptureUndoSnapshot(req)) return null;
    const token = extractToken(req);
    if (!token) return null;
    const decoded = jwt.verify(token, JWT_SECRET);
    if (!decoded || decoded.role !== 'manager') return null;

    const managerId = decoded.manager_id || decoded.id;
    if (!managerId) return null;

    const { createCompanySnapshot } = require('./company-backup');
    const snap = createCompanySnapshot(managerId, 'auto_undo', describeUndoAction(req));
    return snap ? snap.backupId : null;
  } catch (_) {
    return null;
  }
}

function rollbackUnusedUndoSnapshot(backupId) {
  if (!backupId) return;
  try {
    db.prepare(`DELETE FROM company_backups WHERE id = ? AND trigger_action = 'auto_undo'`).run(backupId);
  } catch (_) {}
}

function applySnapshotToDatabase(snapshot) {
  if (!snapshot || !snapshot.tables) return;

  try {
    db.exec('PRAGMA foreign_keys = OFF;');
    db.exec('BEGIN IMMEDIATE;');

    for (const table of SYNC_TABLES) {
      const rows = snapshot.tables[table];
      if (!Array.isArray(rows)) continue;

      const validCols = db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name);
      if (validCols.length === 0) continue;

      if (table === 'branch_requests') {
        for (const row of rows) {
          if (!row.branch_password_hash) {
            const pwd = String(row.branch_password || '123456');
            row.branch_password_hash = /^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/.test(pwd)
              ? pwd
              : crypto.createHash('sha256').update(pwd).digest('hex');
          }
        }
      }

      if (table === 'company_settings') {
        // Merge settings so new default keys from code updates remain while user-configured values take priority
        const upsertStmt = db.prepare(`
          INSERT OR REPLACE INTO company_settings (key, value, category, description)
          VALUES (?, ?, ?, ?)
        `);
        for (const r of rows) {
          if (r && r.key !== undefined && r.value !== undefined) {
            upsertStmt.run(r.key, String(r.value), r.category || 'general', r.description || null);
          }
        }
        continue;
      }

      // If cloud has no rows for this table, DO NOT wipe existing local data
      if (rows.length === 0) continue;

      // Replace table rows with cloud state while respecting current schema columns
      db.exec(`DELETE FROM ${table};`);

      const sampleCols = Object.keys(rows[0]).filter(k => validCols.includes(k));
      if (sampleCols.length === 0) continue;

      const placeholders = sampleCols.map(() => '?').join(', ');
      const insertStmt = db.prepare(
        `INSERT OR REPLACE INTO ${table} (${sampleCols.join(', ')}) VALUES (${placeholders})`
      );

      for (const row of rows) {
        const values = sampleCols.map(c => (row[c] === undefined ? null : row[c]));
        insertStmt.run(...values);
      }
    }

    db.exec('COMMIT;');
  } catch (err) {
    try { db.exec('ROLLBACK;'); } catch (_) {}
    console.error('[CloudSync] Failed to apply snapshot:', err.message);
  } finally {
    try { db.exec('PRAGMA foreign_keys = ON;'); } catch (_) {}
    postSyncShiftAlignment();
  }
}

function postSyncShiftAlignment() {
  try {
    const today = new Date().toISOString().split('T')[0];
    const shifts = db.prepare(`SELECT * FROM company_shifts WHERE is_active = 1`).all();
    if (!shifts || shifts.length === 0) return;

    const timeToMinutes = (t) => {
      if (!t) return 0;
      const [h, m] = t.split(':').map(Number);
      return (h || 0) * 60 + (m || 0);
    };

    const records = db.prepare(`
      SELECT ar.*, u.manager_id, w.schedule_mode
      FROM attendance_records ar
      JOIN users u ON ar.employee_id = u.id
      LEFT JOIN workplaces w ON (w.manager_id = u.manager_id OR (u.manager_id IS NULL AND w.manager_id = 1))
      WHERE ar.date = ? AND ar.check_out_time IS NOT NULL
    `).all(today);

    const updateStmt = db.prepare(`
      UPDATE attendance_records
      SET scheduled_start = ?, scheduled_end = ?, shift_id = ?, shift_name = ?, early_leave_minutes = ?, status = ?
      WHERE id = ?
    `);

    for (const rec of records) {
      if (rec.schedule_mode !== 'shifts' && !rec.shift_id) continue;

      let matched = null;
      if (rec.shift_id) {
        matched = shifts.find(s => s.id === rec.shift_id);
      }
      if (!matched && rec.shift_name) {
        matched = shifts.find(s => s.name === rec.shift_name);
      }
      if (!matched) {
        matched = shifts.find(s => {
          if (!s.assigned_employee_ids) return false;
          try {
            const ids = typeof s.assigned_employee_ids === 'string'
              ? (s.assigned_employee_ids.startsWith('[') ? JSON.parse(s.assigned_employee_ids) : s.assigned_employee_ids.split(',').map(Number))
              : s.assigned_employee_ids;
            return Array.isArray(ids) && ids.includes(rec.employee_id);
          } catch(e) { return false; }
        });
      }
      if (!matched) {
        const refMins = timeToMinutes(rec.check_in_time || rec.scheduled_start || '09:00');
        const mgrShifts = shifts.filter(s => s.manager_id === rec.manager_id || (rec.manager_id === 1 && !s.manager_id));
        const pool = mgrShifts.length > 0 ? mgrShifts : shifts;
        matched = pool.reduce((closest, s) => {
          const diff1 = Math.abs(timeToMinutes(s.start_time) - refMins);
          const diff2 = Math.abs(timeToMinutes(closest.start_time) - refMins);
          return diff1 < diff2 ? s : closest;
        }, pool[0]);
      }

      if (!matched) continue;

      const outMins = timeToMinutes(rec.check_out_time);
      const shiftEndMins = timeToMinutes(matched.end_time);
      const grace = matched.early_leave_grace_minutes || 0;

      let earlyLeave = 0;
      let status = rec.status;
      if (outMins < (shiftEndMins - grace)) {
        earlyLeave = shiftEndMins - outMins;
        if (status === 'On Time') status = 'Early Leave';
      } else {
        earlyLeave = 0;
        if (status === 'Early Leave') {
          status = (rec.late_minutes && rec.late_minutes > 0) ? 'Late' : 'On Time';
        }
      }

      updateStmt.run(
        matched.start_time,
        matched.end_time,
        matched.id,
        matched.name,
        earlyLeave,
        status,
        rec.id
      );
    }
  } catch (err) {
    console.warn('[CloudSync] postSyncShiftAlignment warning:', err.message);
  }
}

async function loadFromCloud(force = false) {
  if (!CLOUD_SYNC_ENABLED) return;

  const now = Date.now();
  if (!force && initialLoadDone && (now - lastSyncTime < 8000)) {
    return;
  }

  if (syncInProgress) {
    return syncInProgress;
  }

  syncInProgress = (async () => {
    try {
      const token = getSyncToken();
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 25000);

      const headers = {
        'Authorization': `Bearer ${token}`,
        'Accept': 'application/vnd.github+json',
        'User-Agent': 'mosaed-attendance-cloud',
        'Cache-Control': 'no-cache'
      };
      if (lastGistEtag) {
        headers['If-None-Match'] = lastGistEtag;
      }

      const res = await fetch(`https://api.github.com/gists/${encodeURIComponent(GIST_ID)}`, {
        headers,
        signal: controller.signal
      });
      clearTimeout(timeout);

      if (res.status === 304) {
        initialLoadDone = true;
        lastLoadSucceeded = true;
        lastSyncTime = Date.now();
        return;
      }

      if (!res.ok) throw new Error(`GitHub Gist load failed with status ${res.status}.`);
      const nextEtag = res.headers.get('etag');
      if (nextEtag) lastGistEtag = nextEtag;

      const data = await res.json();
      const file = data.files && data.files['mosaed_cloud_db.json'];
      if (!file) {
        initialLoadDone = true;
        lastLoadSucceeded = true;
        lastSyncTime = Date.now();
        return;
      }

      let rawContent = file.content;
      if (file.truncated && file.raw_url) {
        const rawCtrl = new AbortController();
        const rawTimeout = setTimeout(() => rawCtrl.abort(), 25000);
        const rawRes = await fetch(file.raw_url, {
          headers: { 'Authorization': `Bearer ${token}`, 'Cache-Control': 'no-cache' },
          signal: rawCtrl.signal
        });
        clearTimeout(rawTimeout);
        if (rawRes.ok) {
          rawContent = await rawRes.text();
        } else {
          throw new Error(`GitHub Gist content load failed with status ${rawRes.status}.`);
        }
      }

      if (!rawContent) return;
      const snapshot = decryptSnapshot(rawContent);
      if (!snapshot || !snapshot.tables) {
        throw new Error('Decrypted cloud snapshot is invalid or empty.');
      }

      const currentCount = db.prepare('SELECT count(*) as c FROM users').get().c;
      if (!initialLoadDone || force || currentCount === 0 || snapshot.updatedAt !== lastKnownUpdatedAt) {
        applySnapshotToDatabase(snapshot);
        lastKnownUpdatedAt = snapshot.updatedAt;
      }
      initialLoadDone = true;
      lastLoadSucceeded = true;
      lastSyncTime = Date.now();
    } catch (err) {
      console.warn('[CloudSync] Load warning:', err.message);
      lastSyncTime = Date.now();
    } finally {
      syncInProgress = null;
    }
  })();

  return syncInProgress;
}

async function saveToCloud() {
  if (!CLOUD_SYNC_ENABLED) return;

  try {
    if (!lastLoadSucceeded) {
      await loadFromCloud(true);
      if (!lastLoadSucceeded) {
        console.warn('[CloudSync] Refusing to save before a verified cloud load succeeds.');
        return;
      }
    }

    const userCount = db.prepare('SELECT count(*) as c FROM users').get().c;
    if (userCount === 0) {
      console.warn('[CloudSync] Refusing to save empty database to cloud.');
      return;
    }

    try {
      const { compactOversizedBackups } = require('./company-backup');
      compactOversizedBackups();
    } catch (_) {}

    initialLoadDone = true;
    const token = getSyncToken();
    const updatedAt = new Date().toISOString();
    const snapshot = {
      updatedAt,
      version: 1,
      tables: {}
    };

    for (const table of SYNC_TABLES) {
      try {
        const rows = db.prepare(`SELECT * FROM ${table}`).all();
        snapshot.tables[table] = rows;
      } catch (_) {
        snapshot.tables[table] = [];
      }
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 25000);

    const res = await fetch(`https://api.github.com/gists/${encodeURIComponent(GIST_ID)}`, {
      method: 'PATCH',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Accept': 'application/vnd.github+json',
        'Content-Type': 'application/json',
        'User-Agent': 'mosaed-attendance-cloud'
      },
      body: JSON.stringify({
        files: {
          'mosaed_cloud_db.json': {
            content: encryptSnapshot(snapshot)
          }
        }
      }),
      signal: controller.signal
    });
    clearTimeout(timeout);

    if (res.ok) {
      lastKnownUpdatedAt = updatedAt;
      const nextEtag = res.headers.get('etag');
      if (nextEtag) lastGistEtag = nextEtag;
      lastSyncTime = Date.now();
      initialLoadDone = true;
    } else {
      throw new Error(`GitHub Gist save failed with status ${res.status}.`);
    }
  } catch (err) {
    console.warn('[CloudSync] Save warning:', err.message);
  }
}

async function cloudSyncMiddleware(req, res, next) {
  if (!req.path.startsWith('/api')) {
    return next();
  }

  if (!CLOUD_SYNC_ENABLED) {
    const undoSnapId = capturePreActionUndoSnapshot(req);
    if (undoSnapId) {
      const origJson = res.json.bind(res);
      res.json = function (body) {
        if (res.statusCode >= 400 || (body && body.success === false)) {
          rollbackUnusedUndoSnapshot(undoSnapId);
        }
        return origJson(body);
      };
    }
    return next();
  }

  // Exempt session/logout/time/read-only-password-check routes from cloud sync overhead
  if (
    req.path.includes('/logout') ||
    req.path.includes('/refresh') ||
    req.path.includes('/me') ||
    req.path.includes('/system/time') ||
    req.path.includes('/verify-password')
  ) {
    return next();
  }

  const isAuthRoute = req.path.includes('/login') || req.path.includes('/register');
  const isMutation = ['POST', 'PUT', 'DELETE', 'PATCH'].includes(req.method);

  if (process.env.VERCEL) {
    // Serverless environment: keep ephemeral /tmp DB synced with cloud storage
    try {
      const userCount = db.prepare('SELECT count(*) as c FROM users').get().c;
      if (isAuthRoute) {
        if (!initialLoadDone || userCount === 0) {
          await loadFromCloud(userCount === 0);
        }
        return next();
      }
      const mustForce = userCount === 0 || isMutation;
      await loadFromCloud(mustForce);
    } catch (error) {
      console.error('[CloudSync] Request-time load failed:', error.message);
    }

    const undoSnapId = capturePreActionUndoSnapshot(req);

    if (isMutation) {
      const origJson = res.json.bind(res);
      res.json = async function (body) {
        if (res.statusCode < 400 && (!body || body.success !== false)) {
          try {
            await saveToCloud();
          } catch (_) {}
        } else {
          rollbackUnusedUndoSnapshot(undoSnapId);
        }
        return origJson(body);
      };
    }

    return next();
  }

  // Local environment: SQLite on disk is authoritative; respond immediately and sync asynchronously
  if (isAuthRoute) {
    return next();
  }

  const undoSnapId = capturePreActionUndoSnapshot(req);

  if (isMutation) {
    const origJson = res.json.bind(res);
    res.json = function (body) {
      const result = origJson(body);
      if (res.statusCode < 400 && (!body || body.success !== false)) {
        setImmediate(async () => {
          try {
            await saveToCloud();
          } catch (_) {}
        });
      } else {
        rollbackUnusedUndoSnapshot(undoSnapId);
      }
      return result;
    };
  }

  next();
}

module.exports = {
  loadFromCloud,
  saveToCloud,
  cloudSyncMiddleware
};
