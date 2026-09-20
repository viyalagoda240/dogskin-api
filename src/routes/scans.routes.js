const router = require('express').Router();
const { z } = require('zod');
const { query, one, transaction } = require('../db');
const { authenticate, requireRole } = require('../middleware/auth');
const { validate } = require('../middleware/validate');
const { imageUpload, fileUrl, removeFile } = require('../middleware/upload');
const { asyncHandler, paginate } = require('../utils/helpers');
const { badRequest, notFound } = require('../utils/httpError');
const { notify } = require('../utils/events');
const svc = require('../utils/scanService');

const upload = imageUpload('scans');
router.use(authenticate, requireRole('owner'));

const blank = (v) => (v === '' || v === 'null' ? undefined : v);
const bool = (v) => (v === undefined || v === '' ? undefined : v === true || v === 'true' || v === '1');

const createSchema = z.object({
  dog_id: z.preprocess(blank, z.coerce.number().int().positive().optional()),
  predicted_code: z.string().trim().min(1).max(40),                 // label from the on-device model
  confidence: z.coerce.number().min(0).max(1),
  top_predictions: z.preprocess((v) => { try { return typeof v === 'string' ? JSON.parse(v) : v; } catch { return v; } },
    z.array(z.object({ code: z.string().max(40), p: z.number().min(0).max(1) })).max(10).optional()),
  model_version: z.preprocess(blank, z.string().trim().max(40).optional()),
  body_area: z.preprocess(blank, z.string().trim().max(80).optional()),
  owner_notes: z.preprocess(blank, z.string().trim().max(2000).optional()),
  affected_area_percent: z.preprocess(blank, z.coerce.number().min(0).max(100).optional()), // owner's rough estimate
  severity_level: z.preprocess(blank, z.enum(['mild', 'moderate', 'severe']).optional()),
  vet_review_requested: z.preprocess(bool, z.boolean().default(true)),
});

async function getOwnScan(userId, scanId) {
  const scan = await one('SELECT * FROM scans WHERE id = ? AND user_id = ?', [scanId, userId]);
  if (!scan) throw notFound('Scan not found');
  return scan;
}

