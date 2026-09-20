const router = require('express').Router();
const { query, one } = require('../db');
const { authenticate } = require('../middleware/auth');
const { asyncHandler, parseJson } = require('../utils/helpers');
const { notFound } = require('../utils/httpError');

// ---------- GET /api/public/pages/:slug  -> About, Disclaimer, ... (no login needed)
router.get('/pages/:slug', asyncHandler(async (req, res) => {
  const page = await one('SELECT slug, title, content, updated_at FROM app_pages WHERE slug = ?', [req.params.slug]);
  if (!page) throw notFound('Page not found');
  res.json({ page });
}));

// ---------- GET /api/public/diseases  -> info cards in the app
router.get('/diseases', asyncHandler(async (req, res) => {
  res.json({ diseases: await query(
    'SELECT id, code, display_name, description, is_contagious, is_zoonotic FROM diseases WHERE is_active = TRUE ORDER BY display_name') });
}));

// ---------- GET /api/public/model  -> which model version + confidence threshold the app should use
router.get('/model', asyncHandler(async (req, res) => {
  const m = await one('SELECT version, backbone, classes, confidence_threshold, released_at FROM model_versions WHERE is_active = TRUE ORDER BY id DESC LIMIT 1');
  res.json({ model: m ? { ...m, classes: parseJson(m.classes, []) } : null });
}));

// ---------- GET /api/public/vets  (logged in) -> approved vets who allow owners to contact them
router.get('/vets', authenticate, asyncHandler(async (req, res) => {
  res.json({ vets: await query(
    `SELECT u.id, u.full_name, vp.clinic_name, vp.clinic_address, vp.clinic_phone, vp.specialization, vp.bio
     FROM vet_profiles vp JOIN users u ON u.id = vp.user_id
     WHERE vp.is_approved = TRUE AND vp.show_contact = TRUE AND u.status = 'active'
     ORDER BY u.full_name`) });
}));

module.exports = router;
