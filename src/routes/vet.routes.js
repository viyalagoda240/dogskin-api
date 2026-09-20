const router = require('express').Router();
const { z } = require('zod');
const { query, one, transaction } = require('../db');
const { authenticate, requireRole, requireApprovedVet } = require('../middleware/auth');
const { validate } = require('../middleware/validate');
const { asyncHandler, paginate } = require('../utils/helpers');
const { badRequest, notFound, conflict } = require('../utils/httpError');
const { notify } = require('../utils/events');
const svc = require('../utils/scanService');

router.use(authenticate, requireRole('vet'));

// ---------- profile (works before approval, so a new vet can fill in details)
router.get('/profile', asyncHandler(async (req, res) => {
  res.json({ profile: await one('SELECT * FROM vet_profiles WHERE user_id = ?', [req.user.id]) });
}));

router.patch('/profile', validate(z.object({
  clinic_name: z.string().trim().max(150).nullable().optional(),
  clinic_address: z.string().trim().max(255).nullable().optional(),
  clinic_phone: z.string().trim().max(30).nullable().optional(),
  specialization: z.string().trim().max(120).nullable().optional(),
  bio: z.string().trim().max(2000).nullable().optional(),
  show_contact: z.boolean().optional(),
})), asyncHandler(async (req, res) => {
  const sets = [], params = [];
  for (const [k, v] of Object.entries(req.body)) { sets.push(`${k} = ?`); params.push(v); }
  if (sets.length) await query(`UPDATE vet_profiles SET ${sets.join(', ')} WHERE user_id = ?`, [...params, req.user.id]);
  res.json({ profile: await one('SELECT * FROM vet_profiles WHERE user_id = ?', [req.user.id]) });
}));

// everything below needs admin approval
router.use(requireApprovedVet);

async function getScan(id) {
  const scan = await one('SELECT * FROM scans WHERE id = ?', [id]);
  if (!scan || !scan.vet_review_requested) throw notFound('Case not found');
  return scan;
}

// ---------- GET /api/vet/stats  -> numbers for the dashboard
router.get('/stats', asyncHandler(async (req, res) => {
  const s = await one(
    `SELECT
       SUM(status = 'pending_review' AND assigned_vet_id IS NULL) AS waiting,
       SUM(status = 'in_review' AND assigned_vet_id = ?) AS my_in_review,
       SUM(status = 'more_images_requested' AND assigned_vet_id = ?) AS my_waiting_images,
       SUM(status IN ('pending_review','in_review','more_images_requested') AND is_uncertain) AS uncertain_open
     FROM scans WHERE vet_review_requested = TRUE`, [req.user.id, req.user.id]);
  const r = await one(
    `SELECT COUNT(*) AS total, SUM(decision = 'confirmed') AS confirmed, SUM(decision = 'corrected') AS corrected,
       SUM(created_at >= CURDATE()) AS today FROM vet_reviews WHERE vet_id = ?`, [req.user.id]);
  res.json({ queue: s, my_reviews: r });
}));

// ---------- GET /api/vet/queue?filter=open|mine|waiting_images|uncertain&page=
router.get('/queue', asyncHandler(async (req, res) => {
  const { limit, offset, page } = paginate(req.query);
  const where = [], params = [];
  switch (req.query.filter) {
    case 'mine': where.push("status IN ('in_review','more_images_requested') AND assigned_vet_id = ?"); params.push(req.user.id); break;
    case 'waiting_images': where.push("status = 'more_images_requested' AND assigned_vet_id = ?"); params.push(req.user.id); break;
    case 'uncertain': where.push('is_uncertain = TRUE AND (assigned_vet_id IS NULL OR assigned_vet_id = ?)'); params.push(req.user.id); break;
    default: where.push('(assigned_vet_id IS NULL OR assigned_vet_id = ?)'); params.push(req.user.id);
  }
  const rows = await query(
    `SELECT q.*, (SELECT image_url FROM scan_images WHERE scan_id = q.scan_id ORDER BY is_primary DESC, id LIMIT 1) AS thumbnail_url
     FROM v_vet_queue q WHERE ${where.join(' AND ')}
     ORDER BY q.created_at ASC LIMIT ? OFFSET ?`, [...params, limit, offset]);
  res.json({ page, limit, cases: rows });
}));

// ---------- GET /api/vet/scans/:id  -> full case incl. owner, dog, dog history
router.get('/scans/:id', asyncHandler(async (req, res) => {
  const scan = await getScan(req.params.id);
  res.json(await svc.getScanDetail(scan.id, { forVet: true }));
}));

