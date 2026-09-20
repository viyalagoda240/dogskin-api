/** Wrap async route handlers so thrown errors reach the error middleware. */
const asyncHandler = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

/** MySQL returns JSON columns as objects, MariaDB as strings — handle both. */
function parseJson(value, fallback = null) {
  if (value === null || value === undefined) return fallback;
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return fallback; }
}

/** ?page=&limit= -> { limit, offset, page } */
function paginate(query, maxLimit = 100) {
  const page = Math.max(1, parseInt(query.page, 10) || 1);
  const limit = Math.min(maxLimit, Math.max(1, parseInt(query.limit, 10) || 20));
  return { page, limit, offset: (page - 1) * limit };
}

/** Remove password hashes etc. before sending a user row to a client. */
function publicUser(u) {
  if (!u) return null;
  return {
    id: u.id,
    role: u.role,
    full_name: u.full_name,
    email: u.email,
    phone: u.phone,
    avatar_url: u.avatar_url,
    email_verified: !!u.email_verified_at,
    status: u.status,
    created_at: u.created_at,
  };
}

module.exports = { asyncHandler, parseJson, paginate, publicUser };
