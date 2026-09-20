const router = require('express').Router();
const bcrypt = require('bcryptjs');
const { z } = require('zod');
const rateLimit = require('express-rate-limit');
const { query, one, transaction } = require('../db');
const { validate } = require('../middleware/validate');
const { authenticate } = require('../middleware/auth');
const { asyncHandler, publicUser } = require('../utils/helpers');
const { badRequest, unauthorized, forbidden } = require('../utils/httpError');
const { createCode, consumeCode } = require('../utils/codes');
const { sendCode } = require('../utils/mailer');
const { sha256, issueTokens, revokeAllRefreshTokens } = require('../utils/tokens');

// max 20 auth requests / 15 min / IP (login, register, codes)
const limiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 20, standardHeaders: true, legacyHeaders: false });

const email = z.string().trim().toLowerCase().email().max(190);
const password = z.string().min(8, 'Password must be at least 8 characters').max(72)
  .regex(/[A-Za-z]/, 'Password needs a letter').regex(/[0-9]/, 'Password needs a number');
const code = z.string().trim().regex(/^\d{6}$/, 'Code must be 6 digits');

const registerSchema = z.object({
  full_name: z.string().trim().min(2).max(120),
  email,
  password,
  phone: z.string().trim().max(30).optional(),
});

const vetRegisterSchema = registerSchema.extend({
  license_no: z.string().trim().min(3).max(60),
  clinic_name: z.string().trim().max(150).optional(),
  clinic_address: z.string().trim().max(255).optional(),
  clinic_phone: z.string().trim().max(30).optional(),
  specialization: z.string().trim().max(120).optional(),
});

async function loadUserByEmail(addr) {
  return one(
    `SELECT u.*, vp.is_approved AS vet_approved FROM users u
     LEFT JOIN vet_profiles vp ON vp.user_id = u.id WHERE u.email = ?`, [addr]);
}

function authResponse(user, tokens) {
  return {
    user: { ...publicUser(user), vet_approved: user.role === 'vet' ? !!user.vet_approved : undefined },
    ...tokens,
  };
}

/** Create an unverified account, or re-send the code if the same email registered but never verified. */
async function register(data, role, vetData = null) {
  const existing = await one('SELECT id, email_verified_at FROM users WHERE email = ?', [data.email]);
  if (existing && existing.email_verified_at) throw badRequest('An account with this email already exists', 'EMAIL_TAKEN');

  const hash = await bcrypt.hash(data.password, 12);
  const userId = await transaction(async (conn) => {
    let id;
    if (existing) {
      id = existing.id;
      await conn.q('UPDATE users SET full_name = ?, password_hash = ?, phone = ?, role = ? WHERE id = ?',
        [data.full_name, hash, data.phone || null, role, id]);
    } else {
      const r = await conn.q('INSERT INTO users (role, full_name, email, password_hash, phone) VALUES (?, ?, ?, ?, ?)',
        [role, data.full_name, data.email, hash, data.phone || null]);
      id = r.insertId;
    }
    if (vetData) {
      await conn.q(
        `INSERT INTO vet_profiles (user_id, license_no, clinic_name, clinic_address, clinic_phone, specialization)
         VALUES (?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE license_no = VALUES(license_no), clinic_name = VALUES(clinic_name),
           clinic_address = VALUES(clinic_address), clinic_phone = VALUES(clinic_phone), specialization = VALUES(specialization)`,
        [id, vetData.license_no, vetData.clinic_name || null, vetData.clinic_address || null,
         vetData.clinic_phone || null, vetData.specialization || null]);
    }
    return id;
  });

  const c = await createCode(userId, 'verify_email').catch((e) => {
    if (e.code === 'CODE_COOLDOWN') return null; // a code was just sent, keep it
    throw e;
  });
  if (c) await sendCode(data.email, c, 'verify_email');
}

// ---------- POST /api/auth/register  (dog owners — mobile app)
router.post('/register', limiter, validate(registerSchema), asyncHandler(async (req, res) => {
  await register(req.body, 'owner');
  res.status(201).json({ message: 'Account created. We sent a 6-digit code to your email.', email: req.body.email });
}));

