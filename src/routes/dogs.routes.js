const router = require('express').Router();
const { z } = require('zod');
const { query, one } = require('../db');
const { authenticate, requireRole } = require('../middleware/auth');
const { validate } = require('../middleware/validate');
const { imageUpload, fileUrl, removeFile } = require('../middleware/upload');
const { asyncHandler } = require('../utils/helpers');
const { notFound } = require('../utils/httpError');

const upload = imageUpload('dogs');
router.use(authenticate, requireRole('owner'));

// multipart/form-data sends everything as text: turn '' into undefined, 'true' into true, etc.
const blank = (v) => (v === '' || v === 'null' ? null : v);
const optStr = (max) => z.preprocess(blank, z.string().trim().max(max).nullable().optional());

const dogSchema = z.object({
  name: z.string().trim().min(1).max(80),
  breed: optStr(80),
  sex: z.preprocess(blank, z.enum(['male', 'female', 'unknown']).nullable().optional()),
  is_neutered: z.preprocess((v) => (blank(v) === null ? null : v === true || v === 'true' || v === '1'),
    z.boolean().nullable().optional()),
  date_of_birth: z.preprocess(blank, z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD').nullable().optional()),
  weight_kg: z.preprocess(blank, z.coerce.number().min(0.1).max(150).nullable().optional()),
  coat_color: optStr(60),
  notes: optStr(2000),
});
const FIELDS = ['name', 'breed', 'sex', 'is_neutered', 'date_of_birth', 'weight_kg', 'coat_color', 'notes'];

async function getOwnDog(userId, dogId) {
  const dog = await one('SELECT * FROM dogs WHERE id = ? AND owner_id = ? AND deleted_at IS NULL', [dogId, userId]);
  if (!dog) throw notFound('Dog not found');
  return dog;
}

// ---------- GET /api/dogs  -> my dogs + latest scan summary
router.get('/', asyncHandler(async (req, res) => {
  const dogs = await query(
    `SELECT d.*,
       (SELECT COUNT(*) FROM scans s WHERE s.dog_id = d.id) AS scan_count,
       ls.id AS last_scan_id, ls.created_at AS last_scan_at, ls.status AS last_scan_status,
       ls.affected_area_percent AS last_affected_area_percent,
       COALESCE(fd.display_name, pd.display_name) AS last_disease
     FROM dogs d
     LEFT JOIN scans ls ON ls.id = (SELECT id FROM scans WHERE dog_id = d.id ORDER BY created_at DESC, id DESC LIMIT 1)
     LEFT JOIN diseases pd ON pd.id = ls.predicted_disease_id
     LEFT JOIN diseases fd ON fd.id = ls.final_disease_id
     WHERE d.owner_id = ? AND d.deleted_at IS NULL
     ORDER BY d.name`, [req.user.id]);
  res.json({ dogs });
}));

// ---------- POST /api/dogs  (multipart: fields + optional "photo")
router.post('/', upload.single('photo'), validate(dogSchema), asyncHandler(async (req, res) => {
  const b = req.body;
  const r = await query(
    `INSERT INTO dogs (owner_id, name, breed, sex, is_neutered, date_of_birth, weight_kg, coat_color, notes, photo_url)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [req.user.id, b.name, b.breed ?? null, b.sex ?? 'unknown', b.is_neutered ?? null, b.date_of_birth ?? null,
     b.weight_kg ?? null, b.coat_color ?? null, b.notes ?? null, req.file ? fileUrl('dogs', req.file) : null]);
  res.status(201).json({ dog: await getOwnDog(req.user.id, r.insertId) });
}));

// ---------- GET /api/dogs/:id
router.get('/:id', asyncHandler(async (req, res) => {
  res.json({ dog: await getOwnDog(req.user.id, req.params.id) });
}));

// ---------- PATCH /api/dogs/:id  (multipart; only sent fields change; "remove_photo=true" deletes the photo)
router.patch('/:id', upload.single('photo'), validate(dogSchema.partial().extend({
  remove_photo: z.preprocess((v) => v === true || v === 'true', z.boolean().optional()),
})), asyncHandler(async (req, res) => {
  const dog = await getOwnDog(req.user.id, req.params.id);
  const sets = [], params = [];
  for (const f of FIELDS) {
    if (req.body[f] !== undefined) { sets.push(`${f} = ?`); params.push(req.body[f]); }
  }
  if (req.file || req.body.remove_photo) {
    sets.push('photo_url = ?');
    params.push(req.file ? fileUrl('dogs', req.file) : null);
    removeFile(dog.photo_url);
  }
  if (sets.length) await query(`UPDATE dogs SET ${sets.join(', ')} WHERE id = ?`, [...params, dog.id]);
  res.json({ dog: await getOwnDog(req.user.id, dog.id) });
}));

// ---------- DELETE /api/dogs/:id  -> soft delete (history kept); ?delete_history=true removes its scans too
router.delete('/:id', asyncHandler(async (req, res) => {
  const dog = await getOwnDog(req.user.id, req.params.id);
  if (req.query.delete_history === 'true') {
    const imgs = await query(
      'SELECT si.image_url FROM scan_images si JOIN scans s ON s.id = si.scan_id WHERE s.dog_id = ?', [dog.id]);
    await query('DELETE FROM scans WHERE dog_id = ?', [dog.id]);
    imgs.forEach((i) => removeFile(i.image_url));
  }
  await query('UPDATE dogs SET deleted_at = NOW() WHERE id = ?', [dog.id]);
  res.json({ message: 'Dog profile deleted' });
}));

// ---------- GET /api/dogs/:id/timeline  -> health record for the progress chart
router.get('/:id/timeline', asyncHandler(async (req, res) => {
  const dog = await getOwnDog(req.user.id, req.params.id);
  const records = await query(
    `SELECT s.id AS scan_id, s.created_at, s.status, s.confidence, s.is_uncertain,
       s.affected_area_percent, s.severity_level, s.severity_source, s.body_area,
       pd.code AS predicted_code, pd.display_name AS predicted_disease,
       fd.code AS final_code, fd.display_name AS final_disease,
       (SELECT image_url FROM scan_images WHERE scan_id = s.id ORDER BY is_primary DESC, id LIMIT 1) AS thumbnail_url
     FROM scans s
     LEFT JOIN diseases pd ON pd.id = s.predicted_disease_id
     LEFT JOIN diseases fd ON fd.id = s.final_disease_id
     WHERE s.dog_id = ? ORDER BY s.created_at ASC, s.id ASC`, [dog.id]);
  res.json({ dog, records });
}));

module.exports = router;
