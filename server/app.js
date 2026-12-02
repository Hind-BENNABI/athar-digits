import express from 'express';
import archiver from 'archiver';
import crypto from 'node:crypto';
import { supabase } from './supabase.js';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const PNG_MAGIC = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a
]);

const BUCKET = 'digit-images';

const CSV_COLUMNS = [
  'submission_id', 'participant_id', 'target_digit', 'image_path',
  'image_sha256', 'width', 'height', 'stroke_count', 'draw_ms',
  'pointer_type', 'user_agent', 'created_at'
];

const csvCell = (v) => {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\n\r]/.test(s)
    ? `"${s.replace(/"/g, '""')}"`
    : s;
};

const csvLine = (row) =>
  CSV_COLUMNS.map((c) => csvCell(row[c])).join(',') + '\n';

async function getRows() {
  const rows = [];
  const pageSize = 1000;

  for (let start = 0; ; start += pageSize) {
    const { data, error } = await supabase
      .from('submissions')
      .select('*')
      .order('created_at', { ascending: true })
      .order('id', { ascending: true })
      .range(start, start + pageSize - 1);

    if (error) throw error;

    rows.push(...data);

    if (data.length < pageSize) break;
  }

  return rows;
}

async function getNextDigit(exclude = -1) {
  const { data, error } = await supabase.rpc('athar_digit_counts');

  if (error) throw error;

  const counts = Array(10).fill(0);

  for (const row of data || []) {
    counts[Number(row.target_digit)] = Number(row.sample_count);
  }

  const min = Math.min(...counts);
  let pool = counts
    .map((count, digit) => count === min ? digit : -1)
    .filter((digit) => digit >= 0);

  if (pool.length > 1 && pool.includes(exclude)) {
    pool = pool.filter((digit) => digit !== exclude);
  }

  return pool[crypto.randomInt(pool.length)];
}

