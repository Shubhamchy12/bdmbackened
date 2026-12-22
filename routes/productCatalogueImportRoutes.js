/**
 * Design Catalogue PDF import (staging area only).
 *
 *   POST   /api/v1/products/catalogue-import                 upload the PDF, start reading it   -> { jobId }
 *   GET    /api/v1/products/catalogue-import/:jobId          progress, then the product drafts
 *   GET    /api/v1/products/catalogue-import/:jobId/images/:imageId[?thumb=1]   a cropped image
 *   POST   /api/v1/products/catalogue-import/:jobId/images   upload a replacement image for a draft
 *   POST   /api/v1/products/catalogue-import/check-duplicates   which design names already exist
 *   POST   /api/v1/products/catalogue-import/:jobId/promote  copy chosen images into /uploads/products
 *   POST   /api/v1/products/catalogue-import/:jobId/finish   delete unused promoted images + temp files
 *   DELETE /api/v1/products/catalogue-import/:jobId          cancel and delete temp files
 *
 * Nothing here creates a product. The browser saves each reviewed product through the
 * normal POST /api/v1/products route, so the existing validation, product-code generation,
 * opening-stock and image-embedding behaviour all apply unchanged.
 *
 * Temporary crops live in private-uploads/catalogue-imports/<jobId>/ (never statically served)
 * and are only reachable through the authenticated image route below.
 */
import { Router } from 'express';
import crypto from 'crypto';
import fs from 'fs';
import fsp from 'fs/promises';
import multer from 'multer';
import path from 'path';
import sharp from 'sharp';
import { fileURLToPath } from 'url';
import Product from '../models/Product.js';
import { protect, requirePermission } from '../middleware/auth.js';
import { analyseCatalogue, CatalogueError } from '../services/designCatalogueService.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const JOBS_ROOT = path.join(__dirname, '..', 'private-uploads', 'catalogue-imports');
const PRODUCTS_DIR = path.join(__dirname, '..', 'uploads', 'products');
const PRODUCT_URL_PREFIX = '/uploads/products/';
fs.mkdirSync(JOBS_ROOT, { recursive: true });
fs.mkdirSync(PRODUCTS_DIR, { recursive: true });

const MAX_PDF_BYTES = 100 * 1024 * 1024;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024; // same limit as the normal product image upload
const JOB_TTL_MS = 3 * 60 * 60 * 1000;
const JOB_RUN_LIMIT_MS = 20 * 60 * 1000;
const MAX_JOBS_PER_USER = 3;
const MAX_UPLOADS_PER_JOB = 100;
const JOB_ID = /^[a-f0-9]{24}$/;

const jobs = new Map();
const idOf = (user) => String(user?._id || user?.id || '');
const fail = (res, status, message) => res.status(status).json({ success: false, message });
const rmDir = (dir) => fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
const running = () => [...jobs.values()].filter((j) => j.state === 'running' || j.state === 'queued').length;

async function disposeJob(job) {
  if (job.state === 'running' || job.state === 'queued') {
    job.cancelled = true; // runJob cleans up when it stops
    job.disposeWhenDone = true;
    return;
  }
  jobs.delete(job.id);
  await rmDir(job.dir);
}

async function runJob(job) {
  job.state = 'running';
  const timer = setTimeout(() => { job.cancelled = true; job.timedOut = true; }, JOB_RUN_LIMIT_MS);
  try {
    const buffer = await fsp.readFile(path.join(job.dir, 'source.pdf'));
    const result = await analyseCatalogue(buffer, {
      dir: job.dir,
      isCancelled: () => job.cancelled,
      onProgress: (p) => { job.stage = p.stage; job.done = p.done; job.total = p.total; job.touched = Date.now(); },
    });
    job.images = result.images;
    const { images: _files, ...publicResult } = result;
    job.result = publicResult;
    job.state = 'done';
  } catch (err) {
    if (job.cancelled && !job.timedOut) job.state = 'cancelled';
    else {
      job.state = 'failed';
      job.error = job.timedOut ? 'Reading the PDF took too long and was stopped. Try a smaller file.'
        : err instanceof CatalogueError ? err.message
          : 'The PDF could not be processed. Make sure it is the design catalogue and try again.';
      if (!(err instanceof CatalogueError)) console.error('[catalogue-import] failed:', err);
    }
  } finally {
    clearTimeout(timer);
    await fsp.rm(path.join(job.dir, 'source.pdf'), { force: true }).catch(() => {});
    if (job.disposeWhenDone) { jobs.delete(job.id); await rmDir(job.dir); }
  }
}

