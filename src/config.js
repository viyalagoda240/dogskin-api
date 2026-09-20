require('dotenv').config();

const required = ['JWT_ACCESS_SECRET', 'CODE_SECRET', 'DB_NAME'];
for (const key of required) {
  if (!process.env[key]) throw new Error(`Missing required env variable: ${key}`);
}

module.exports = {
  port: Number(process.env.PORT || 4000),
  env: process.env.NODE_ENV || 'development',
  corsOrigins: (process.env.CORS_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean),
  db: {
    host: process.env.DB_HOST || 'localhost',
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '',
    database: process.env.DB_NAME,
    // Cloud databases (e.g. Aiven) require SSL. Set DB_SSL=true.
    // Optional: DB_SSL_CA = contents of the provider's ca.pem (\n allowed) for full certificate checking.
    ssl: String(process.env.DB_SSL || 'false') === 'true'
      ? (process.env.DB_SSL_CA
          ? { ca: process.env.DB_SSL_CA.replace(/\\n/g, '\n'), rejectUnauthorized: true }
          : { rejectUnauthorized: false })
      : undefined,
  },
  jwt: {
    accessSecret: process.env.JWT_ACCESS_SECRET,
    accessTtl: process.env.ACCESS_TOKEN_TTL || '15m',
    refreshDays: Number(process.env.REFRESH_TOKEN_DAYS || 30),
  },
  codes: {
    secret: process.env.CODE_SECRET,
    ttlMinutes: 10,
    maxAttempts: 5,
    resendCooldownSeconds: 60,
  },
  smtp: {
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT || 465),
    secure: String(process.env.SMTP_SECURE || 'true') === 'true',
    user: process.env.SMTP_USER,
    pass: process.env.SMTP_PASS,
    from: process.env.MAIL_FROM || 'DogSkin <no-reply@dogskin.app>',
  },
  uploads: {
    dir: process.env.UPLOAD_DIR || 'uploads',
    maxMb: Number(process.env.MAX_UPLOAD_MB || 8),
    // When set, images go to Cloudinary instead of the local disk (needed on Render's free plan)
    cloudinaryUrl: process.env.CLOUDINARY_URL || '',
    cloudFolder: process.env.CLOUDINARY_FOLDER || 'dogskin',
  },
  brevo: {
    // When set, emails are sent through Brevo's HTTPS API instead of SMTP (Render free blocks SMTP)
    apiKey: process.env.BREVO_API_KEY || '',
    senderEmail: process.env.BREVO_SENDER_EMAIL || '',
    senderName: process.env.BREVO_SENDER_NAME || 'DogSkin',
  },
};
