const router = require('express').Router();
const { query, one } = require('../db');
const { authenticate } = require('../middleware/auth');
const { asyncHandler, paginate, parseJson } = require('../utils/helpers');

router.use(authenticate);

// ---------- GET /api/notifications?unread=true
router.get('/', asyncHandler(async (req, res) => {
  const { limit, offset, page } = paginate(req.query);
  const unreadOnly = req.query.unread === 'true' ? 'AND read_at IS NULL' : '';
  const rows = await query(
    `SELECT * FROM notifications WHERE user_id = ? ${unreadOnly} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
    [req.user.id, limit, offset]);
  const unread = await one('SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND read_at IS NULL', [req.user.id]);
  res.json({ page, limit, unread: unread.n, notifications: rows.map((n) => ({ ...n, data: parseJson(n.data) })) });
}));

router.post('/:id/read', asyncHandler(async (req, res) => {
  await query('UPDATE notifications SET read_at = NOW() WHERE id = ? AND user_id = ? AND read_at IS NULL', [req.params.id, req.user.id]);
  res.json({ message: 'ok' });
}));

router.post('/read-all', asyncHandler(async (req, res) => {
  await query('UPDATE notifications SET read_at = NOW() WHERE user_id = ? AND read_at IS NULL', [req.user.id]);
  res.json({ message: 'ok' });
}));

module.exports = router;