// ---------- POST /api/vet/scans/:id/claim  -> lock the case so two vets don't review it at once
router.post('/scans/:id/claim', asyncHandler(async (req, res) => {
  const scan = await getScan(req.params.id);
  const r = await query(
    `UPDATE scans SET assigned_vet_id = ?, assigned_at = NOW(),
       status = IF(status = 'pending_review', 'in_review', status)
     WHERE id = ? AND (assigned_vet_id IS NULL OR assigned_vet_id = ?)
       AND status IN ('pending_review','in_review','more_images_requested')`,
    [req.user.id, scan.id, req.user.id]);
  if (!r.affectedRows) throw conflict('Another vet is already reviewing this case, or it is closed', 'ALREADY_CLAIMED');
  res.json(await svc.getScanDetail(scan.id, { forVet: true }));
}));

// ---------- POST /api/vet/scans/:id/release  -> give the case back to the queue
router.post('/scans/:id/release', asyncHandler(async (req, res) => {
  const r = await query(
    `UPDATE scans SET assigned_vet_id = NULL, assigned_at = NULL,
       status = IF(status = 'in_review', 'pending_review', status)
     WHERE id = ? AND assigned_vet_id = ?`, [req.params.id, req.user.id]);
  if (!r.affectedRows) throw badRequest('You are not assigned to this case', 'NOT_ASSIGNED');
  res.json({ message: 'Case returned to the queue' });
}));

// ---------- POST /api/vet/scans/:id/review
const reviewSchema = z.object({
  decision: z.enum(['confirmed', 'corrected', 'more_images_requested', 'visit_clinic']),
  corrected_disease_code: z.string().trim().max(40).optional(),
  affected_area_percent: z.number().min(0).max(100).optional(),
  severity_level: z.enum(['mild', 'moderate', 'severe']).optional(),
  urgency: z.enum(['routine', 'soon', 'urgent']).default('routine'),
  opinion: z.string().trim().min(5, 'Please write your opinion for the owner').max(5000),
  custom_instructions: z.string().trim().max(5000).optional(),
  withdraw_instruction_ids: z.array(z.number().int().positive()).max(50).optional(), // scan_instructions ids that are wrong
  image_request_message: z.string().trim().max(500).optional(),
}).superRefine((b, ctx) => {
  if (b.decision === 'corrected' && !b.corrected_disease_code) {
    ctx.addIssue({ code: 'custom', path: ['corrected_disease_code'], message: 'Required when decision is "corrected"' });
  }
  if (b.decision === 'more_images_requested' && !b.image_request_message) {
    ctx.addIssue({ code: 'custom', path: ['image_request_message'], message: 'Tell the owner which images you need' });
  }
});

const STATUS_AFTER = {
  confirmed: 'confirmed', corrected: 'corrected',
  more_images_requested: 'more_images_requested', visit_clinic: 'closed',
};

