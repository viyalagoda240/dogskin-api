const jwt = require('jsonwebtoken');
const { jwt: jwtCfg } = require('../config');
const { one } = require('../db');
const { unauthorized, forbidden } = require('../utils/httpError');

/** Requires a valid access token. Loads the user into req.user. */
async function authenticate(req, res, next) {
  try {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : null;
    if (!token) throw unauthorized();

    let payload;
    try {
      payload = jwt.verify(token, jwtCfg.accessSecret);
    } catch (e) {
      throw unauthorized(e.name === 'TokenExpiredError' ? 'Access token expired' : 'Invalid token',
        e.name === 'TokenExpiredError' ? 'TOKEN_EXPIRED' : 'TOKEN_INVALID');
    }

    const user = await one(
      `SELECT u.*, vp.is_approved AS vet_approved
       FROM users u LEFT JOIN vet_profiles vp ON vp.user_id = u.id WHERE u.id = ?`,
      [payload.sub]
    );
    if (!user || user.status === 'deleted') throw unauthorized('Account not found');
    if (user.status === 'suspended') throw forbidden('Account suspended', 'ACCOUNT_SUSPENDED');
    if (!user.email_verified_at) throw forbidden('Email not verified', 'EMAIL_NOT_VERIFIED');

    req.user = user;
    next();
  } catch (err) {
    next(err);
  }
}

/** Allow only the given roles, e.g. requireRole('vet', 'admin'). */
const requireRole = (...roles) => (req, res, next) =>
  roles.includes(req.user.role) ? next() : next(forbidden('Your role cannot do this', 'WRONG_ROLE'));

/** Vets must be approved by an admin before they can review cases. */
const requireApprovedVet = (req, res, next) =>
  req.user.role === 'vet' && req.user.vet_approved
    ? next()
    : next(forbidden('Your vet account is waiting for admin approval', 'VET_NOT_APPROVED'));

module.exports = { authenticate, requireRole, requireApprovedVet };
