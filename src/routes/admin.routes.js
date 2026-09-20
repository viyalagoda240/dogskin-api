const router = require('express').Router();
const bcrypt = require('bcryptjs');
const { z } = require('zod');
const { query, one, transaction } = require('../db');
const { authenticate, requireRole } = require('../middleware/auth');
const { validate } = require('../middleware/validate');
const { asyncHandler, paginate, parseJson, publicUser } = require('../utils/helpers');
const { badRequest, notFound } = require('../utils/httpError');
const { notify, audit } = require('../utils/events');
const { revokeAllRefreshTokens } = require('../utils/tokens');

router.use(authenticate, requireRole('admin'));

// ======================= DASHBOARD =======================
router.get('/stats', asyncHandler(async (req, res) => {
  const [users, scans, reviews, byDisease] = await Promise.all([
    one(`SELECT SUM(role='owner') AS owners, SUM(role='vet') AS vets, SUM(role='admin') AS admins,
           SUM(status='suspended') AS suspended,
           (SELECT COUNT(*) FROM vet_profiles WHERE is_approved = FALSE) AS vets_waiting_approval
         FROM users WHERE status <> 'deleted'`),
    one(`SELECT COUNT(*) AS total, SUM(created_at >= CURDATE()) AS today,
           SUM(status IN ('pending_review','in_review','more_images_requested')) AS open_cases,
           SUM(dog_id IS NULL) AS quick_scans FROM scans`),
    one(`SELECT COUNT(*) AS total, SUM(decision='confirmed') AS confirmed, SUM(decision='corrected') AS corrected
         FROM vet_reviews`),
    query(`SELECT d.display_name AS disease, COUNT(s.id) AS scans
           FROM diseases d LEFT JOIN scans s ON s.predicted_disease_id = d.id GROUP BY d.id ORDER BY scans DESC`),
  ]);
  // model agreement with vets = confirmed / (confirmed + corrected): useful for your report
  const decided = (reviews.confirmed || 0) + (reviews.corrected || 0);
  res.json({ users, scans, reviews: { ...reviews, model_agreement: decided ? +(reviews.confirmed / decided).toFixed(3) : null }, by_disease: byDisease });
}));

// ======================= USERS =======================
router.get('/users', asyncHandler(async (req, res) => {
  const { limit, offset, page } = paginate(req.query);
  const where = ["u.status <> 'deleted'"], params = [];
  if (req.query.role) { where.push('u.role = ?'); params.push(req.query.role); }
  if (req.query.status) { where.push('u.status = ?'); params.push(req.query.status); }
  if (req.query.pending_vets === 'true') where.push('vp.is_approved = FALSE');
  if (req.query.q) { where.push('(u.full_name LIKE ? OR u.email LIKE ?)'); params.push(`%${req.query.q}%`, `%${req.query.q}%`); }
  const w = where.join(' AND ');
  const rows = await query(
    `SELECT u.id, u.role, u.full_name, u.email, u.phone, u.status, u.email_verified_at, u.last_login_at, u.created_at,
       vp.license_no, vp.clinic_name, vp.is_approved AS vet_approved,
       (SELECT COUNT(*) FROM dogs d WHERE d.owner_id = u.id AND d.deleted_at IS NULL) AS dogs,
       (SELECT COUNT(*) FROM scans s WHERE s.user_id = u.id) AS scans
     FROM users u LEFT JOIN vet_profiles vp ON vp.user_id = u.id
     WHERE ${w} ORDER BY u.created_at DESC LIMIT ? OFFSET ?`, [...params, limit, offset]);
  const total = await one(`SELECT COUNT(*) AS n FROM users u LEFT JOIN vet_profiles vp ON vp.user_id = u.id WHERE ${w}`, params);
  res.json({ page, limit, total: total.n, users: rows });
}));

router.get('/users/:id', asyncHandler(async (req, res) => {
  const u = await one('SELECT * FROM users WHERE id = ?', [req.params.id]);
  if (!u) throw notFound('User not found');
  const [vet, dogs, scans] = await Promise.all([
    one('SELECT * FROM vet_profiles WHERE user_id = ?', [u.id]),
    query('SELECT id, name, breed, created_at, deleted_at FROM dogs WHERE owner_id = ?', [u.id]),
    query('SELECT id, status, created_at, dog_id FROM scans WHERE user_id = ? ORDER BY created_at DESC LIMIT 20', [u.id]),
  ]);
  res.json({ user: publicUser(u), last_login_at: u.last_login_at, vet_profile: vet, dogs, recent_scans: scans });
}));

