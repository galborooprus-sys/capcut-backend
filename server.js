const express = require('express');
const multer = require('multer');
const cors = require('cors');
const { v4: uuidv4 } = require('uuid');
const ffmpeg = require('fluent-ffmpeg');
const path = require('path');
const fs = require('fs');
const rateLimit = require('express-rate-limit');

const app = express();
const PORT = process.env.PORT || 3000;

// ─── Directories ───────────────────────────────────────────────
const UPLOAD_DIR = path.join(__dirname, 'uploads');
const OUTPUT_DIR = path.join(__dirname, 'outputs');
[UPLOAD_DIR, OUTPUT_DIR].forEach(d => { if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true }); });

// ─── In-memory job store ───────────────────────────────────────
const jobs = new Map();
// { id, status, progress, message, inputPath, outputPath, outputName, createdAt }

// ─── CORS ──────────────────────────────────────────────────────
app.use(cors({
  origin: process.env.ALLOWED_ORIGIN || '*',  // Set your WordPress URL in env
  methods: ['GET', 'POST'],
}));
app.use(express.json());

// ─── Rate limiting ─────────────────────────────────────────────
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 min
  max: 10,
  message: { error: 'Too many requests. Please wait 15 minutes.' }
});
app.use('/api/', limiter);

// ─── Multer – large file upload ────────────────────────────────
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOAD_DIR),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase() || '.mp4';
    cb(null, uuidv4() + ext);
  }
});
const upload = multer({
  storage,
  limits: { fileSize: 1024 * 1024 * 1000 }, // 1 GB
  fileFilter: (req, file, cb) => {
    const allowed = ['.mp4', '.mov', '.webm', '.mkv', '.avi', '.m4v', '.3gp'];
    const ext = path.extname(file.originalname).toLowerCase();
    if (allowed.includes(ext)) cb(null, true);
    else cb(new Error('Unsupported file type. Use MP4, MOV, WEBM, MKV, AVI.'));
  }
});

// ─── Auto-delete files after 15 minutes ───────────────────────
function scheduleDelete(jobId, delayMs = 15 * 60 * 1000) {
  setTimeout(() => {
    const job = jobs.get(jobId);
    if (job) {
      [job.inputPath, job.outputPath].forEach(f => {
        if (f && fs.existsSync(f)) {
          try { fs.unlinkSync(f); } catch {}
        }
      });
      jobs.delete(jobId);
      console.log(`[cleanup] Job ${jobId} deleted`);
    }
  }, delayMs);
}

// ─── Startup cleanup: delete leftover files ────────────────────
function cleanupOldFiles() {
  [UPLOAD_DIR, OUTPUT_DIR].forEach(dir => {
    fs.readdirSync(dir).forEach(f => {
      try { fs.unlinkSync(path.join(dir, f)); } catch {}
    });
  });
}
cleanupOldFiles();

// ─── Build FFmpeg filter ───────────────────────────────────────
function buildFilter(region, fillMode, fillColor) {
  const { x, y, w, h } = region;
  if (fillMode === 'blur') {
    // Crop the watermark region, heavy blur, overlay back
    return `[0:v]split=2[orig][dup];[dup]crop=${w}:${h}:${x}:${y},boxblur=20:6[blurred];[orig][blurred]overlay=${x}:${y}[v]`;
  } else if (fillMode === 'color') {
    const hex = (fillColor || '#000000').replace('#', '');
    return `[0:v]drawbox=x=${x}:y=${y}:w=${w}:h=${h}:color=0x${hex}@1.0:t=fill[v]`;
  } else {
    // delogo — FFmpeg's built-in watermark remover (content-aware interpolation)
    return `[0:v]delogo=x=${x}:y=${y}:w=${w}:h=${h}:show=0[v]`;
  }
}

// ─── POST /api/upload ──────────────────────────────────────────
app.post('/api/upload', upload.single('video'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No video file received.' });

  let region, fillMode, fillColor;
  try {
    region = JSON.parse(req.body.region);
    fillMode = req.body.fillMode || 'delogo';
    fillColor = req.body.fillColor || '#000000';
  } catch {
    fs.unlinkSync(req.file.path);
    return res.status(400).json({ error: 'Invalid region data.' });
  }

  if (!region || typeof region.x !== 'number') {
    fs.unlinkSync(req.file.path);
    return res.status(400).json({ error: 'Region must include x, y, w, h as numbers.' });
  }

  const jobId = uuidv4();
  const outputName = `cleancut_${jobId}.mp4`;
  const outputPath = path.join(OUTPUT_DIR, outputName);

  jobs.set(jobId, {
    id: jobId,
    status: 'queued',
    progress: 0,
    message: 'Queued…',
    inputPath: req.file.path,
    outputPath,
    outputName,
    createdAt: Date.now()
  });

  res.json({ jobId });

  // Process async
  processJob(jobId, region, fillMode, fillColor);
  scheduleDelete(jobId);
});

// ─── FFmpeg processing ─────────────────────────────────────────
function processJob(jobId, region, fillMode, fillColor) {
  const job = jobs.get(jobId);
  if (!job) return;

  job.status = 'processing';
  job.message = 'Processing…';
  job.progress = 5;

  const filter = buildFilter(region, fillMode, fillColor);

  ffmpeg(job.inputPath)
    .outputOptions([
      '-filter_complex', filter,
      '-map', '[v]',
      '-map', '0:a?',
      '-c:v', 'libx264',
      '-preset', 'fast',
      '-crf', '20',
      '-c:a', 'copy',
      '-movflags', '+faststart',
      '-y'
    ])
    .output(job.outputPath)
    .on('start', cmd => {
      console.log(`[job ${jobId}] started`);
      job.message = 'FFmpeg started…';
    })
    .on('progress', info => {
      const pct = Math.min(95, Math.round((info.percent || 0)));
      job.progress = pct;
      job.message = `Processing… ${pct}%`;
    })
    .on('end', () => {
      job.status = 'done';
      job.progress = 100;
      job.message = 'Done!';
      // Delete input immediately after processing
      try { fs.unlinkSync(job.inputPath); } catch {}
      job.inputPath = null;
      console.log(`[job ${jobId}] complete`);
    })
    .on('error', (err) => {
      job.status = 'error';
      job.message = 'Processing failed: ' + err.message;
      console.error(`[job ${jobId}] error:`, err.message);
      try { if (job.inputPath) fs.unlinkSync(job.inputPath); } catch {}
    })
    .run();
}

// ─── GET /api/status/:jobId ────────────────────────────────────
app.get('/api/status/:jobId', (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'Job not found or expired.' });
  res.json({
    status: job.status,
    progress: job.progress,
    message: job.message,
    downloadUrl: job.status === 'done' ? `/api/download/${job.id}` : null
  });
});

// ─── GET /api/download/:jobId ──────────────────────────────────
app.get('/api/download/:jobId', (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job || job.status !== 'done') return res.status(404).json({ error: 'File not ready or expired.' });
  if (!fs.existsSync(job.outputPath)) return res.status(410).json({ error: 'File expired and deleted.' });
  res.download(job.outputPath, job.outputName, err => {
    if (err) console.error('Download error:', err);
  });
});

// ─── Health check ──────────────────────────────────────────────
app.get('/health', (req, res) => res.json({ status: 'ok', jobs: jobs.size }));

// ─── Error handler ─────────────────────────────────────────────
app.use((err, req, res, next) => {
  console.error(err);
  if (err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'File too large. Max 1 GB.' });
  res.status(500).json({ error: err.message || 'Server error.' });
});

app.listen(PORT, () => console.log(`CleanCut backend running on port ${PORT}`));
