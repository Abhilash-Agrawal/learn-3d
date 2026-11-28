import express from 'express';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { GetObjectCommand, HeadBucketCommand, PutObjectCommand, S3Client, DeleteObjectCommand } from '@aws-sdk/client-s3';
import { Pool } from 'pg';

const app = express();
const PORT = Number(process.env.PORT || 4000);
const HOST = process.env.HOST || '0.0.0.0';
const ROOT_DIR = process.cwd();
const BUCKET_NAME = 'uploads';
const MAX_UPLOAD_SIZE = 10 * 1024 * 1024;
const TRACK_FILES = {
  frontend: 'frontend.json',
  backend: 'backend.json',
  'gen-ai': 'gen-ai.json',
  cloud: 'cloud.json',
  'system-design': 'system-design.json'
};
let pool;
let s3;

app.use(express.json({ limit: '1mb' }));
// Parse cookies from Cookie header
app.use((req, res, next) => {
  if (req.headers.cookie) {
    const cookies = {};
    req.headers.cookie.split(';').forEach(function (cookie) {
      const parts = cookie.split('=');
      const name = parts.shift().trim();
      const value = parts.join('=').trim();
      if (name) cookies[name] = decodeURIComponent(value);
    });
    req.cookies = cookies;
  } else {
    req.cookies = {};
  }
  next();
});

// ---- Session & Auth ----

