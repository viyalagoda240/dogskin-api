// Usage: npm run create-admin -- "Full Name" admin@email.com "StrongPassword1"
require('dotenv').config();
const bcrypt = require('bcryptjs');
const { query, one, pool } = require('../src/db');

(async () => {
  const [name, email, password] = process.argv.slice(2);
  if (!name || !email || !password || password.length < 8) {
    console.log('Usage: npm run create-admin -- "Full Name" admin@email.com "StrongPassword1"  (password >= 8 chars)');
    process.exit(1);
  }
  const hash = await bcrypt.hash(password, 12);
  const existing = await one('SELECT id FROM users WHERE email = ?', [email.toLowerCase()]);
  if (existing) {
    await query("UPDATE users SET role = 'admin', password_hash = ?, status = 'active', email_verified_at = COALESCE(email_verified_at, NOW()) WHERE id = ?", [hash, existing.id]);
    console.log(`✅ Existing user ${email} is now an admin (password updated)`);
  } else {
    await query("INSERT INTO users (role, full_name, email, password_hash, email_verified_at) VALUES ('admin', ?, ?, ?, NOW())",
      [name, email.toLowerCase(), hash]);
    console.log(`✅ Admin ${email} created`);
  }
  await pool.end();
})().catch((e) => { console.error(e); process.exit(1); });