// ---------- POST /api/auth/register-vet  (vets — web portal; needs admin approval)
router.post('/register-vet', limiter, validate(vetRegisterSchema), asyncHandler(async (req, res) => {
  const { license_no, clinic_name, clinic_address, clinic_phone, specialization, ...user } = req.body;
  await register(user, 'vet', { license_no, clinic_name, clinic_address, clinic_phone, specialization });
  res.status(201).json({
    message: 'Vet account created. Verify your email, then wait for an admin to approve your license.',
    email: req.body.email,
  });
}));

// ---------- POST /api/auth/verify-email  { email, code }  -> logs the user in
router.post('/verify-email', limiter, validate(z.object({ email, code })), asyncHandler(async (req, res) => {
  const user = await loadUserByEmail(req.body.email);
  if (!user) throw badRequest('Code is invalid or expired. Request a new one.', 'CODE_INVALID');
  if (user.email_verified_at) throw badRequest('Email is already verified. Please log in.', 'ALREADY_VERIFIED');

  await consumeCode(user.id, 'verify_email', req.body.code);
  await query('UPDATE users SET email_verified_at = NOW(), last_login_at = NOW() WHERE id = ?', [user.id]);
  user.email_verified_at = new Date();
  res.json(authResponse(user, await issueTokens(user, req.headers['user-agent'])));
}));

// ---------- POST /api/auth/resend-code  { email, purpose }
router.post('/resend-code', limiter,
  validate(z.object({ email, purpose: z.enum(['verify_email', 'reset_password']).default('verify_email') })),
  asyncHandler(async (req, res) => {
    const user = await loadUserByEmail(req.body.email);
    const ok = user && user.status === 'active' &&
      (req.body.purpose === 'verify_email' ? !user.email_verified_at : !!user.email_verified_at);
    if (ok) {
      const c = await createCode(user.id, req.body.purpose);
      await sendCode(user.email, c, req.body.purpose);
    }
    // same answer either way, so nobody can test which emails are registered
    res.json({ message: 'If this email can receive a code, a new one has been sent.' });
  }));

// ---------- POST /api/auth/login  { email, password }
router.post('/login', limiter, validate(z.object({ email, password: z.string().min(1) })), asyncHandler(async (req, res) => {
  const user = await loadUserByEmail(req.body.email);
  const valid = user && user.status !== 'deleted' && (await bcrypt.compare(req.body.password, user.password_hash));
  if (!valid) throw unauthorized('Wrong email or password', 'BAD_CREDENTIALS');
  if (user.status === 'suspended') throw forbidden('Your account is suspended. Contact support.', 'ACCOUNT_SUSPENDED');
  if (!user.email_verified_at) throw forbidden('Please verify your email first', 'EMAIL_NOT_VERIFIED');

  await query('UPDATE users SET last_login_at = NOW() WHERE id = ?', [user.id]);
  res.json(authResponse(user, await issueTokens(user, req.headers['user-agent'])));
}));

// ---------- POST /api/auth/refresh  { refresh_token }  -> new token pair (old one is revoked)
router.post('/refresh', validate(z.object({ refresh_token: z.string().min(20) })), asyncHandler(async (req, res) => {
  const row = await one(
    `SELECT rt.id, rt.user_id FROM refresh_tokens rt
     WHERE rt.token_hash = ? AND rt.revoked_at IS NULL AND rt.expires_at > NOW()`,
    [sha256(req.body.refresh_token)]);
  if (!row) throw unauthorized('Session expired, please log in again', 'REFRESH_INVALID');

  const user = await one(
    `SELECT u.*, vp.is_approved AS vet_approved FROM users u
     LEFT JOIN vet_profiles vp ON vp.user_id = u.id WHERE u.id = ?`, [row.user_id]);
  if (!user || user.status !== 'active') throw unauthorized('Account not available', 'REFRESH_INVALID');

  await query('UPDATE refresh_tokens SET revoked_at = NOW() WHERE id = ?', [row.id]);
  res.json(authResponse(user, await issueTokens(user, req.headers['user-agent'])));
}));