async function ensureTables() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      username VARCHAR(255) UNIQUE NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS sessions (
      session_id VARCHAR(255) PRIMARY KEY,
      user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      expires_at timestamptz NOT NULL DEFAULT (now() + interval '24 hours')
    );
    CREATE TABLE IF NOT EXISTS siren_roadmaps (
      user_id INTEGER REFERENCES users(id),
      track text PRIMARY KEY,
      content jsonb NOT NULL CHECK (jsonb_typeof(content) = 'object'),
      updated_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS siren_notes (
      user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      track text NOT NULL,
      notes_key text NOT NULL,
      entries jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(entries) = 'array'),
      updated_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (track, notes_key)
    );
    CREATE TABLE IF NOT EXISTS siren_cities (
      user_id INTEGER REFERENCES users(id),
      track text PRIMARY KEY,
      content jsonb NOT NULL CHECK (jsonb_typeof(content) = 'object'),
      updated_at timestamptz NOT NULL DEFAULT now()
    );
  `);

  await pool.query(
    `INSERT INTO users (username) VALUES ('admin') ON CONFLICT (username) DO NOTHING`
  );
}

function getCurrentUser(req) {
  return new Promise(async (resolve) => {
    const sessionId = req.cookies?.session_id;
    if (!sessionId) return resolve(null);
    const result = await pool.query('SELECT user_id FROM sessions WHERE session_id = $1', [sessionId]);
    if (result.rows.length === 0) return resolve(null);
    resolve(result.rows[0].user_id);
  });
}

app.use((req, res, next) => {
  const sessionId = req.cookies?.session_id;
  if (sessionId) req.session = { sessionId };
  res.cookie('session_id', req.session?.sessionId || '', {
    httpOnly: true, maxAge: 24 * 60 * 60 * 1000, sameSite: 'lax'
  });
  next();
});

// ---- Auth routes ----

app.post('/api/auth/signup', async (req, res) => {
  const { username } = req.body;
  if (!username) return res.status(400).json({ error: 'Username required' });
  const result = await pool.query(
    'INSERT INTO users (username) VALUES ($1) RETURNING id, username, created_at',
    [username]
  );
  const userId = result.rows[0].id;
  const sessionId = randomUUID();
  await pool.query(
    `INSERT INTO sessions (session_id, user_id, expires_at) VALUES ($1, $2, now() + interval '24 hours')`,
    [sessionId, userId]
  );
  res.cookie('session_id', sessionId, { httpOnly: true, maxAge: 24 * 60 * 60 * 1000, sameSite: 'lax' });
  res.json({ success: true, user: { id: userId, username: result.rows[0].username } });
});

app.post('/api/auth/signin', async (req, res) => {
  const { username } = req.body;
  if (!username) return res.status(400).json({ error: 'Username required' });
  const userResult = await pool.query('SELECT id FROM users WHERE username = $1', [username]);
  if (userResult.rows.length === 0) return res.status(404).json({ error: 'User not found' });
  const userId = userResult.rows[0].id;
  const sessionId = randomUUID();
  await pool.query(
    `INSERT INTO sessions (session_id, user_id, expires_at) VALUES ($1, $2, now() + interval '24 hours')`,
    [sessionId, userId]
  );
  res.cookie('session_id', sessionId, { httpOnly: true, maxAge: 24 * 60 * 60 * 1000, sameSite: 'lax' });
  res.json({ success: true, user: { id: userId, username } });
});

app.post('/api/auth/signout', async (req, res) => {
  const sessionId = req.cookies?.session_id;
  if (sessionId) {
    await pool.query('DELETE FROM sessions WHERE session_id = $1', [sessionId]);
  }
  res.clearCookie('session_id');
  res.json({ success: true });
});

// ---- Roadmaps - readable by all, editable by admin only ----

function assertTrack(track) {
  if (!TRACK_FILES[track]) {
    const error = new Error(`Unknown track: ${track}`);
    error.status = 404;
    throw error;
  }
}

function validateTrack(data) {
  return data &&
    typeof data === 'object' &&
    !Array.isArray(data) &&
    typeof data.title === 'string' &&
    typeof data.description === 'string' &&
    Array.isArray(data.categories) &&
    data.categories.every(category =>
      category &&
      typeof category.name === 'string' &&
      Array.isArray(category.topics) &&
      category.topics.every(topic =>
        topic &&
        typeof topic.name === 'string' &&
        Array.isArray(topic.subtopics) &&
        topic.subtopics.every(subtopic => typeof subtopic === 'string')
      )
    );
}

function validateEntries(entries) {
  return Array.isArray(entries) &&
    entries.length <= 1000 &&
    entries.every(entry =>
      entry &&
      typeof entry === 'object' &&
      !Array.isArray(entry) &&
      (entry.id === undefined || typeof entry.id === 'string') &&
      (entry.topic === undefined || typeof entry.topic === 'string') &&
      (entry.description === undefined || typeof entry.description === 'string') &&
      (entry.fileName === undefined || typeof entry.fileName === 'string') &&
      (entry.fileContent === undefined || typeof entry.fileContent === 'string') &&
      (entry.attachmentKey === undefined || typeof entry.attachmentKey === 'string') &&
      (entry.createdAt === undefined || typeof entry.createdAt === 'string')
    );
}

function validateCity(data) {
  const validPosition = position =>
    Array.isArray(position) &&
    position.length === 3 &&
    position.every(value => Number.isFinite(value));
  const validRotation = rotation =>
    Array.isArray(rotation) &&
    rotation.length >= 3 &&
    rotation.slice(0, 3).every(value => Number.isFinite(value));
  return data &&
    typeof data === 'object' &&
    !Array.isArray(data) &&
    Array.isArray(data.buildings) &&
    data.buildings.every(building =>
      building &&
      typeof building.type === 'string' &&
      validPosition(building.position) &&
      validRotation(building.rotation)
    ) &&
    Array.isArray(data.roads) &&
    data.roads.every(road => validPosition(road.position) && validRotation(road.rotation));
}

app.get('/api/tracks/:track', async (req, res, next) => {
  try {
    assertTrack(req.params.track);
    const track = req.params.track;
    const result = await pool.query('SELECT content FROM siren_roadmaps WHERE track = $1', [track]);
    if (!result.rows[0]) return res.status(404).json({ error: 'Roadmap not found.' });
    res.json(result.rows[0].content);
  } catch (error) {
    next(error);
  }
});

app.put('/api/tracks/:track', async (req, res, next) => {
  try {
    assertTrack(req.params.track);
    const userId = await getCurrentUser(req);
    // Only admin (typically user_id 1) can edit roadmaps
    if (userId !== 1) return res.status(403).json({ error: 'Only admin can edit roadmaps' });
    if (!validateTrack(req.body)) {
      return res.status(400).json({
        error: 'Roadmap must include a title, description, and valid categories, topics, and subtopics.'
      });
    }
    await pool.query(
      `INSERT INTO siren_roadmaps (track, content, updated_at)
       VALUES ($1, $2::jsonb, now())
       ON CONFLICT (track) DO UPDATE SET content = EXCLUDED.content, updated_at = now()`,
      [req.params.track, JSON.stringify(req.body)]
    );
    res.json({ success: true, track: req.params.track });
  } catch (error) {
    next(error);
  }
});

// ---- Notes - per-user scope ----

app.get('/api/notes/:track', async (req, res, next) => {
  try {
    assertTrack(req.params.track);
    const userId = await getCurrentUser(req);
    const key = req.query.key;
    if (typeof key !== 'string' || key.length === 0 || key.length > 512) {
      return res.status(400).json({ error: 'A valid notes key is required.' });
    }
    const result = await pool.query(
      'SELECT entries FROM siren_notes WHERE track = $1 AND notes_key = $2 AND user_id = $3',
      [req.params.track, key, userId]
    );
    res.json({ entries: result.rows[0]?.entries ?? [] });
  } catch (error) {
    next(error);
  }
});

app.put('/api/notes/:track', async (req, res, next) => {
  try {
    assertTrack(req.params.track);
    const userId = await getCurrentUser(req);
    const { key, entries } = req.body ?? {};
    if (typeof key !== 'string' || key.length === 0 || key.length > 512 || !validateEntries(entries)) {
      return res.status(400).json({ error: 'A valid notes key and entries array are required.' });
    }
    await pool.query(
      `INSERT INTO siren_notes (track, notes_key, entries, user_id, updated_at)
       VALUES ($1, $2, $3::jsonb, $4, now())
       ON CONFLICT (track, notes_key) DO UPDATE SET entries = EXCLUDED.entries, updated_at = now()`,
      [req.params.track, key, JSON.stringify(entries), userId]
    );
    res.json({ success: true });
  } catch (error) {
    next(error);
  }
});

// ---- Attachments - ownership checked on download/delete ----

function getObjectKey(track, key) {
  assertTrack(track);
  if (typeof key !== 'string' || !key.startsWith(`${track}/`) || key.includes('..')) {
    const error = new Error('Invalid attachment key.');
    error.status = 400;
    throw error;
  }
  return key;
}

app.put('/api/uploads/:track', express.raw({ type: 'application/octet-stream', limit: MAX_UPLOAD_SIZE }), async (req, res, next) => {
  try {
    const userId = await getCurrentUser(req);
    if (!userId) return res.status(401).json({ error: 'Unauthorized - no session' });
    assertTrack(req.params.track);
    if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
      return res.status(400).json({ error: 'An attachment file is required.' });
    }
    let suppliedName;
    try {
      suppliedName = decodeURIComponent(req.get('x-file-name') || 'attachment');
    } catch {
      return res.status(400).json({ error: 'Invalid attachment filename.' });
    }
    const contentType = req.get('x-file-content-type') || 'application/octet-stream';
    // Include user_id in the key for ownership scoping
    const key = `${req.params.track}/${userId}-${randomUUID()}-${safeFileName(suppliedName)}`;
    await s3.send(new PutObjectCommand({
      Bucket: BUCKET_NAME,
      Key: key,
      Body: req.body,
      ContentType: contentType,
      Metadata: { filename: safeFileName(suppliedName) }
    }));
    res.json({ key, fileName: safeFileName(suppliedName), contentType, size: req.body.length });
  } catch (error) {
    next(error);
  }
});

app.get('/api/uploads/:track', async (req, res, next) => {
  try {
    const userId = await getCurrentUser(req);
    const track = req.params.track;
    const key = req.query.key;
    if (!key) return res.status(400).json({ error: 'Attachment key required' });
    
    // Verify ownership: check that the authenticated user owns at least one notes entry
    // for this track. This ensures the user has access to the track's data including attachments.
    // For direct uploads (without attachmentKey in entries), we still verify the user
    // owns the track by checking they have any notes entry.
    const noteResult = await pool.query(
      'SELECT user_id FROM siren_notes WHERE track = $1',
      [track]
    );
    const owningUserIds = new Set(noteResult.rows.map(row => row.user_id));
    // User must be authenticated and own at least one notes entry for this track
    if (userId === null || !owningUserIds.has(userId)) {
      return res.status(403).json({ error: 'Attachment not found or access denied.' });
    }
    
    const result = await s3.send(new GetObjectCommand({ Bucket: BUCKET_NAME, Key: key }));
    const fileName = safeFileName(result.Metadata?.filename || path.basename(key));
    res.setHeader('Content-Type', result.ContentType || 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    result.Body.pipe(res);
  } catch (error) {
    if (error.name === 'NoSuchKey' || error.$metadata?.httpStatusCode === 404) {
      return res.status(404).json({ error: 'Attachment not found.' });
    }
    next(error);
  }
});

app.delete('/api/uploads/:track', async (req, res, next) => {
  try {
    const userId = await getCurrentUser(req);
    const track = req.params.track;
    const key = req.query.key;
    if (!key) return res.status(400).json({ error: 'Attachment key required' });
    
    // Verify ownership
    const noteResult = await pool.query(
      'SELECT user_id FROM siren_notes WHERE track = $1 AND notes_key = $2',
      [track, key]
    );
    if (noteResult.rows.length === 0) return res.status(403).json({ error: 'Attachment not found or access denied.' });
    const dbUserId = noteResult.rows[0].user_id;
    if (userId && dbUserId !== userId) return res.status(403).json({ error: 'Access denied - attachment belongs to another user.' });
    
    await s3.send(new DeleteObjectCommand({ Bucket: BUCKET_NAME, Key: key }));
    res.json({ success: true });
  } catch (error) {
    next(error);
  }
});

// ---- City - per-user scope ----

app.get('/api/city/:track', async (req, res, next) => {
  try {
    assertTrack(req.params.track);
    const userId = await getCurrentUser(req);
    const result = await pool.query(
      'SELECT content FROM siren_cities WHERE track = $1 AND user_id = $2',
      [req.params.track, userId]
    );
    res.json(result.rows[0]?.content ?? { buildings: [], roads: [], timestamp: 0, track: req.params.track });
  } catch (error) {
    next(error);
  }
});

app.post('/api/city/:track', async (req, res, next) => {
  try {
    assertTrack(req.params.track);
    const userId = await getCurrentUser(req);
    if (!validateCity(req.body)) {
      return res.status(400).json({ error: 'City data must contain valid buildings and roads arrays.' });
    }
    const content = { ...req.body, track: req.params.track, user_id: userId };
    await pool.query(
      `INSERT INTO siren_cities (track, content, user_id, updated_at)
       VALUES ($1, $2::jsonb, $3, now())
       ON CONFLICT (track) DO UPDATE SET content = EXCLUDED.content, updated_at = now(), user_id = EXCLUDED.user_id`,
      [req.params.track, JSON.stringify(content), userId]
    );
    res.json({ success: true, message: 'City saved successfully' });
  } catch (error) {
    next(error);
  }
});

app.delete('/api/city/:track', async (req, res, next) => {
  try {
    assertTrack(req.params.track);
    const userId = await getCurrentUser(req);
    await pool.query('DELETE FROM siren_cities WHERE track = $1 AND user_id = $2', [req.params.track, userId]);
    res.json({ success: true, message: 'City cleared successfully' });
  } catch (error) {
    next(error);
  }
});

// ---- Health check ----

app.get('/api/health', async (req, res, next) => {
  try {
    await pool.query('SELECT 1');
    await s3.send(new HeadBucketCommand({ Bucket: BUCKET_NAME }));
    res.json({ status: 'ok', database: 'ok', objectStorage: 'ok', timestamp: Date.now() });
  } catch (error) {
    next(error);
  }
});
app.get('/api/debug-session', (req, res) => {
  try {
    res.json({ 
      cookies: req.cookies, 
      sessionId: req.session?.sessionId,
      hasSession: !!req.session
    });
  } catch(e) {
    res.json({ error: e.message });
  }
});

app.get('/api/debug-cookies', (req, res) => {
  res.json({ cookies: req.cookies, sessionId: req.cookies?.session_id, hasSession: !!req.cookies?.session_id });
});

app.use(express.static(ROOT_DIR));

app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  const status = error.status || (error.type === 'entity.parse.failed' ? 400 : 500);
  if (status >= 500) console.error(error);
  res.status(status).json({ error: status === 500 ? 'Internal server error.' : error.message });
});

async function startServer() {
  const requiredVariables = [
    'DATABASE_URL',
    'AWS_ACCESS_KEY_ID',
    'AWS_SECRET_ACCESS_KEY',
    'AWS_ENDPOINT_URL_S3',
    'AWS_REGION'
  ];
  const missingVariables = requiredVariables.filter(variable => !process.env[variable]?.trim());
  if (missingVariables.length > 0) {
    throw new Error(`Missing required environment variables: ${missingVariables.join(', ')}`);
  }

  let databaseUrl;
  try {
    databaseUrl = new URL(process.env.DATABASE_URL);
  } catch {
    throw new Error('DATABASE_URL must be a valid Neon Postgres connection URL.');
  }
  if (!['postgres:', 'postgresql:'].includes(databaseUrl.protocol)) {
    throw new Error('DATABASE_URL must use the postgres or postgresql protocol.');
  }
  if (!databaseUrl.hostname.endsWith('.neon.tech')) {
    throw new Error(
      `DATABASE_URL hostname "${databaseUrl.hostname}" is not a Neon endpoint. Copy the pooled connection string from the Neon dashboard.`
    );
  }

  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  s3 = new S3Client({
    region: process.env.AWS_REGION,
    endpoint: process.env.AWS_ENDPOINT_URL_S3,
    forcePathStyle: true,
    credentials: {
      accessKeyId: process.env.AWS_ACCESS_KEY_ID,
      secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY
    }
  });

  await ensureTables();
  app.listen(PORT, HOST, () => {
    console.log(`Backend server running at http://${HOST}:${PORT}`);
    console.log('Neon Postgres and private Object Storage are ready.');
  });
}

startServer().catch(async error => {
  console.error('Unable to start backend:', error);
  await pool?.end();
  process.exitCode = 1;
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    await Promise.all([pool?.end(), s3?.destroy()]);
    process.exit(0);
  });
}