const express = require('express');
const { db, logAudit } = require('./database');
const { authenticateToken, requireManager, isManagedResource } = require('./auth');

const router = express.Router();

// GET /api/departments (scoped strictly to the user's company)
router.get('/', authenticateToken, (req, res) => {
  try {
    const managerId = req.user.manager_id || req.user.id;
    const departments = db.prepare(`
      SELECT d.*, COUNT(u.id) as employee_count
      FROM departments d
      LEFT JOIN users u ON (d.id = u.department_id AND u.is_active = 1 AND u.role = 'employee' AND (u.manager_id = ? OR (? = 1 AND u.manager_id IS NULL)))
      WHERE d.manager_id = ? OR (? = 1 AND d.manager_id IS NULL)
      GROUP BY d.id
      ORDER BY d.id ASC
    `).all(managerId, managerId, managerId, managerId);

    res.json({ success: true, count: departments.length, departments });
  } catch (error) {
    console.error('Get departments error:', error);
    res.status(500).json({ success: false, error: 'فشل في استرداد الأقسام' });
  }
});

// POST /api/departments (Manager only)
router.post('/', authenticateToken, requireManager, (req, res) => {
  try {
    const managerId = req.user.manager_id || req.user.id;
    const { name, description, manager_name } = req.body;
    if (!name || name.trim().length === 0) {
      return res.status(400).json({ success: false, error: 'اسم القسم مطلوب' });
    }

    const stmt = db.prepare(`INSERT INTO departments (name, description, manager_name, manager_id) VALUES (?, ?, ?, ?)`);
    const result = stmt.run(name.trim(), description || null, manager_name || null, managerId);

    const clientIp = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
    logAudit(req.user.id, req.user.full_name, 'CREATE_DEPARTMENT', 'departments', result.lastInsertRowid, null, req.body, 'إضافة قسم جديد', clientIp);

    res.json({ success: true, message: 'تمت إضافة القسم بنجاح', id: result.lastInsertRowid });
  } catch (error) {
    console.error('Add department error:', error);
    res.status(500).json({ success: false, error: 'فشل في إضافة القسم' });
  }
});

// PUT /api/departments/:id (Manager only)
router.put('/:id', authenticateToken, requireManager, (req, res) => {
  try {
    const managerId = req.user.manager_id || req.user.id;
    const targetId = parseInt(req.params.id, 10);
    const { name, description, manager_name } = req.body;

    const oldDept = db.prepare(`SELECT * FROM departments WHERE id = ?`).get(targetId);
    if (!oldDept) {
      return res.status(404).json({ success: false, error: 'القسم غير موجود' });
    }
    if (!isManagedResource('departments', managerId, targetId)) {
      return res.status(403).json({ success: false, error: 'غير مصرح بتعديل قسم شركة أخرى' });
    }

    db.prepare(`UPDATE departments SET name = ?, description = ?, manager_name = ? WHERE id = ?`).run(
      name || oldDept.name,
      description !== undefined ? description : oldDept.description,
      manager_name !== undefined ? manager_name : oldDept.manager_name,
      targetId
    );

    const clientIp = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
    logAudit(req.user.id, req.user.full_name, 'UPDATE_DEPARTMENT', 'departments', targetId, oldDept, req.body, 'تعديل بيانات القسم', clientIp);

    res.json({ success: true, message: 'تم تعديل القسم بنجاح' });
  } catch (error) {
    console.error('Update department error:', error);
    res.status(500).json({ success: false, error: 'فشل في تعديل القسم' });
  }
});

// DELETE /api/departments/:id (Manager only)
router.delete('/:id', authenticateToken, requireManager, (req, res) => {
  try {
    const managerId = req.user.manager_id || req.user.id;
    const targetId = parseInt(req.params.id, 10);
    const oldDept = db.prepare(`SELECT * FROM departments WHERE id = ?`).get(targetId);
    if (!oldDept) {
      return res.status(404).json({ success: false, error: 'القسم غير موجود' });
    }
    if (!isManagedResource('departments', managerId, targetId)) {
      return res.status(403).json({ success: false, error: 'غير مصرح بحذف قسم شركة أخرى' });
    }

    // Set department_id to NULL only for employees in this company & dept
    db.prepare(`UPDATE users SET department_id = NULL WHERE department_id = ? AND (manager_id = ? OR (? = 1 AND manager_id IS NULL))`).run(targetId, managerId, managerId);
    db.prepare(`DELETE FROM departments WHERE id = ?`).run(targetId);

    const clientIp = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
    logAudit(req.user.id, req.user.full_name, 'DELETE_DEPARTMENT', 'departments', targetId, oldDept, null, 'حذف قسم', clientIp);

    res.json({ success: true, message: 'تم حذف القسم بنجاح' });
  } catch (error) {
    console.error('Delete department error:', error);
    res.status(500).json({ success: false, error: 'فشل في حذف القسم' });
  }
});

module.exports = router;