// ---------- POST /api/auth/logout  { refresh_token }
router.post('/logout', validate(z.object({ refresh_token: z.string().min(20) })), asyncHandler(async (req, res) => {
  await query('UPDATE refresh_tokens SET revoked_at = NOW() WHERE token_hash = ?', [sha256(req.body.refresh_token)]);
  res.json({ message: 'Logged out' });
}));

// ---------- POST /api/auth/forgot-password  { email }
router.post('/forgot-password', limiter, validate(z.object({ email })), asyncHandler(async (req, res) => {
  const user = await loadUserByEmail(req.body.email);
  if (user && user.status === 'active' && user.email_verified_at) {
    try {
      const c = await createCode(user.id, 'reset_password');
      await sendCode(user.email, c, 'reset_password');
    } catch (e) {
      if (e.code !== 'CODE_COOLDOWN') throw e;
    }
  }
  res.json({ message: 'If an account exists for this email, a reset code has been sent.' });
}));

// ---------- POST /api/auth/reset-password  { email, code, new_password }
router.post('/reset-password', limiter, validate(z.object({ email, code, new_password: password })),
  asyncHandler(async (req, res) => {
    const user = await loadUserByEmail(req.body.email);
    if (!user) throw badRequest('Code is invalid or expired. Request a new one.', 'CODE_INVALID');
    await consumeCode(user.id, 'reset_password', req.body.code);
    await query('UPDATE users SET password_hash = ? WHERE id = ?', [await bcrypt.hash(req.body.new_password, 12), user.id]);
    await revokeAllRefreshTokens(user.id); // log out every device
    res.json({ message: 'Password changed. Please log in with your new password.' });
  }));

// ---------- GET /api/auth/me
router.get('/me', authenticate, asyncHandler(async (req, res) => {
  const u = req.user;
  const vet = u.role === 'vet' ? await one('SELECT * FROM vet_profiles WHERE user_id = ?', [u.id]) : null;
  res.json({ user: { ...publicUser(u), vet_profile: vet } });
}));

// ---------- PATCH /api/auth/me  { full_name?, phone? }
router.patch('/me', authenticate,
  validate(z.object({ full_name: z.string().trim().min(2).max(120).optional(), phone: z.string().trim().max(30).nullable().optional() })),
  asyncHandler(async (req, res) => {
    const { full_name, phone } = req.body;
    await query('UPDATE users SET full_name = COALESCE(?, full_name), phone = IF(?, ?, phone) WHERE id = ?',
      [full_name ?? null, phone !== undefined, phone ?? null, req.user.id]);
    res.json({ user: publicUser(await one('SELECT * FROM users WHERE id = ?', [req.user.id])) });
  }));

// ---------- POST /api/auth/change-password  { current_password, new_password }
router.post('/change-password', authenticate,
  validate(z.object({ current_password: z.string().min(1), new_password: password })),
  asyncHandler(async (req, res) => {
    if (!(await bcrypt.compare(req.body.current_password, req.user.password_hash))) {
      throw badRequest('Current password is wrong', 'BAD_CREDENTIALS');
    }
    await query('UPDATE users SET password_hash = ? WHERE id = ?', [await bcrypt.hash(req.body.new_password, 12), req.user.id]);
    await revokeAllRefreshTokens(req.user.id);
    res.json({ message: 'Password changed. Please log in again on your other devices.' });
  }));

// ---------- DELETE /api/auth/me  { password }  -> owner deletes own account
router.delete('/me', authenticate, validate(z.object({ password: z.string().min(1) })), asyncHandler(async (req, res) => {
  if (!(await bcrypt.compare(req.body.password, req.user.password_hash))) throw badRequest('Password is wrong', 'BAD_CREDENTIALS');
  if (req.user.role === 'admin') throw forbidden('Admins cannot delete their own account here');
  // anonymise so the email can be registered again; dog/scan history stays for vets/research (no personal data)
  await query(
    `UPDATE users SET status = 'deleted', email = CONCAT('deleted_', id, '@deleted.local'),
       full_name = 'Deleted user', phone = NULL, avatar_url = NULL WHERE id = ?`, [req.user.id]);
  await revokeAllRefreshTokens(req.user.id);
  res.json({ message: 'Account deleted' });
}));

module.exports = router;