router.post('/scans/:id/review', validate(reviewSchema), asyncHandler(async (req, res) => {
  const b = req.body;
  const scan = await getScan(req.params.id);
  if (scan.assigned_vet_id && scan.assigned_vet_id !== req.user.id) {
    throw conflict('Another vet is reviewing this case', 'ALREADY_CLAIMED');
  }
  if (!['pending_review', 'in_review', 'more_images_requested', 'confirmed', 'corrected'].includes(scan.status)) {
    throw badRequest('This case is closed', 'CASE_CLOSED');
  }

  let corrected = null;
  if (b.decision === 'corrected') {
    corrected = await one('SELECT id, display_name FROM diseases WHERE code = ? AND is_active = TRUE', [b.corrected_disease_code]);
    if (!corrected) throw badRequest('Unknown disease code', 'UNKNOWN_DISEASE');
    if (corrected.id === scan.predicted_disease_id) throw badRequest('That is the same disease the app predicted — use "confirmed"');
  }

  await transaction(async (conn) => {
    const r = await conn.q(
      `INSERT INTO vet_reviews (scan_id, vet_id, decision, corrected_disease_id, affected_area_percent,
         severity_level, urgency, opinion, custom_instructions)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [scan.id, req.user.id, b.decision, corrected ? corrected.id : null, b.affected_area_percent ?? null,
       b.severity_level ?? null, b.urgency, b.opinion, b.custom_instructions ?? null]);
    const reviewId = r.insertId;

    // final disease + vet-measured severity
    const finalDiseaseId = corrected ? corrected.id
      : b.decision === 'confirmed' ? scan.predicted_disease_id : scan.final_disease_id;
    const sets = ['status = ?', 'assigned_vet_id = ?', 'final_disease_id = ?'];
    const params = [STATUS_AFTER[b.decision], req.user.id, finalDiseaseId];
    if (b.affected_area_percent !== undefined || b.severity_level) {
      sets.push('affected_area_percent = COALESCE(?, affected_area_percent)', 'severity_level = COALESCE(?, severity_level)',
        "severity_source = 'vet'");
      params.push(b.affected_area_percent ?? null, b.severity_level ?? null);
    }
    await conn.q(`UPDATE scans SET ${sets.join(', ')} WHERE id = ?`, [...params, scan.id]);

    // instructions
    if (b.withdraw_instruction_ids?.length) {
      await conn.q('UPDATE scan_instructions SET is_withdrawn = TRUE WHERE scan_id = ? AND id IN (?)', [scan.id, b.withdraw_instruction_ids]);
    }
    const severity = b.severity_level ?? scan.severity_level;
    if (b.decision === 'corrected') {
      // app advice was for the wrong disease -> withdraw it, give the right disease's advice (incl. vet-only)
      await conn.q("UPDATE scan_instructions SET is_withdrawn = TRUE WHERE scan_id = ? AND source = 'app'", [scan.id]);
      await svc.snapshotInstructions(conn, scan.id, corrected.id, severity, 'all');
    } else if (b.decision === 'confirmed') {
      const already = await conn.q(
        `SELECT COUNT(*) AS n FROM scan_instructions si JOIN instructions i ON i.id = si.instruction_id
         WHERE si.scan_id = ? AND i.requires_vet_confirmation = TRUE`, [scan.id]);
      if (!already[0].n) await svc.snapshotInstructions(conn, scan.id, scan.predicted_disease_id, severity, 'vet_only');
    }
    if (b.custom_instructions) {
      await conn.q(
        `INSERT INTO scan_instructions (scan_id, source, title_snapshot, content_snapshot)
         VALUES (?, 'vet', 'Instructions from your vet', ?)`, [scan.id, b.custom_instructions]);
    }
    if (b.decision === 'more_images_requested') {
      await conn.q('INSERT INTO image_requests (review_id, scan_id, message) VALUES (?, ?, ?)',
        [reviewId, scan.id, b.image_request_message]);
    }

    const titles = {
      confirmed: 'A vet confirmed your scan result',
      corrected: `A vet updated your result: ${corrected?.display_name}`,
      more_images_requested: 'The vet needs more photos',
      visit_clinic: 'The vet recommends a clinic visit',
    };
    await notify(scan.user_id, b.decision === 'more_images_requested' ? 'images_requested' : 'review_done',
      titles[b.decision], b.opinion.slice(0, 200), { scan_id: scan.id, urgency: b.urgency }, conn);
  });

  res.status(201).json(await svc.getScanDetail(scan.id, { forVet: true }));
}));

// ---------- GET /api/vet/reviews  -> my review history
router.get('/reviews', asyncHandler(async (req, res) => {
  const { limit, offset, page } = paginate(req.query);
  const rows = await query(
    `SELECT r.id, r.scan_id, r.decision, r.urgency, r.created_at, r.affected_area_percent,
       pd.display_name AS predicted_disease, cd.display_name AS corrected_disease, dg.name AS dog_name
     FROM vet_reviews r JOIN scans s ON s.id = r.scan_id
     LEFT JOIN diseases pd ON pd.id = s.predicted_disease_id
     LEFT JOIN diseases cd ON cd.id = r.corrected_disease_id
     LEFT JOIN dogs dg ON dg.id = s.dog_id
     WHERE r.vet_id = ? ORDER BY r.created_at DESC LIMIT ? OFFSET ?`, [req.user.id, limit, offset]);
  res.json({ page, limit, reviews: rows });
}));

// ---------- messages with the owner
router.get('/scans/:id/messages', asyncHandler(async (req, res) => {
  const scan = await getScan(req.params.id);
  if (!(await svc.canUseThread(req.user, scan))) throw badRequest('Claim the case to message the owner', 'NOT_ASSIGNED');
  res.json({ messages: await svc.listMessages(scan.id, req.user.id) });
}));

router.post('/scans/:id/messages', validate(z.object({ body: z.string().trim().min(1).max(2000) })), asyncHandler(async (req, res) => {
  const scan = await getScan(req.params.id);
  if (!(await svc.canUseThread(req.user, scan))) throw badRequest('Claim the case to message the owner', 'NOT_ASSIGNED');
  res.status(201).json({ message: await svc.postMessage(scan, req.user, req.body.body) });
}));

module.exports = router;