// create a vet or admin account directly (already verified)
router.post('/users', validate(z.object({
  role: z.enum(['owner', 'vet', 'admin']),
  full_name: z.string().trim().min(2).max(120),
  email: z.string().trim().toLowerCase().email(),
  password: z.string().min(8).max(72),
  phone: z.string().trim().max(30).optional(),
  license_no: z.string().trim().min(3).max(60).optional(),
  clinic_name: z.string().trim().max(150).optional(),
})), asyncHandler(async (req, res) => {
  const b = req.body;
  if (b.role === 'vet' && !b.license_no) throw badRequest('license_no is required for vets');
  const id = await transaction(async (conn) => {
    const r = await conn.q(
      `INSERT INTO users (role, full_name, email, password_hash, phone, email_verified_at) VALUES (?, ?, ?, ?, ?, NOW())`,
      [b.role, b.full_name, b.email, await bcrypt.hash(b.password, 12), b.phone ?? null]);
    if (b.role === 'vet') {
      await conn.q(
        `INSERT INTO vet_profiles (user_id, license_no, clinic_name, is_approved, approved_by, approved_at)
         VALUES (?, ?, ?, TRUE, ?, NOW())`, [r.insertId, b.license_no, b.clinic_name ?? null, req.user.id]);
    }
    return r.insertId;
  });
  await audit(req.user.id, 'user.create', 'user', id, { role: b.role, email: b.email });
  res.status(201).json({ user: publicUser(await one('SELECT * FROM users WHERE id = ?', [id])) });
}));

router.patch('/users/:id/status', validate(z.object({ status: z.enum(['active', 'suspended']), reason: z.string().max(500).optional() })),
  asyncHandler(async (req, res) => {
    const u = await one("SELECT id, role FROM users WHERE id = ? AND status <> 'deleted'", [req.params.id]);
    if (!u) throw notFound('User not found');
    if (u.id === req.user.id) throw badRequest('You cannot change your own status');
    await query('UPDATE users SET status = ? WHERE id = ?', [req.body.status, u.id]);
    if (req.body.status === 'suspended') {
      await revokeAllRefreshTokens(u.id);
      // release any cases a suspended vet was holding
      await query(`UPDATE scans SET assigned_vet_id = NULL, status = IF(status='in_review','pending_review',status)
                   WHERE assigned_vet_id = ? AND status IN ('in_review','more_images_requested')`, [u.id]);
    }
    await audit(req.user.id, `user.${req.body.status === 'active' ? 'activate' : 'suspend'}`, 'user', u.id, { reason: req.body.reason });
    res.json({ message: `User ${req.body.status}` });
  }));

router.delete('/users/:id', asyncHandler(async (req, res) => {
  const u = await one("SELECT id FROM users WHERE id = ? AND status <> 'deleted'", [req.params.id]);
  if (!u) throw notFound('User not found');
  if (u.id === req.user.id) throw badRequest('You cannot delete yourself');
  await query(
    `UPDATE users SET status = 'deleted', email = CONCAT('deleted_', id, '@deleted.local'),
       full_name = 'Deleted user', phone = NULL, avatar_url = NULL WHERE id = ?`, [u.id]);
  await revokeAllRefreshTokens(u.id);
  await audit(req.user.id, 'user.delete', 'user', u.id);
  res.json({ message: 'User deleted' });
}));

// ======================= VET APPROVAL =======================
router.post('/vets/:id/approve', asyncHandler(async (req, res) => {
  const r = await query('UPDATE vet_profiles SET is_approved = TRUE, approved_by = ?, approved_at = NOW() WHERE user_id = ?',
    [req.user.id, req.params.id]);
  if (!r.affectedRows) throw notFound('Vet not found');
  await notify(Number(req.params.id), 'account', 'Your vet account is approved', 'You can now review cases.');
  await audit(req.user.id, 'vet.approve', 'user', Number(req.params.id));
  res.json({ message: 'Vet approved' });
}));

router.post('/vets/:id/revoke', validate(z.object({ reason: z.string().max(500).optional() })), asyncHandler(async (req, res) => {
  const r = await query('UPDATE vet_profiles SET is_approved = FALSE, approved_by = NULL, approved_at = NULL WHERE user_id = ?', [req.params.id]);
  if (!r.affectedRows) throw notFound('Vet not found');
  await query(`UPDATE scans SET assigned_vet_id = NULL, status = IF(status='in_review','pending_review',status)
               WHERE assigned_vet_id = ? AND status IN ('in_review','more_images_requested')`, [req.params.id]);
  await audit(req.user.id, 'vet.revoke', 'user', Number(req.params.id), { reason: req.body.reason });
  res.json({ message: 'Vet approval revoked' });
}));

