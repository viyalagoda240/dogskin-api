const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { jwt: jwtCfg } = require('../config');
const { query } = require('../db');

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

function signAccessToken(user) {
  return jwt.sign({ sub: user.id, role: user.role }, jwtCfg.accessSecret, { expiresIn: jwtCfg.accessTtl });
}

async function createRefreshToken(userId, deviceInfo = null) {
  const token = crypto.randomBytes(48).toString('hex');
  await query(
    `INSERT INTO refresh_tokens (user_id, token_hash, device_info, expires_at)
     VALUES (?, ?, ?, DATE_ADD(NOW(), INTERVAL ? DAY))`,
    [userId, sha256(token), deviceInfo ? String(deviceInfo).slice(0, 255) : null, jwtCfg.refreshDays]
  );
  return token;
}

async function issueTokens(user, deviceInfo) {
  return {
    access_token: signAccessToken(user),
    refresh_token: await createRefreshToken(user.id, deviceInfo),
    token_type: 'Bearer',
    expires_in: jwtCfg.accessTtl,
  };
}

async function revokeAllRefreshTokens(userId) {
  await query('UPDATE refresh_tokens SET revoked_at = NOW() WHERE user_id = ? AND revoked_at IS NULL', [userId]);
}

module.exports = { sha256, signAccessToken, createRefreshToken, issueTokens, revokeAllRefreshTokens };
