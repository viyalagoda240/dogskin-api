const crypto = require('crypto');
const { codes: cfg } = require('../config');
const { query, one } = require('../db');
const { badRequest, tooMany } = require('./httpError');

const hmac = (code) => crypto.createHmac('sha256', cfg.secret).update(String(code)).digest('hex');

/** Create a 6-digit one-time code for a user. Returns the plain code (to email it). */
async function createCode(userId, purpose) {
  const last = await one(
    `SELECT TIMESTAMPDIFF(SECOND, created_at, NOW()) AS age FROM auth_codes
     WHERE user_id = ? AND purpose = ? ORDER BY id DESC LIMIT 1`,
    [userId, purpose]
  );
  if (last && last.age < cfg.resendCooldownSeconds) {
    throw tooMany(`Please wait ${cfg.resendCooldownSeconds - last.age}s before requesting a new code`, 'CODE_COOLDOWN');
  }
  // invalidate older unused codes
  await query('UPDATE auth_codes SET used_at = NOW() WHERE user_id = ? AND purpose = ? AND used_at IS NULL', [userId, purpose]);

  const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
  await query(
    `INSERT INTO auth_codes (user_id, purpose, code_hash, expires_at)
     VALUES (?, ?, ?, DATE_ADD(NOW(), INTERVAL ? MINUTE))`,
    [userId, purpose, hmac(code), cfg.ttlMinutes]
  );
  return code;
}

/** Check a code; marks it used on success. Throws a 400 on failure. */
async function consumeCode(userId, purpose, code) {
  const row = await one(
    `SELECT id, code_hash, attempts, expires_at > NOW() AS valid FROM auth_codes
     WHERE user_id = ? AND purpose = ? AND used_at IS NULL ORDER BY id DESC LIMIT 1`,
    [userId, purpose]
  );
  if (!row || !row.valid) throw badRequest('Code is invalid or expired. Request a new one.', 'CODE_INVALID');
  if (row.attempts >= cfg.maxAttempts) throw badRequest('Too many wrong attempts. Request a new code.', 'CODE_LOCKED');

  const a = Buffer.from(hmac(code)), b = Buffer.from(row.code_hash);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    await query('UPDATE auth_codes SET attempts = attempts + 1 WHERE id = ?', [row.id]);
    throw badRequest('Wrong code', 'CODE_WRONG');
  }
  await query('UPDATE auth_codes SET used_at = NOW() WHERE id = ?', [row.id]);
}

module.exports = { createCode, consumeCode };
