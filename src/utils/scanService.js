const { query, one } = require('../db');
const { parseJson } = require('./helpers');
const { notify } = require('./events');

/**
 * Copy the matching care instructions into scan_instructions (a snapshot of what the owner saw).
 * mode: 'app'      -> only instructions that do NOT need vet confirmation (right after the scan)
 *       'vet_only' -> only instructions that DO need vet confirmation (after a vet confirms)
 *       'all'      -> everything (after a vet corrects the disease)
 */
async function snapshotInstructions(conn, scanId, diseaseId, severity, mode = 'app') {
  if (!diseaseId) return;
  const filter = mode === 'app' ? 'AND requires_vet_confirmation = FALSE'
    : mode === 'vet_only' ? 'AND requires_vet_confirmation = TRUE' : '';
  const rows = await conn.q(
    `SELECT id, title, content FROM instructions
     WHERE disease_id = ? AND is_active = TRUE AND (severity_level IS NULL OR severity_level = ?) ${filter}
     ORDER BY sort_order, id`, [diseaseId, severity || null]);
  for (const r of rows) {
    await conn.q(
      `INSERT INTO scan_instructions (scan_id, instruction_id, source, title_snapshot, content_snapshot)
       VALUES (?, ?, 'app', ?, ?)`, [scanId, r.id, r.title, r.content]);
  }
}

/** Everything about one scan, for the owner app and the vet portal. */
async function getScanDetail(scanId, { forVet = false } = {}) {
  const scan = await one(
    `SELECT s.*, pd.code AS predicted_code, pd.display_name AS predicted_disease,
       pd.is_contagious, pd.is_zoonotic,
       fd.code AS final_code, fd.display_name AS final_disease,
       mv.version AS model_version,
       av.full_name AS assigned_vet_name
     FROM scans s
     LEFT JOIN diseases pd ON pd.id = s.predicted_disease_id
     LEFT JOIN diseases fd ON fd.id = s.final_disease_id
     LEFT JOIN model_versions mv ON mv.id = s.model_version_id
     LEFT JOIN users av ON av.id = s.assigned_vet_id
     WHERE s.id = ?`, [scanId]);
  if (!scan) return null;
  scan.top_predictions = parseJson(scan.top_predictions, []);

  const [images, instructions, reviews, imageRequests, dog] = await Promise.all([
    query('SELECT id, image_url, is_primary, image_request_id, uploaded_at FROM scan_images WHERE scan_id = ? ORDER BY is_primary DESC, id', [scanId]),
    query(
      `SELECT id, instruction_id, source, title_snapshot AS title, content_snapshot AS content, is_withdrawn, shown_at
       FROM scan_instructions WHERE scan_id = ? ORDER BY is_withdrawn, source DESC, id`, [scanId]),
    query(
      `SELECT r.id, r.decision, r.affected_area_percent, r.severity_level, r.urgency, r.opinion,
         r.custom_instructions, r.created_at, cd.display_name AS corrected_disease,
         u.id AS vet_id, u.full_name AS vet_name,
         IF(vp.show_contact, vp.clinic_name, NULL) AS clinic_name,
         IF(vp.show_contact, vp.clinic_phone, NULL) AS clinic_phone,
         IF(vp.show_contact, vp.clinic_address, NULL) AS clinic_address
       FROM vet_reviews r JOIN users u ON u.id = r.vet_id
       LEFT JOIN vet_profiles vp ON vp.user_id = r.vet_id
       LEFT JOIN diseases cd ON cd.id = r.corrected_disease_id
       WHERE r.scan_id = ? ORDER BY r.created_at, r.id`, [scanId]),
    query('SELECT id, review_id, message, status, created_at, fulfilled_at FROM image_requests WHERE scan_id = ? ORDER BY id', [scanId]),
    scan.dog_id ? one('SELECT * FROM dogs WHERE id = ?', [scan.dog_id]) : null,
  ]);

  const result = { scan, dog, images, instructions, reviews, image_requests: imageRequests };

  if (forVet) {
    result.owner = await one('SELECT id, full_name, email, phone FROM users WHERE id = ?', [scan.user_id]);
    result.dog_history = scan.dog_id ? await query(
      `SELECT s.id AS scan_id, s.created_at, s.status, s.affected_area_percent, s.severity_level,
         COALESCE(fd.display_name, pd.display_name) AS disease,
         (SELECT image_url FROM scan_images WHERE scan_id = s.id ORDER BY is_primary DESC, id LIMIT 1) AS thumbnail_url
       FROM scans s LEFT JOIN diseases pd ON pd.id = s.predicted_disease_id
       LEFT JOIN diseases fd ON fd.id = s.final_disease_id
       WHERE s.dog_id = ? AND s.id <> ? ORDER BY s.created_at DESC`, [scan.dog_id, scanId]) : [];
  }
  return result;
}

/** Can this user read/write the message thread of this scan? */
async function canUseThread(user, scan) {
  if (user.role === 'owner') return scan.user_id === user.id;
  if (user.role === 'admin') return true;
  if (user.role === 'vet' && user.vet_approved) {
    if (scan.assigned_vet_id === user.id) return true;
    return !!(await one('SELECT 1 AS ok FROM vet_reviews WHERE scan_id = ? AND vet_id = ? LIMIT 1', [scan.id, user.id]));
  }
  return false;
}

async function listMessages(scanId, viewerId) {
  const rows = await query(
    `SELECT m.id, m.body, m.created_at, m.read_at, m.sender_id, u.full_name AS sender_name, u.role AS sender_role
     FROM messages m JOIN users u ON u.id = m.sender_id WHERE m.scan_id = ? ORDER BY m.created_at, m.id`, [scanId]);
  await query('UPDATE messages SET read_at = NOW() WHERE scan_id = ? AND sender_id <> ? AND read_at IS NULL', [scanId, viewerId]);
  return rows;
}

async function postMessage(scan, sender, body) {
  const r = await query('INSERT INTO messages (scan_id, sender_id, body) VALUES (?, ?, ?)', [scan.id, sender.id, body]);
  // notify the other side
  const recipients = new Set();
  if (sender.id !== scan.user_id) recipients.add(scan.user_id);
  if (sender.role === 'owner') {
    if (scan.assigned_vet_id) recipients.add(scan.assigned_vet_id);
    const vets = await query('SELECT DISTINCT vet_id FROM vet_reviews WHERE scan_id = ?', [scan.id]);
    vets.forEach((v) => recipients.add(v.vet_id));
  }
  for (const uid of recipients) {
    await notify(uid, 'new_message', `New message from ${sender.full_name}`, body.slice(0, 200), { scan_id: scan.id });
  }
  return one('SELECT id, body, created_at, sender_id FROM messages WHERE id = ?', [r.insertId]);
}

module.exports = { snapshotInstructions, getScanDetail, canUseThread, listMessages, postMessage };