// ======================= DISEASES =======================
const diseaseSchema = z.object({
  code: z.string().trim().regex(/^[a-z0-9_]+$/, 'lowercase letters, numbers and _ only').max(40),
  display_name: z.string().trim().min(2).max(100),
  description: z.string().trim().max(5000).nullable().optional(),
  is_contagious: z.boolean().optional(),
  is_zoonotic: z.boolean().optional(),
  is_active: z.boolean().optional(),
});

router.get('/diseases', asyncHandler(async (req, res) => {
  res.json({ diseases: await query(
    `SELECT d.*, (SELECT COUNT(*) FROM instructions i WHERE i.disease_id = d.id AND i.is_active) AS active_instructions
     FROM diseases d ORDER BY d.display_name`) });
}));

router.post('/diseases', validate(diseaseSchema), asyncHandler(async (req, res) => {
  const b = req.body;
  const r = await query(
    'INSERT INTO diseases (code, display_name, description, is_contagious, is_zoonotic, is_active) VALUES (?, ?, ?, ?, ?, ?)',
    [b.code, b.display_name, b.description ?? null, b.is_contagious ?? false, b.is_zoonotic ?? false, b.is_active ?? true]);
  await audit(req.user.id, 'disease.create', 'disease', r.insertId, b);
  res.status(201).json({ disease: await one('SELECT * FROM diseases WHERE id = ?', [r.insertId]) });
}));

router.patch('/diseases/:id', validate(diseaseSchema.partial()), asyncHandler(async (req, res) => {
  const sets = [], params = [];
  for (const [k, v] of Object.entries(req.body)) { sets.push(`${k} = ?`); params.push(v); }
  if (!sets.length) throw badRequest('Nothing to update');
  const r = await query(`UPDATE diseases SET ${sets.join(', ')} WHERE id = ?`, [...params, req.params.id]);
  if (!r.affectedRows) throw notFound('Disease not found');
  await audit(req.user.id, 'disease.update', 'disease', Number(req.params.id), req.body);
  res.json({ disease: await one('SELECT * FROM diseases WHERE id = ?', [req.params.id]) });
}));

// ======================= INSTRUCTIONS =======================
const instructionSchema = z.object({
  disease_id: z.number().int().positive(),
  severity_level: z.enum(['mild', 'moderate', 'severe']).nullable().optional(),
  category: z.enum(['first_aid', 'hygiene', 'home_care', 'medication', 'prevention', 'when_to_see_vet']),
  title: z.string().trim().min(2).max(150),
  content: z.string().trim().min(5).max(10000),
  requires_vet_confirmation: z.boolean().optional(),
  sort_order: z.number().int().min(0).max(9999).optional(),
  is_active: z.boolean().optional(),
});

router.get('/instructions', asyncHandler(async (req, res) => {
  const where = [], params = [];
  if (req.query.disease_id) { where.push('i.disease_id = ?'); params.push(req.query.disease_id); }
  if (req.query.active) { where.push('i.is_active = ?'); params.push(req.query.active === 'true'); }
  const rows = await query(
    `SELECT i.*, d.code AS disease_code, d.display_name AS disease, u.full_name AS updated_by_name
     FROM instructions i JOIN diseases d ON d.id = i.disease_id LEFT JOIN users u ON u.id = i.updated_by
     ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
     ORDER BY d.display_name, i.sort_order, i.id`, params);
  res.json({ instructions: rows });
}));

