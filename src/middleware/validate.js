const { badRequest } = require('../utils/httpError');

/** validate(schema, 'body' | 'query' | 'params') — replaces req[part] with parsed data. */
const validate = (schema, part = 'body') => (req, res, next) => {
  const result = schema.safeParse(req[part] ?? {});
  if (!result.success) {
    const details = result.error.issues.map((i) => ({ field: i.path.join('.'), message: i.message }));
    return next(badRequest('Validation failed', 'VALIDATION_ERROR', details));
  }
  if (part === 'query') req.validQuery = result.data; // req.query is read-only in newer Express
  else req[part] = result.data;
  next();
};

module.exports = { validate };
