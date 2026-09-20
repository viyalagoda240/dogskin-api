const app = require('./app');
const config = require('./config');
const { pool } = require('./db');

(async () => {
  try {
    await pool.query('SELECT 1');
    console.log('✅ Connected to MySQL');
  } catch (err) {
    console.error('❌ Cannot connect to MySQL. Check DB_* values in .env\n', err.message);
    process.exit(1);
  }
  app.listen(config.port, () => console.log(`🐶 DogSkin API running on http://localhost:${config.port}`));
})();
