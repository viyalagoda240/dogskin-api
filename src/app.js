const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const morgan = require('morgan');
const config = require('./config');
const { UPLOAD_ROOT } = require('./middleware/upload');
const { notFoundHandler, errorHandler } = require('./middleware/error');

const app = express();

app.set('trust proxy', 1);
app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } })); // allow images to load in the web portal
app.use(cors({
  origin: (origin, cb) => cb(null, !origin || config.corsOrigins.includes(origin) || config.env === 'development'),
}));
app.use(express.json({ limit: '1mb' }));
if (config.env !== 'test') app.use(morgan('dev'));

// uploaded images (file names are random UUIDs)
app.use('/uploads', express.static(UPLOAD_ROOT, { maxAge: '7d', index: false }));

app.get('/api/health', (req, res) => res.json({ status: 'ok', time: new Date().toISOString() }));

app.use('/api/auth', require('./routes/auth.routes'));
app.use('/api/public', require('./routes/public.routes'));
app.use('/api/dogs', require('./routes/dogs.routes'));
app.use('/api/scans', require('./routes/scans.routes'));
app.use('/api/vet', require('./routes/vet.routes'));
app.use('/api/admin', require('./routes/admin.routes'));
app.use('/api/notifications', require('./routes/notifications.routes'));

app.use(notFoundHandler);
app.use(errorHandler);

module.exports = app;
