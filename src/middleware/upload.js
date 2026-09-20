const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const multer = require('multer');
const { uploads } = require('../config');
const { badRequest } = require('../utils/httpError');

const ROOT = path.resolve(uploads.dir);
const ALLOWED = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp' };
const USE_CLOUD = !!uploads.cloudinaryUrl;

let cloudinary = null;
if (USE_CLOUD) {
  cloudinary = require('cloudinary').v2; // reads CLOUDINARY_URL from the environment
  cloudinary.config({ secure: true });
}

/** Upload one in-memory file to Cloudinary -> https URL */
function toCloudinary(file, folder) {
  return new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      { folder: `${uploads.cloudFolder}/${folder}`, resource_type: 'image' },
      (err, result) => (err ? reject(err) : resolve(result.secure_url))
    );
    stream.end(file.buffer);
  });
}

/**
 * imageUpload('scans').single('photo') / .array('images', 5)
 * Returns middleware that parses the upload AND stores it (local disk or Cloudinary),
 * then sets file.url on every uploaded file.
 */
function imageUpload(folder) {
  const dir = path.join(ROOT, folder);
  if (!USE_CLOUD) fs.mkdirSync(dir, { recursive: true });

  const parser = multer({
    storage: USE_CLOUD
      ? multer.memoryStorage()
      : multer.diskStorage({
          destination: dir,
          filename: (req, file, cb) => cb(null, crypto.randomUUID() + ALLOWED[file.mimetype]),
        }),
    limits: { fileSize: uploads.maxMb * 1024 * 1024, files: 10 },
    fileFilter: (req, file, cb) =>
      ALLOWED[file.mimetype] ? cb(null, true) : cb(badRequest('Only JPG, PNG or WEBP images are allowed', 'BAD_FILE_TYPE')),
  });

  const store = async (req, res, next) => {
    try {
      const files = req.file ? [req.file] : Array.isArray(req.files) ? req.files : [];
      for (const f of files) {
        f.url = USE_CLOUD ? await toCloudinary(f, folder) : `/uploads/${folder}/${f.filename}`;
        if (USE_CLOUD) f.buffer = undefined; // free memory
      }
      next();
    } catch (err) {
      next(err);
    }
  };

  return {
    single: (field) => [parser.single(field), store],
    array: (field, max) => [parser.array(field, max), store],
  };
}

/** URL to save in the database for an uploaded file */
const fileUrl = (folder, file) => file.url;

/** Delete a stored file (local path or Cloudinary URL). Never throws. */
function removeFile(url) {
  if (!url) return;
  if (url.startsWith('/uploads/')) {
    const full = path.join(ROOT, url.replace('/uploads/', ''));
    if (full.startsWith(ROOT)) fs.promises.unlink(full).catch(() => {});
    return;
  }
  if (cloudinary && url.includes('res.cloudinary.com')) {
    // https://res.cloudinary.com/<cloud>/image/upload/v123/dogskin/scans/abc.jpg -> dogskin/scans/abc
    const m = url.match(/\/upload\/(?:v\d+\/)?(.+)\.[a-z0-9]+$/i);
    if (m) cloudinary.uploader.destroy(m[1]).catch(() => {});
  }
}

module.exports = { imageUpload, fileUrl, removeFile, UPLOAD_ROOT: ROOT, USE_CLOUD };
