// Creates all tables from sql/schema.sql on the database in .env (local or cloud, e.g. Aiven).
// Usage: npm run db:init
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');
const { db } = require('../src/config');

(async () => {
  let sql = fs.readFileSync(path.join(__dirname, '..', 'sql', 'schema.sql'), 'utf8');
  // use the database name from .env instead of the hard-coded one
  sql = sql
    .replace(/CREATE DATABASE IF NOT EXISTS dogskin/i, `CREATE DATABASE IF NOT EXISTS \`${db.database}\``)
    .replace(/^USE dogskin;/im, `USE \`${db.database}\`;`);

  const conn = await mysql.createConnection({
    host: db.host, port: db.port, user: db.user, password: db.password, ssl: db.ssl, multipleStatements: true,
  });
  const [[exists]] = await conn.query(
    'SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = ? AND table_name = ?', [db.database, 'users']);
  if (exists.n > 0 && process.argv[2] !== '--force') {
    console.log(`ℹ️  Database "${db.database}" already has tables. Nothing done. (Use --force only on an EMPTY database.)`);
  } else {
    await conn.query(sql);
    console.log(`✅ Tables created in "${db.database}" on ${db.host}`);
  }
  await conn.end();
})().catch((e) => { console.error('❌', e.message); process.exit(1); });