router.post('/instructions', validate(instructionSchema), asyncHandler(async (req, res) => {
  const b = req.body;
  // medicine advice should only be shown after a vet confirms — enforced here as a safe default
  const needsVet = b.category === 'medication' ? true : (b.requires_vet_confirmation ?? false);
  const r = await query(
    `INSERT INTO instructions (disease_id, severity_level, category, title, content, requires_vet_confirmation,
       sort_order, is_active, created_by, updated_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [b.disease_id, b.severity_level ?? null, b.category, b.title, b.content, needsVet,
     b.sort_order ?? 0, b.is_active ?? true, req.user.id, req.user.id]);
  await audit(req.user.id, 'instruction.create', 'instruction', r.insertId, { title: b.title });
  res.status(201).json({ instruction: await one('SELECT * FROM instructions WHERE id = ?', [r.insertId]) });
}));

router.patch('/instructions/:id', validate(instructionSchema.partial()), asyncHandler(async (req, res) => {
  const current = await one('SELECT * FROM instructions WHERE id = ?', [req.params.id]);
  if (!current) throw notFound('Instruction not found');
  const b = { ...req.body };
  if ((b.category ?? current.category) === 'medication') b.requires_vet_confirmation = true;
  const sets = ['updated_by = ?'], params = [req.user.id];
  for (const [k, v] of Object.entries(b)) { sets.push(`${k} = ?`); params.push(v); }
  await query(`UPDATE instructions SET ${sets.join(', ')} WHERE id = ?`, [...params, current.id]);
  await audit(req.user.id, 'instruction.update', 'instruction', current.id, b);
  res.json({ instruction: await one('SELECT * FROM instructions WHERE id = ?', [current.id]) });
}));

router.delete('/instructions/:id', asyncHandler(async (req, res) => {
  const r = await query('DELETE FROM instructions WHERE id = ?', [req.params.id]);
  if (!r.affectedRows) throw notFound('Instruction not found');
  await audit(req.user.id, 'instruction.delete', 'instruction', Number(req.params.id));
  res.json({ message: 'Instruction deleted (past scans keep their copy)' });
}));

// ======================= MODEL VERSIONS =======================
router.get('/models', asyncHandler(async (req, res) => {
  const rows = await query('SELECT * FROM model_versions ORDER BY released_at DESC');
  res.json({ models: rows.map((m) => ({ ...m, classes: parseJson(m.classes, []), metrics: parseJson(m.metrics) })) });
}));

router.post('/models', validate(z.object({
  version: z.string().trim().min(1).max(40),
  backbone: z.string().trim().max(60).optional(),
  classes: z.array(z.string().max(40)).min(2),
  metrics: z.record(z.any()).optional(),
  confidence_threshold: z.number().min(0).max(1).optional(),
  activate: z.boolean().optional(),
})), asyncHandler(async (req, res) => {
  const b = req.body;
  const known = await query('SELECT code FROM diseases WHERE code IN (?)', [b.classes]);
  const missing = b.classes.filter((c) => !known.some((k) => k.code === c));
  if (missing.length) throw badRequest(`Add these diseases first: ${missing.join(', ')}`, 'UNKNOWN_CLASSES');
  const id = await transaction(async (conn) => {
    if (b.activate) await conn.q('UPDATE model_versions SET is_active = FALSE');
    const r = await conn.q(
      'INSERT INTO model_versions (version, backbone, classes, metrics, confidence_threshold, is_active) VALUES (?, ?, ?, ?, ?, ?)',
      [b.version, b.backbone ?? null, JSON.stringify(b.classes), b.metrics ? JSON.stringify(b.metrics) : null,
       b.confidence_threshold ?? 0.6, b.activate ?? false]);
    return r.insertId;
  });
  await audit(req.user.id, 'model.create', 'model_version', id, { version: b.version });
  res.status(201).json({ model: await one('SELECT * FROM model_versions WHERE id = ?', [id]) });
}));

router.post('/models/:id/activate', asyncHandler(async (req, res) => {
  const m = await one('SELECT id FROM model_versions WHERE id = ?', [req.params.id]);
  if (!m) throw notFound('Model version not found');
  await transaction(async (conn) => {
    await conn.q('UPDATE model_versions SET is_active = FALSE');
    await conn.q('UPDATE model_versions SET is_active = TRUE WHERE id = ?', [m.id]);
  });
  await audit(req.user.id, 'model.activate', 'model_version', m.id);
  res.json({ message: 'Model activated' });
}));

// ======================= APP PAGES (About, Disclaimer...) =======================
router.get('/pages', asyncHandler(async (req, res) => {
  res.json({ pages: await query('SELECT * FROM app_pages ORDER BY slug') });
}));

router.put('/pages/:slug', validate(z.object({ title: z.string().trim().min(1).max(120), content: z.string().min(1).max(100000) })),
  asyncHandler(async (req, res) => {
    const slug = req.params.slug.toLowerCase();
    if (!/^[a-z0-9-]{1,40}$/.test(slug)) throw badRequest('Invalid page slug');
    await query(
      `INSERT INTO app_pages (slug, title, content, updated_by) VALUES (?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE title = VALUES(title), content = VALUES(content), updated_by = VALUES(updated_by)`,
      [slug, req.body.title, req.body.content, req.user.id]);
    await audit(req.user.id, 'page.update', 'app_page', null, { slug });
    res.json({ page: await one('SELECT * FROM app_pages WHERE slug = ?', [slug]) });
  }));

// ======================= AUDIT LOG =======================
router.get('/audit-logs', asyncHandler(async (req, res) => {
  const { limit, offset, page } = paginate(req.query, 200);
  const rows = await query(
    `SELECT a.*, u.full_name AS actor_name FROM audit_logs a LEFT JOIN users u ON u.id = a.actor_id
     ORDER BY a.created_at DESC, a.id DESC LIMIT ? OFFSET ?`, [limit, offset]);
  res.json({ page, limit, logs: rows.map((r) => ({ ...r, details: parseJson(r.details) })) });
}));

module.exports = router;
