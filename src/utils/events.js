const { query } = require('../db');

/** In-app notification (the mobile app / web portal polls /api/notifications). */
async function notify(userId, type, title, body = null, data = null, conn = null) {
  const q = conn ? conn.q.bind(conn) : query;
  await q(
    'INSERT INTO notifications (user_id, type, title, body, data) VALUES (?, ?, ?, ?, ?)',
    [userId, type, title, body, data ? JSON.stringify(data) : null]
  );
}

/** Admin audit trail. */
async function audit(actorId, action, entityType, entityId = null, details = null) {
  await query(
    'INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, details) VALUES (?, ?, ?, ?, ?)',
    [actorId, action, entityType, entityId, details ? JSON.stringify(details) : null]
  );
}

module.exports = { notify, audit };