// Remove jobs nobody has touched for a while, and folders left behind by a server restart.
async function sweep() {
  const now = Date.now();
  for (const job of jobs.values()) if (now - job.touched > JOB_TTL_MS && job.state !== 'running') await disposeJob(job);
  let entries = [];
  try { entries = await fsp.readdir(JOBS_ROOT, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (!e.isDirectory() || jobs.has(e.name)) continue;
    const stat = await fsp.stat(path.join(JOBS_ROOT, e.name)).catch(() => null);
    if (stat && now - stat.mtimeMs > JOB_TTL_MS) await rmDir(path.join(JOBS_ROOT, e.name));
  }
}
sweep();
setInterval(sweep, 15 * 60 * 1000).unref();

const router = Router();
router.use(protect);
router.use(requirePermission('products.create'));

function ownJob(req, res) {
  const { jobId } = req.params;
  const job = JOB_ID.test(jobId || '') ? jobs.get(jobId) : null;
  if (!job || job.userId !== idOf(req.user)) { fail(res, 404, 'This import session was not found. It may have expired. Upload the PDF again.'); return null; }
  job.touched = Date.now();
  return job;
}

// ── Upload + start ──────────────────────────────────────────────────────────────────────
const pdfUpload = multer({
  storage: multer.diskStorage({
    destination: (req, _file, cb) => cb(null, req.catalogueDir),
    filename: (_req, _file, cb) => cb(null, 'source.pdf'),
  }),
  fileFilter: (_req, file, cb) => {
    const ok = path.extname(file.originalname).toLowerCase() === '.pdf' || file.mimetype === 'application/pdf';
    cb(ok ? null : new Error('Only PDF files are accepted.'), ok);
  },
  limits: { fileSize: MAX_PDF_BYTES, files: 1 },
}).single('file');

router.post('/', (req, res) => {
  const userId = idOf(req.user);
  if (running() > 0) return fail(res, 409, 'Another catalogue is being read right now. Wait for it to finish, then try again.');
  const mine = [...jobs.values()].filter((j) => j.userId === userId).sort((a, b) => a.touched - b.touched);
  while (mine.length >= MAX_JOBS_PER_USER) { const old = mine.shift(); if (old.state === 'running') return fail(res, 409, 'Finish or cancel your open catalogue import first.'); disposeJob(old); }
  const id = crypto.randomBytes(12).toString('hex');
  req.catalogueDir = path.join(JOBS_ROOT, id);
  fs.mkdirSync(req.catalogueDir, { recursive: true });
  pdfUpload(req, res, async (err) => {
    const drop = () => rmDir(req.catalogueDir);
    if (err) {
      await drop();
      return fail(res, 400, err.code === 'LIMIT_FILE_SIZE' ? 'The PDF is larger than 100 MB.' : err.message);
    }
    if (!req.file) { await drop(); return fail(res, 400, 'No file uploaded (field: "file").'); }
    const head = Buffer.alloc(5);
    const fd = await fsp.open(req.file.path, 'r');
    await fd.read(head, 0, 5, 0); await fd.close();
    if (head.toString('latin1') !== '%PDF-') { await drop(); return fail(res, 400, 'This file is not a valid PDF.'); }
    const job = {
      id, userId, dir: req.catalogueDir, state: 'queued', stage: 'Starting', done: 0, total: 0,
      fileName: req.file.originalname, result: null, error: '', cancelled: false, images: {},
      promoted: new Map(), uploads: 0, touched: Date.now(),
    };
    jobs.set(id, job);
    runJob(job);
    return res.status(202).json({ success: true, message: 'Reading the PDF.', data: { jobId: id, fileName: job.fileName } });
  });
});

// ── Duplicate names (static path, declared before /:jobId) ─────────────────────────────
router.post('/check-duplicates', async (req, res) => {
  try {
    const names = Array.isArray(req.body?.names) ? req.body.names : [];
    const clean = [...new Set(names.map((n) => String(n || '').trim()).filter((n) => n && n.length <= 200))].slice(0, 200);
    if (!clean.length) return res.json({ success: true, data: [] });
    const found = await Product.find({ itemName: { $in: clean } })
      .collation({ locale: 'en', strength: 2 })
      .select('itemName productCode')
      .limit(500)
      .lean();
    return res.json({ success: true, data: found.map((p) => ({ id: String(p._id), name: p.itemName, code: p.productCode || '' })) });
  } catch (err) {
    console.error('[catalogue-import] duplicate check failed:', err.message);
    return fail(res, 500, 'Could not check for existing products.');
  }
});

// ── Progress / result ───────────────────────────────────────────────────────────────────
router.get('/:jobId', (req, res) => {
  const job = ownJob(req, res); if (!job) return;
  res.json({
    success: true,
    data: {
      state: job.state, stage: job.stage, progress: { done: job.done, total: job.total },
      fileName: job.fileName, error: job.error, result: job.state === 'done' ? job.result : null,
    },
  });
});

router.get('/:jobId/images/:imageId', (req, res) => {
  const job = ownJob(req, res); if (!job) return;
  const entry = Object.hasOwn(job.images, req.params.imageId) ? job.images[req.params.imageId] : null;
  if (!entry) return fail(res, 404, 'Image not found.');
  const file = req.query.thumb ? entry.thumb : entry.file;
  res.set({ 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=3600' });
  const stream = fs.createReadStream(file);
  stream.on('error', () => { if (!res.headersSent) fail(res, 404, 'Image not found.'); else res.end(); });
  stream.pipe(res);
});

// ── Replacement image for a draft ──────────────────────────────────────────────────────
const imageUpload = multer({
  storage: multer.memoryStorage(),
  fileFilter: (_req, file, cb) => {
    const ok = ['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype);
    cb(ok ? null : new Error('Use a JPG, PNG or WEBP image.'), ok);
  },
  limits: { fileSize: MAX_IMAGE_BYTES, files: 1 },
}).single('image');

router.post('/:jobId/images', (req, res) => {
  const job = ownJob(req, res); if (!job) return;
  if (job.state !== 'done') return fail(res, 409, 'The catalogue is not ready yet.');
  imageUpload(req, res, async (err) => {
    if (err) return fail(res, 400, err.code === 'LIMIT_FILE_SIZE' ? 'The image is larger than 5 MB.' : err.message);
    if (!req.file) return fail(res, 400, 'No image uploaded (field: "image").');
    if (job.uploads >= MAX_UPLOADS_PER_JOB) return fail(res, 429, 'Too many replacement images for one import.');
    try {
      const meta = await sharp(req.file.buffer).metadata();
      if (!['jpeg', 'png', 'webp'].includes(meta.format) || !meta.width || !meta.height || meta.width > 8000 || meta.height > 8000) {
        return fail(res, 400, 'This is not a usable JPG, PNG or WEBP image (maximum 8000 px).');
      }
      job.uploads += 1;
      const id = `up_${job.uploads}_${crypto.randomBytes(3).toString('hex')}`;
      const file = path.join(job.dir, `${id}.jpg`);
      const thumb = path.join(job.dir, `${id}.thumb.jpg`);
      const jpeg = await sharp(req.file.buffer).rotate().flatten({ background: '#ffffff' }).jpeg({ quality: 90 }).toBuffer();
      await fsp.writeFile(file, jpeg);
      await fsp.writeFile(thumb, await sharp(jpeg).resize({ width: 520, withoutEnlargement: true }).jpeg({ quality: 72 }).toBuffer());
      job.images[id] = { file, thumb, width: meta.width, height: meta.height, bytes: jpeg.length };
      return res.json({ success: true, data: { id, kind: 'upload', label: req.file.originalname.slice(0, 60), width: meta.width, height: meta.height } });
    } catch (e) {
      console.error('[catalogue-import] image upload failed:', e.message);
      return fail(res, 400, 'This image could not be read.');
    }
  });
});

// ── Copy reviewed images into the real product uploads folder ──────────────────────────
router.post('/:jobId/promote', async (req, res) => {
  const job = ownJob(req, res); if (!job) return;
  if (job.state !== 'done') return fail(res, 409, 'The catalogue is not ready yet.');
  const ids = Array.isArray(req.body?.imageIds) ? [...new Set(req.body.imageIds.map(String))] : [];
  if (!ids.length || ids.length > 12) return fail(res, 400, 'Send between 1 and 12 image ids.');
  if (ids.some((id) => !Object.hasOwn(job.images, id))) return fail(res, 404, 'One of the images no longer exists in this import.');
  try {
    const urls = {};
    for (const id of ids) {
      if (!job.promoted.has(id)) {
        const entry = job.images[id];
        if (entry.bytes > MAX_IMAGE_BYTES) return fail(res, 422, 'An image is larger than 5 MB. Remove it or replace it with a smaller one.');
        const name = `${Date.now()}-${Math.round(Math.random() * 1e9)}.jpg`;
        await fsp.copyFile(entry.file, path.join(PRODUCTS_DIR, name));
        job.promoted.set(id, `${PRODUCT_URL_PREFIX}${name}`);
      }
      urls[id] = job.promoted.get(id);
    }
    return res.json({ success: true, data: { urls } });
  } catch (err) {
    console.error('[catalogue-import] promote failed:', err.message);
    return fail(res, 500, 'Could not store the images.');
  }
});

// ── Done: drop images that no saved product uses, then delete the temp files ───────────
router.post('/:jobId/finish', async (req, res) => {
  const job = ownJob(req, res); if (!job) return;
  const keep = new Set((Array.isArray(req.body?.keepUrls) ? req.body.keepUrls : []).map(String));
  let removed = 0;
  for (const url of job.promoted.values()) {
    if (keep.has(url) || !url.startsWith(PRODUCT_URL_PREFIX)) continue;
    const file = path.join(PRODUCTS_DIR, path.basename(url));
    if (await fsp.rm(file, { force: true }).then(() => true).catch(() => false)) removed += 1;
  }
  await disposeJob(job);
  res.json({ success: true, message: 'Import session closed.', data: { removedUnusedImages: removed } });
});

router.delete('/:jobId', async (req, res) => {
  const job = ownJob(req, res); if (!job) return;
  await disposeJob(job);
  res.json({ success: true, message: 'Import cancelled and temporary files removed.' });
});

export default router;