export function createApp({
  adminToken,
  distDir,
  trustProxy = false,
  rateLimitPerMin = 120
}) {
  const app = express();

  app.disable('x-powered-by');

  if (trustProxy) app.set('trust proxy', 1);

  app.use((req, res, next) => {
    res.set({
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy':
        "default-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; " +
        "font-src https://fonts.gstatic.com; img-src 'self' data:; " +
        "script-src 'self'; connect-src 'self'"
    });

    next();
  });

  const hits = new Map();

  setInterval(() => hits.clear(), 60_000).unref();

  app.use('/api', (req, res, next) => {
    const n = (hits.get(req.ip) || 0) + 1;
    hits.set(req.ip, n);

    if (n > rateLimitPerMin) {
      return res.status(429).json({ error: 'Too many requests' });
    }

    next();
  });

  app.get('/healthz', (req, res) => {
    res.json({ ok: true });
  });

  // Current participant score and next balanced digit.
  app.get('/api/state', async (req, res) => {
    try {
      const pid = String(req.query.participantId || '');

      const exclude =
        Number.isInteger(+req.query.exclude) && req.query.exclude !== ''
          ? +req.query.exclude
          : -1;

      let currentScore = 0;

      if (UUID_RE.test(pid)) {
        const { count, error } = await supabase
          .from('submissions')
          .select('id', { count: 'exact', head: true })
          .eq('participant_id', pid.toLowerCase());

        if (error) throw error;
        currentScore = count || 0;
      }

      const nextDigit = await getNextDigit(exclude);

      res.json({ score: currentScore, nextDigit });
    } catch (err) {
      console.error('State error:', err.message);
      res.status(500).json({ error: 'Could not load state' });
    }
  });

  // Save a handwritten digit.
  app.post('/api/submissions', express.json({ limit: '4mb' }), async (req, res) => {
    const b = req.body || {};

    const bad = (msg) => res.status(400).json({ error: msg });

    if (!UUID_RE.test(b.submissionId || '')) {
      return bad('Invalid submissionId');
    }

    if (!UUID_RE.test(b.participantId || '')) {
      return bad('Invalid participantId');
    }

    if (!Number.isInteger(b.targetDigit) ||
        b.targetDigit < 0 || b.targetDigit > 9) {
      return bad('Invalid targetDigit');
    }

    const id = b.submissionId.toLowerCase();
    const participantId = b.participantId.toLowerCase();

    try {
      // Idempotency: a previously saved submission never counts twice.
      const { data: existing, error: existingError } = await supabase
        .from('submissions')
        .select('id, participant_id, target_digit')
        .eq('id', id)
        .maybeSingle();

      if (existingError) throw existingError;

      if (existing) {
        if (existing.participant_id !== participantId) {
          return res.status(409).json({ error: 'Conflict' });
        }

        const { count, error } = await supabase
          .from('submissions')
          .select('id', { count: 'exact', head: true })
          .eq('participant_id', participantId);

        if (error) throw error;

        return res.json({
          ok: true,
          duplicate: true,
          score: count || 0,
          nextDigit: await getNextDigit(existing.target_digit)
        });
      }

      const prefix = 'data:image/png;base64,';

      if (typeof b.image !== 'string' || !b.image.startsWith(prefix)) {
        return bad('image must be a PNG data URL');
      }

      const png = Buffer.from(b.image.slice(prefix.length), 'base64');

      if (
        png.length < 67 ||
        png.length > 3_000_000 ||
        !png.subarray(0, 8).equals(PNG_MAGIC)
      ) {
        return bad('Invalid PNG');
      }

      const width = png.readUInt32BE(16);
      const height = png.readUInt32BE(20);

      if (
        width < 28 || height < 28 ||
        width > 4000 || height > 4000
      ) {
        return bad('Invalid image size');
      }

      const now = new Date().toISOString();
      const imagePath = `images/${b.targetDigit}/${id}.png`;

      const int = (v, max) =>
        Number.isInteger(v) && v >= 0 && v <= max ? v : null;

      const row = {
        id,
        participant_id: participantId,
        target_digit: b.targetDigit,
        image_path: imagePath,
        image_sha256: crypto.createHash('sha256').update(png).digest('hex'),
        width,
        height,
        stroke_count: int(b.strokeCount, 1000),
        draw_ms: int(b.drawMs, 3_600_000),
        pointer_type: ['mouse', 'touch', 'pen'].includes(b.pointerType)
          ? b.pointerType
          : null,
        user_agent: String(req.get('user-agent') || '').slice(0, 300),
        created_at: now
      };

      // 1. Upload image to private Supabase Storage.
      const { error: uploadError } = await supabase.storage
        .from(BUCKET)
        .upload(imagePath, png, {
          contentType: 'image/png',
          upsert: false
        });

      if (uploadError) {
        // Another simultaneous retry may already have uploaded this image.
        const { data: raced } = await supabase
          .from('submissions')
          .select('id, participant_id, target_digit')
          .eq('id', id)
          .maybeSingle();

        if (raced && raced.participant_id === participantId) {
          const { count } = await supabase
            .from('submissions')
            .select('id', { count: 'exact', head: true })
            .eq('participant_id', participantId);

          return res.json({
            ok: true,
            duplicate: true,
            score: count || 0,
            nextDigit: await getNextDigit(raced.target_digit)
          });
        }

        throw uploadError;
      }

      // 2. Register participant.
      const { error: participantError } = await supabase
        .from('participants')
        .upsert({
          id: participantId,
          last_seen_at: now
        }, { onConflict: 'id' });

      if (participantError) {
        await supabase.storage.from(BUCKET).remove([imagePath]);
        throw participantError;
      }

      // 3. Insert submission metadata.
      const { error: insertError } = await supabase
        .from('submissions')
        .insert(row);

      if (insertError) {
        // Compensate for a failed metadata insert.
        await supabase.storage.from(BUCKET).remove([imagePath]);

        if (insertError.code === '23505') {
          const { data: raced } = await supabase
            .from('submissions')
            .select('id, participant_id, target_digit')
            .eq('id', id)
            .maybeSingle();

          if (raced && raced.participant_id === participantId) {
            const { count } = await supabase
              .from('submissions')
              .select('id', { count: 'exact', head: true })
              .eq('participant_id', participantId);

            return res.json({
              ok: true,
              duplicate: true,
              score: count || 0,
              nextDigit: await getNextDigit(raced.target_digit)
            });
          }
        }

        throw insertError;
      }

      // 4. Return success only after both image and metadata are saved.
      const { count, error: scoreError } = await supabase
        .from('submissions')
        .select('id', { count: 'exact', head: true })
        .eq('participant_id', participantId);

      if (scoreError) throw scoreError;

      res.status(201).json({
        ok: true,
        duplicate: false,
        score: count || 0,
        nextDigit: await getNextDigit(b.targetDigit)
      });

    } catch (err) {
      console.error('Submission failed:', err.message);
      res.status(500).json({ error: 'Could not save submission' });
    }
  });

  // Admin authentication.
  const requireAdmin = (req, res, next) => {
    const match = /^Bearer (.+)$/.exec(req.get('authorization') || '');

    const a = Buffer.from(match ? match[1] : '');
    const b = Buffer.from(adminToken || '');

    if (a.length === b.length && a.length > 0 &&
        crypto.timingSafeEqual(a, b)) {
      return next();
    }

    res.status(401).json({ error: 'Unauthorized' });
  };

  // Admin statistics.
  app.get('/api/admin/stats', requireAdmin, async (req, res) => {
    try {
      const { count: total, error: totalError } = await supabase
        .from('submissions')
        .select('id', { count: 'exact', head: true });

      if (totalError) throw totalError;

      const { count: participants, error: participantError } = await supabase
        .from('participants')
        .select('id', { count: 'exact', head: true });

      if (participantError) throw participantError;

      const { data, error } = await supabase.rpc('athar_digit_counts');

      if (error) throw error;

      const perDigit = Array(10).fill(0);

      for (const row of data || []) {
        perDigit[Number(row.target_digit)] = Number(row.sample_count);
      }

      res.json({
        total: total || 0,
        participants: participants || 0,
        perDigit
      });

    } catch (err) {
      console.error('Stats error:', err.message);
      res.status(500).json({ error: 'Could not load statistics' });
    }
  });

  // CSV export.
  app.get('/api/admin/export.csv', requireAdmin, async (req, res) => {
    try {
      const rows = await getRows();
      const csv = CSV_COLUMNS.join(',') + '\n' + rows.map(csvLine).join('');

      res.set({
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="athar-metadata.csv"'
      });

      res.send(csv);

    } catch (err) {
      console.error('CSV export error:', err.message);
      res.status(500).json({ error: 'Could not export CSV' });
    }
  });

  // ZIP export: metadata + original PNG images.
  app.get('/api/admin/export.zip', requireAdmin, async (req, res) => {
    let zip;

    try {
      const rows = await getRows();

      res.set({
        'Content-Type': 'application/zip',
        'Content-Disposition': 'attachment; filename="athar-dataset.zip"'
      });

      zip = archiver('zip', { store: true });

      zip.on('error', (err) => {
        console.error('ZIP error:', err.message);
        res.destroy(err);
      });

      zip.pipe(res);

      const csv = CSV_COLUMNS.join(',') + '\n' + rows.map(csvLine).join('');
      zip.append(csv, { name: 'metadata.csv' });

      // Download images in small batches to avoid too many simultaneous requests.
      for (let i = 0; i < rows.length; i += 20) {
        const batch = rows.slice(i, i + 20);

        const files = await Promise.all(batch.map(async (row) => {
          const { data, error } = await supabase.storage
            .from(BUCKET)
            .download(row.image_path);

          if (error) throw error;

          return {
            name: row.image_path,
            buffer: Buffer.from(await data.arrayBuffer())
          };
        }));

        for (const file of files) {
          zip.append(file.buffer, { name: file.name });
        }
      }

      await zip.finalize();

    } catch (err) {
      console.error('ZIP export error:', err.message);

      if (zip) zip.destroy();
      if (!res.headersSent) {
        res.status(500).json({ error: 'Could not export dataset' });
      } else {
        res.destroy(err);
      }
    }
  });

  // Frontend.
  if (distDir) {
    app.use(express.static(distDir, { maxAge: '1h', index: 'index.html' }));
  }

  app.use('/api', (req, res) => {
    res.status(404).json({ error: 'Not found' });
  });

  return app;
}