class HttpError extends Error {
  constructor(status, message, code, details) {
    super(message);
    this.status = status;
    this.code = code;        // machine-readable, e.g. 'EMAIL_NOT_VERIFIED'
    this.details = details;
  }
}

const badRequest = (msg, code = 'BAD_REQUEST', details) => new HttpError(400, msg, code, details);
const unauthorized = (msg = 'Not authenticated', code = 'UNAUTHORIZED') => new HttpError(401, msg, code);
const forbidden = (msg = 'Not allowed', code = 'FORBIDDEN') => new HttpError(403, msg, code);
const notFound = (msg = 'Not found', code = 'NOT_FOUND') => new HttpError(404, msg, code);
const conflict = (msg, code = 'CONFLICT') => new HttpError(409, msg, code);
const tooMany = (msg, code = 'TOO_MANY_REQUESTS') => new HttpError(429, msg, code);

module.exports = { HttpError, badRequest, unauthorized, forbidden, notFound, conflict, tooMany };