// ---------- POST /api/scans  (multipart: "images" 1-5 files + fields). dog_id optional = quick scan.
router.post('/', upload.array('images', 5), validate(createSchema), asyncHandler(async (req, res) => {
  const files = req.files || [];
  try {
    if (!files.length) throw badRequest('At least one image is required', 'IMAGE_REQUIRED');
    const b = req.body;

    if (b.dog_id) {
      const dog = await one('SELECT id FROM dogs WHERE id = ? AND owner_id = ? AND deleted_at IS NULL', [b.dog_id, req.user.id]);
      if (!dog) throw badRequest('Dog not found', 'DOG_NOT_FOUND');
    }
    const disease = await one('SELECT id, code FROM diseases WHERE code = ? AND is_active = TRUE', [b.predicted_code]);
    if (!disease) throw badRequest(`Unknown disease code "${b.predicted_code}"`, 'UNKNOWN_DISEASE');

    const model = b.model_version
      ? await one('SELECT id, confidence_threshold FROM model_versions WHERE version = ?', [b.model_version])
      : await one('SELECT id, confidence_threshold FROM model_versions WHERE is_active = TRUE ORDER BY id DESC LIMIT 1');
    const threshold = model ? model.confidence_threshold : 0.6;
    const isHealthy = disease.code === 'healthy';

    const scanId = await transaction(async (conn) => {
      const r = await conn.q(
        `INSERT INTO scans (user_id, dog_id, model_version_id, predicted_disease_id, confidence, top_predictions,
           is_uncertain, affected_area_percent, severity_level, severity_source, body_area, owner_notes,
           vet_review_requested, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [req.user.id, b.dog_id ?? null, model ? model.id : null, disease.id, b.confidence,
         b.top_predictions ? JSON.stringify(b.top_predictions) : null, b.confidence < threshold,
         isHealthy ? 0 : (b.affected_area_percent ?? null), b.severity_level ?? null,
         b.affected_area_percent !== undefined || b.severity_level ? 'owner' : null,
         b.body_area ?? null, b.owner_notes ?? null, b.vet_review_requested,
         b.vet_review_requested ? 'pending_review' : 'closed']);
      const id = r.insertId;
      for (let i = 0; i < files.length; i++) {
        await conn.q('INSERT INTO scan_images (scan_id, image_url, is_primary) VALUES (?, ?, ?)',
          [id, fileUrl('scans', files[i]), i === 0]);
      }
      await svc.snapshotInstructions(conn, id, disease.id, b.severity_level, 'app');
      return id;
    });

    res.status(201).json(await svc.getScanDetail(scanId));
  } catch (err) {
    files.forEach((f) => removeFile(fileUrl('scans', f))); // don't keep orphan files
    throw err;
  }
}));

// ---------- GET /api/scans?dog_id=&status=&quick=true&page=&limit=
router.get('/', asyncHandler(async (req, res) => {
  const { limit, offset, page } = paginate(req.query);
  const where = ['s.user_id = ?'], params = [req.user.id];
  if (req.query.dog_id) { where.push('s.dog_id = ?'); params.push(req.query.dog_id); }
  if (req.query.quick === 'true') where.push('s.dog_id IS NULL');
  if (req.query.status) { where.push('s.status = ?'); params.push(req.query.status); }

  const scans = await query(
    `SELECT s.id, s.dog_id, dg.name AS dog_name, s.created_at, s.status, s.confidence, s.is_uncertain,
       s.affected_area_percent, s.severity_level,
       COALESCE(fd.display_name, pd.display_name) AS disease, pd.code AS predicted_code, fd.code AS final_code,
       (SELECT image_url FROM scan_images WHERE scan_id = s.id ORDER BY is_primary DESC, id LIMIT 1) AS thumbnail_url,
       (SELECT COUNT(*) FROM image_requests ir WHERE ir.scan_id = s.id AND ir.status = 'open') AS open_image_requests
     FROM scans s LEFT JOIN dogs dg ON dg.id = s.dog_id
     LEFT JOIN diseases pd ON pd.id = s.predicted_disease_id
     LEFT JOIN diseases fd ON fd.id = s.final_disease_id
     WHERE ${where.join(' AND ')} ORDER BY s.created_at DESC, s.id DESC LIMIT ? OFFSET ?`,
    [...params, limit, offset]);
  res.json({ page, limit, scans });
}));

// ---------- GET /api/scans/:id  -> full report: images, instructions, vet reviews, image requests
router.get('/:id', asyncHandler(async (req, res) => {
  const scan = await getOwnScan(req.user.id, req.params.id);
  res.json(await svc.getScanDetail(scan.id));
}));

// ---------- PATCH /api/scans/:id  { dog_id?, body_area?, owner_notes? }  (e.g. save a quick scan to a dog)
router.patch('/:id', validate(z.object({
  dog_id: z.number().int().positive().nullable().optional(),
  body_area: z.string().trim().max(80).nullable().optional(),
  owner_notes: z.string().trim().max(2000).nullable().optional(),
})), asyncHandler(async (req, res) => {
  const scan = await getOwnScan(req.user.id, req.params.id);
  const b = req.body;
  if (b.dog_id) {
    const dog = await one('SELECT id FROM dogs WHERE id = ? AND owner_id = ? AND deleted_at IS NULL', [b.dog_id, req.user.id]);
    if (!dog) throw badRequest('Dog not found', 'DOG_NOT_FOUND');
  }
  const sets = [], params = [];
  for (const f of ['dog_id', 'body_area', 'owner_notes']) {
    if (b[f] !== undefined) { sets.push(`${f} = ?`); params.push(b[f]); }
  }
  if (sets.length) await query(`UPDATE scans SET ${sets.join(', ')} WHERE id = ?`, [...params, scan.id]);
  res.json(await svc.getScanDetail(scan.id));
}));

// ---------- DELETE /api/scans/:id
router.delete('/:id', asyncHandler(async (req, res) => {
  const scan = await getOwnScan(req.user.id, req.params.id);
  const imgs = await query('SELECT image_url FROM scan_images WHERE scan_id = ?', [scan.id]);
  await query('DELETE FROM scans WHERE id = ?', [scan.id]);
  imgs.forEach((i) => removeFile(i.image_url));
  res.json({ message: 'Scan deleted' });
}));

// ---------- POST /api/scans/:id/request-review  -> send a scan to the vet queue later
router.post('/:id/request-review', asyncHandler(async (req, res) => {
  const scan = await getOwnScan(req.user.id, req.params.id);
  if (scan.vet_review_requested && scan.status !== 'closed') throw badRequest('Already waiting for a vet', 'ALREADY_REQUESTED');
  await query(`UPDATE scans SET vet_review_requested = TRUE, status = 'pending_review', assigned_vet_id = NULL WHERE id = ?`, [scan.id]);
  res.json(await svc.getScanDetail(scan.id));
}));

// ---------- POST /api/scans/:id/images  (multipart "images" + optional image_request_id) -> answer a vet's request
router.post('/:id/images', upload.array('images', 5), validate(z.object({
  image_request_id: z.preprocess(blank, z.coerce.number().int().positive().optional()),
})), asyncHandler(async (req, res) => {
  const files = req.files || [];
  try {
    if (!files.length) throw badRequest('At least one image is required', 'IMAGE_REQUIRED');
    const scan = await getOwnScan(req.user.id, req.params.id);
    const reqId = req.body.image_request_id;
    if (reqId) {
      const ir = await one("SELECT id FROM image_requests WHERE id = ? AND scan_id = ? AND status = 'open'", [reqId, scan.id]);
      if (!ir) throw badRequest('Image request not found or already answered', 'REQUEST_NOT_OPEN');
    }

    await transaction(async (conn) => {
      for (const f of files) {
        await conn.q('INSERT INTO scan_images (scan_id, image_url, image_request_id) VALUES (?, ?, ?)',
          [scan.id, fileUrl('scans', f), reqId ?? null]);
      }
      if (reqId) await conn.q("UPDATE image_requests SET status = 'fulfilled', fulfilled_at = NOW() WHERE id = ?", [reqId]);
      const open = await conn.q("SELECT COUNT(*) AS n FROM image_requests WHERE scan_id = ? AND status = 'open'", [scan.id]);
      if (scan.status === 'more_images_requested' && open[0].n === 0) {
        // back to the same vet if one was assigned
        await conn.q('UPDATE scans SET status = ? WHERE id = ?', [scan.assigned_vet_id ? 'in_review' : 'pending_review', scan.id]);
      }
      if (scan.assigned_vet_id) {
        await notify(scan.assigned_vet_id, 'scan_to_review', 'New images uploaded',
          `The owner added ${files.length} image(s) to case #${scan.id}`, { scan_id: scan.id }, conn);
      }
    });
    res.status(201).json(await svc.getScanDetail(scan.id));
  } catch (err) {
    files.forEach((f) => removeFile(fileUrl('scans', f)));
    throw err;
  }
}));

// ---------- GET/POST /api/scans/:id/messages  -> chat with the vet about this scan
router.get('/:id/messages', asyncHandler(async (req, res) => {
  const scan = await getOwnScan(req.user.id, req.params.id);
  res.json({ messages: await svc.listMessages(scan.id, req.user.id) });
}));

router.post('/:id/messages', validate(z.object({ body: z.string().trim().min(1).max(2000) })), asyncHandler(async (req, res) => {
  const scan = await getOwnScan(req.user.id, req.params.id);
  res.status(201).json({ message: await svc.postMessage(scan, req.user, req.body.body) });
}));

module.exports = router;
