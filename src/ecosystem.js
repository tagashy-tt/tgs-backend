// TGS Creative Ecosystem API v1 (see docs/ECOSYSTEM_API.md): cloud projects, render queue, creator assets / marketplace catalog,
// community and developer console. Accounts are the TGS accounts of this backend (Bearer session token), not Supabase.
// What needs services that do not exist yet (file storage for packages and assets, render workers, marketplace payments and payouts)
// answers 501 feature_unavailable on purpose: the app treats 404/501 as "not available" and never fakes a success.
import crypto from 'node:crypto';
import express from 'express';
import { rateLimit } from './antiabuse.js';
import { userIdType } from './schema.js';

const ASSET_KINDS = ['lut', 'preset', 'overlay', 'transition', 'font', 'template', 'effect', 'resource', 'extension'];
const PRICE_TYPES = ['free', 'one_time', 'subscription'];
const PERMISSIONS = ['storage', 'network', 'media.read', 'media.write', 'clipboard', 'notifications', 'ui.overlay', 'workflow'];
const RENDER_OPS = ['upscale_image', 'enhance_video', 'interpolate_video', 'transcode', 'subtitles'];
const PROJECT_TYPES = ['video', 'photo', 'audio', 'mixed'];
const MAX_MANIFEST_BYTES = 256 * 1024;

const rid = (p) => `${p}_${crypto.randomBytes(9).toString('base64url')}`;
const num = (v, d, min, max) => { const n = Number(v); return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.trunc(n))) : d; };
const iso = (d) => (d ? new Date(d).toISOString() : null);
const enc = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
const dec = (s) => { try { return JSON.parse(Buffer.from(String(s), 'base64url').toString('utf8')); } catch { return null; } };

class ApiError extends Error {
  constructor(status, code, message, extra = {}) { super(message); this.status = status; this.apiCode = code; this.extra = extra; }
}
const fail = (status, code, message, extra) => { throw new ApiError(status, code, message, extra); };
const unavailable = (what) => fail(501, 'feature_unavailable', `${what} is not enabled on this server yet`);
const clean = (v, max) => String(v ?? '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim().slice(0, max);

export function createEcosystem({ pool, getUser, hasPremium, isOwner, env }) {
  const router = express.Router();
  const flag = (name) => String(env(name) || '').toLowerCase() === 'true';
  const limits = () => ({
    freeProjects: num(env('CLOUD_FREE_PROJECTS'), 3, 0, 1000),
    premiumProjects: num(env('CLOUD_PREMIUM_PROJECTS'), 200, 1, 100000),
    retentionDays: num(env('CLOUD_RETENTION_DAYS'), 30, 1, 365),
    maxJobsActive: num(env('RENDER_MAX_ACTIVE_JOBS'), 5, 1, 100),
  });

  let ready = null;
  function ensureSchema() {
    ready ??= userIdType(pool).then(async (T) => {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS public.eco_idempotency (
          user_id ${T} NOT NULL REFERENCES public.app_users(id) ON DELETE CASCADE, scope TEXT NOT NULL, key TEXT NOT NULL,
          status INTEGER NOT NULL, body JSONB NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), PRIMARY KEY (user_id, scope, key));
        CREATE TABLE IF NOT EXISTS public.cloud_projects (
          id TEXT PRIMARY KEY, user_id ${T} NOT NULL REFERENCES public.app_users(id) ON DELETE CASCADE, name TEXT NOT NULL, project_type TEXT NOT NULL,
          revision INTEGER NOT NULL DEFAULT 1, size_bytes INTEGER NOT NULL DEFAULT 0, manifest JSONB NOT NULL DEFAULT '{}',
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), deleted_at TIMESTAMPTZ);
        CREATE INDEX IF NOT EXISTS cloud_projects_user_idx ON public.cloud_projects (user_id, updated_at DESC, id);
        CREATE TABLE IF NOT EXISTS public.cloud_project_revisions (
          project_id TEXT NOT NULL REFERENCES public.cloud_projects(id) ON DELETE CASCADE, revision INTEGER NOT NULL, manifest JSONB NOT NULL,
          size_bytes INTEGER NOT NULL DEFAULT 0, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), PRIMARY KEY (project_id, revision));
        CREATE TABLE IF NOT EXISTS public.render_jobs (
          id TEXT PRIMARY KEY, user_id ${T} NOT NULL REFERENCES public.app_users(id) ON DELETE CASCADE, client_job_id TEXT, name TEXT NOT NULL,
          operation TEXT NOT NULL, asset_id TEXT, options JSONB NOT NULL DEFAULT '{}', status TEXT NOT NULL DEFAULT 'queued',
          progress INTEGER, error_code TEXT, output_asset_ids JSONB NOT NULL DEFAULT '[]',
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), finished_at TIMESTAMPTZ,
          UNIQUE (user_id, client_job_id));
        CREATE INDEX IF NOT EXISTS render_jobs_user_idx ON public.render_jobs (user_id, created_at DESC, id);
        CREATE TABLE IF NOT EXISTS public.creator_assets (
          id TEXT PRIMARY KEY, owner_id ${T} NOT NULL REFERENCES public.app_users(id) ON DELETE CASCADE, slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
          summary TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', kind TEXT NOT NULL, category TEXT NOT NULL DEFAULT '', version TEXT NOT NULL,
          price_type TEXT NOT NULL, price_minor INTEGER NOT NULL DEFAULT 0, currency TEXT NOT NULL DEFAULT 'USD',
          package_upload_id TEXT, sha256 TEXT, permissions JSONB NOT NULL DEFAULT '[]', license TEXT NOT NULL DEFAULT '', changelog TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT 'draft', rating_average NUMERIC(3,2), rating_count INTEGER NOT NULL DEFAULT 0, downloads INTEGER NOT NULL DEFAULT 0,
          rejection_reason TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
        CREATE INDEX IF NOT EXISTS creator_assets_pub_idx ON public.creator_assets (status, created_at DESC, id);
        CREATE TABLE IF NOT EXISTS public.dev_validations (
          id TEXT PRIMARY KEY, user_id ${T} NOT NULL REFERENCES public.app_users(id) ON DELETE CASCADE, asset_id TEXT, digest TEXT NOT NULL,
          ok BOOLEAN NOT NULL, report JSONB NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
        CREATE TABLE IF NOT EXISTS public.community_posts (
          id TEXT PRIMARY KEY, user_id ${T} NOT NULL REFERENCES public.app_users(id) ON DELETE CASCADE, body TEXT NOT NULL, asset_refs JSONB NOT NULL DEFAULT '[]',
          status TEXT NOT NULL DEFAULT 'published', created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
        CREATE INDEX IF NOT EXISTS community_posts_idx ON public.community_posts (status, created_at DESC, id);
        CREATE TABLE IF NOT EXISTS public.community_reports (
          post_id TEXT NOT NULL REFERENCES public.community_posts(id) ON DELETE CASCADE, reporter_id ${T} NOT NULL REFERENCES public.app_users(id) ON DELETE CASCADE,
          reason TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), PRIMARY KEY (post_id, reporter_id));
        CREATE TABLE IF NOT EXISTS public.community_follows (
          follower_id ${T} NOT NULL REFERENCES public.app_users(id) ON DELETE CASCADE, followee_id ${T} NOT NULL REFERENCES public.app_users(id) ON DELETE CASCADE,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), PRIMARY KEY (follower_id, followee_id));
        CREATE TABLE IF NOT EXISTS public.marketplace_purchases (
          id TEXT PRIMARY KEY, user_id ${T} NOT NULL REFERENCES public.app_users(id) ON DELETE CASCADE, asset_id TEXT NOT NULL REFERENCES public.creator_assets(id),
          amount_minor INTEGER NOT NULL DEFAULT 0, currency TEXT NOT NULL DEFAULT 'USD', status TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          UNIQUE (user_id, asset_id));
      `);
    }).catch((e) => { ready = null; throw e; });
    return ready;
  }

  // every answer carries a requestId; errors use the contract shape {error, message, requestId}
  router.use('/', (req, res, next) => {
    req.requestId = rid('req');
    res.setHeader('X-Request-Id', req.requestId);
    res.ok = (data, status = 200) => res.status(status).json({ data, requestId: req.requestId });
    next();
  });
  const wrap = (fn) => async (req, res, next) => { try { await ensureSchema(); await fn(req, res); } catch (e) { next(e); } };
  const auth = [getUser];
  const lim = (name, max, windowMs = 60_000) => rateLimit({ name: `eco-${name}`, windowMs, max, key: (r) => r.user?.id || r.ip });

  // Idempotency-Key: the first answer is stored and replayed for the same user + route + key
  async function idempotent(req, res, scope, run) {
    const key = String(req.headers['idempotency-key'] || '');
    if (key.length < 8 || key.length > 128) fail(400, 'idempotency_key_required', 'Idempotency-Key header (8-128 chars) is required');
    const scoped = `${req.method} ${scope}`;
    const prev = (await pool.query(`SELECT status, body FROM eco_idempotency WHERE user_id = $1 AND scope = $2 AND key = $3`, [req.user.id, scoped, key])).rows[0];
    if (prev) { res.setHeader('Idempotent-Replay', 'true'); return res.status(prev.status).json(prev.body); }
    const out = await run();
    const body = { data: out.data, requestId: req.requestId };
    await pool.query(`INSERT INTO eco_idempotency (user_id, scope, key, status, body) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`, [req.user.id, scoped, key, out.status || 200, JSON.stringify(body)]);
    return res.status(out.status || 200).json(body);
  }

  /* ---------- 1. Cloud projects ---------- */
  const projectDto = (r) => ({ id: r.id, name: r.name, projectType: r.project_type, revision: r.revision, sizeBytes: r.size_bytes, createdAt: iso(r.created_at), updatedAt: iso(r.updated_at) });
  const manifestOf = (m) => {
    if (!m || typeof m !== 'object' || Array.isArray(m)) fail(400, 'invalid_manifest', 'manifest must be an object');
    const text = JSON.stringify(m);
    if (Buffer.byteLength(text) > MAX_MANIFEST_BYTES) fail(413, 'manifest_too_large', `manifest is limited to ${MAX_MANIFEST_BYTES} bytes`);
    return { text, size: Buffer.byteLength(text) };
  };

  router.get('/cloud/projects', ...auth, lim('projects-read', 60), wrap(async (req, res) => {
    const limit = num(req.query.limit, 20, 1, 50);
    const c = req.query.cursor ? dec(req.query.cursor) : null;
    const rows = (await pool.query(
      `SELECT * FROM cloud_projects WHERE user_id = $1 AND deleted_at IS NULL ${c ? 'AND (updated_at, id) < ($3::timestamptz, $4)' : ''} ORDER BY updated_at DESC, id DESC LIMIT $2`,
      c ? [req.user.id, limit + 1, c.t, c.i] : [req.user.id, limit + 1])).rows;
    const page = rows.slice(0, limit);
    res.ok({ items: page.map(projectDto), nextCursor: rows.length > limit ? enc({ t: iso(page.at(-1).updated_at), i: page.at(-1).id }) : null });
  }));

  router.post('/cloud/projects', ...auth, lim('projects-write', 20), wrap(async (req, res) => {
    const name = clean(req.body?.name, 120);
    if (!name) fail(400, 'invalid_name', 'name is required');
    const projectType = String(req.body?.projectType || 'video');
    if (!PROJECT_TYPES.includes(projectType)) fail(400, 'invalid_project_type', `projectType must be one of ${PROJECT_TYPES.join(', ')}`);
    const m = manifestOf(req.body?.manifest ?? {});
    const L = limits();
    const premium = await hasPremium(req.user);
    const count = Number((await pool.query(`SELECT count(*) AS n FROM cloud_projects WHERE user_id = $1 AND deleted_at IS NULL`, [req.user.id])).rows[0].n);
    if (count >= (premium ? L.premiumProjects : L.freeProjects)) fail(403, 'project_limit', premium ? 'Project limit reached' : 'Free accounts can keep a few cloud projects; Premium has more', { limit: premium ? L.premiumProjects : L.freeProjects });
    const id = rid('prj');
    const row = (await pool.query(
      `INSERT INTO cloud_projects (id, user_id, name, project_type, size_bytes, manifest) VALUES ($1,$2,$3,$4,$5,$6::jsonb) RETURNING *`, [id, req.user.id, name, projectType, m.size, m.text])).rows[0];
    await pool.query(`INSERT INTO cloud_project_revisions (project_id, revision, manifest, size_bytes) VALUES ($1,1,$2::jsonb,$3)`, [id, m.text, m.size]);
    res.ok(projectDto(row), 201);
  }));

  router.post('/cloud/projects/:projectId/revisions', ...auth, lim('projects-write', 20), wrap(async (req, res) => {
    await idempotent(req, res, `/cloud/projects/${req.params.projectId}/revisions`, async () => {
      const base = Number(req.body?.baseRevision);
      if (!Number.isInteger(base) || base < 1) fail(400, 'invalid_base_revision', 'baseRevision is required');
      const m = manifestOf(req.body?.manifest);
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const cur = (await client.query(`SELECT * FROM cloud_projects WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL FOR UPDATE`, [req.params.projectId, req.user.id])).rows[0];
        if (!cur) fail(404, 'not_found', 'Project not found');
        if (cur.revision !== base) fail(409, 'revision_conflict', 'The project has a newer revision', { currentRevision: cur.revision });
        const next = cur.revision + 1;
        await client.query(`INSERT INTO cloud_project_revisions (project_id, revision, manifest, size_bytes) VALUES ($1,$2,$3::jsonb,$4)`, [cur.id, next, m.text, m.size]);
        const upd = (await client.query(`UPDATE cloud_projects SET revision = $2, manifest = $3::jsonb, size_bytes = $4, updated_at = NOW() WHERE id = $1 RETURNING *`, [cur.id, next, m.text, m.size])).rows[0];
        // keep only the 20 newest revisions
        await client.query(`DELETE FROM cloud_project_revisions WHERE project_id = $1 AND revision <= $2`, [cur.id, next - 20]);
        await client.query('COMMIT');
        return { status: 201, data: projectDto(upd) };
      } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; } finally { client.release(); }
    });
  }));

  router.post('/cloud/projects/:projectId/restore', ...auth, lim('projects-read', 30), wrap(async (req, res) => {
    const revision = Number(req.body?.revision);
    if (!Number.isInteger(revision) || revision < 1) fail(400, 'invalid_revision', 'revision is required');
    const row = (await pool.query(
      `SELECT r.manifest, r.size_bytes, r.created_at FROM cloud_project_revisions r JOIN cloud_projects p ON p.id = r.project_id
        WHERE p.id = $1 AND p.user_id = $2 AND p.deleted_at IS NULL AND r.revision = $3`, [req.params.projectId, req.user.id, revision])).rows[0];
    if (!row) fail(404, 'not_found', 'Revision not found');
    const digest = crypto.createHash('sha256').update(JSON.stringify(row.manifest)).digest('hex');
    // there is no asset storage yet, so a restore carries the manifest only; assets stay on the device
    res.ok({ revision, manifest: row.manifest, sizeBytes: row.size_bytes, sha256: digest, contentType: 'application/json', assets: [], createdAt: iso(row.created_at) });
  }));

  router.delete('/cloud/projects/:projectId', ...auth, lim('projects-write', 20), wrap(async (req, res) => {
    const r = await pool.query(`UPDATE cloud_projects SET deleted_at = NOW() WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL RETURNING id`, [req.params.projectId, req.user.id]);
    if (!r.rowCount) fail(404, 'not_found', 'Project not found');
    res.ok({ id: r.rows[0].id, deleted: true, purgeAfterDays: limits().retentionDays });
  }));

  /* ---------- 2. Render queue ---------- */
  const jobDto = (r) => ({
    id: r.id, name: r.name, status: r.status, progress: r.progress, operation: r.operation, createdAt: iso(r.created_at), updatedAt: iso(r.updated_at),
    finishedAt: iso(r.finished_at), canCancel: ['queued', 'validating', 'running', 'paused'].includes(r.status), outputAssetIds: r.output_asset_ids, errorCode: r.error_code,
  });

  router.get('/render/jobs', ...auth, lim('jobs-read', 120), wrap(async (req, res) => {
    const limit = num(req.query.limit, 20, 1, 50);
    const c = req.query.cursor ? dec(req.query.cursor) : null;
    const rows = (await pool.query(
      `SELECT * FROM render_jobs WHERE user_id = $1 ${c ? 'AND (created_at, id) < ($3::timestamptz, $4)' : ''} ORDER BY created_at DESC, id DESC LIMIT $2`,
      c ? [req.user.id, limit + 1, c.t, c.i] : [req.user.id, limit + 1])).rows;
    const page = rows.slice(0, limit);
    res.ok({ items: page.map(jobDto), nextCursor: rows.length > limit ? enc({ t: iso(page.at(-1).created_at), i: page.at(-1).id }) : null });
  }));

  router.post('/render/jobs', ...auth, lim('jobs-write', 20), wrap(async (req, res) => {
    // jobs are only accepted when render workers exist; otherwise they would sit in "queued" forever
    if (!flag('RENDER_QUEUE_ENABLED')) unavailable('The render queue');
    await idempotent(req, res, '/render/jobs', async () => {
      const operation = String(req.body?.operation || '');
      if (!RENDER_OPS.includes(operation)) fail(400, 'invalid_operation', `operation must be one of ${RENDER_OPS.join(', ')}`);
      const assetId = clean(req.body?.assetId, 120);
      if (!assetId) fail(400, 'invalid_asset', 'assetId is required');
      const options = req.body?.options && typeof req.body.options === 'object' && !Array.isArray(req.body.options) ? req.body.options : {};
      if (JSON.stringify(options).length > 8000) fail(413, 'options_too_large', 'options are too large');
      const L = limits();
      if (Number((await pool.query(`SELECT count(*) AS n FROM render_jobs WHERE user_id = $1 AND status IN ('queued','validating','running','paused')`, [req.user.id])).rows[0].n) >= L.maxJobsActive) {
        fail(429, 'too_many_jobs', 'Too many active render jobs');
      }
      if (operation !== 'upscale_image' && !(await hasPremium(req.user))) fail(403, 'premium_required', 'This operation needs Premium');
      const row = (await pool.query(
        `INSERT INTO render_jobs (id, user_id, client_job_id, name, operation, asset_id, options) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb)
         ON CONFLICT (user_id, client_job_id) DO UPDATE SET updated_at = render_jobs.updated_at RETURNING *`,
        [rid('job'), req.user.id, clean(req.body?.clientJobId, 120) || null, clean(req.body?.name, 120) || `${operation}`, operation, assetId, JSON.stringify(options)])).rows[0];
      return { status: 202, data: jobDto(row) };
    });
  }));

  router.get('/render/jobs/:jobId', ...auth, lim('jobs-read', 240), wrap(async (req, res) => {
    const r = (await pool.query(`SELECT * FROM render_jobs WHERE id = $1 AND user_id = $2`, [req.params.jobId, req.user.id])).rows[0];
    if (!r) fail(404, 'not_found', 'Job not found');
    res.ok(jobDto(r));
  }));

  router.post('/render/jobs/:jobId/cancel', ...auth, lim('jobs-write', 30), wrap(async (req, res) => {
    const r = (await pool.query(
      `UPDATE render_jobs SET status = CASE WHEN status IN ('queued','validating','running','paused') THEN 'cancelled' ELSE status END,
              finished_at = CASE WHEN status IN ('queued','validating','running','paused') THEN NOW() ELSE finished_at END, updated_at = NOW()
        WHERE id = $1 AND user_id = $2 RETURNING *`, [req.params.jobId, req.user.id])).rows[0];
    if (!r) fail(404, 'not_found', 'Job not found');
    res.ok(jobDto(r)); // idempotent: a finished job is returned as it is
  }));

  /* ---------- 3. Creator assets and catalog ---------- */
  const publicAsset = (r) => ({
    id: r.id, slug: r.slug, name: r.name, kind: r.kind, category: r.category, summary: r.summary, description: r.description, version: r.version,
    creator: { id: r.owner_id, displayName: String(r.owner_email || 'Creator').split('@')[0].slice(0, 24), verified: !!r.verified },
    priceType: r.price_type, priceMinor: r.price_minor, currency: r.currency, status: r.status, permissions: r.permissions,
    ratingAverage: r.rating_average === null ? null : Number(r.rating_average), ratingCount: r.rating_count, downloads: r.downloads, updatedAt: iso(r.updated_at),
  });
  const ownAsset = (r) => ({ ...publicAsset(r), sha256: r.sha256, packageUploadId: r.package_upload_id, changelog: r.changelog, rejectionReason: r.rejection_reason, createdAt: iso(r.created_at) });
  const assetSql = `SELECT a.*, u.email AS owner_email, (u.role = 'owner') AS verified FROM creator_assets a JOIN app_users u ON u.id = a.owner_id`;

  router.get('/marketplace/assets', lim('catalog', 120), wrap(async (req, res) => {
    const limit = num(req.query.limit, 20, 1, 50);
    const args = [limit + 1];
    const where = [`a.status = 'published'`];
    if (req.query.q) { args.push(`%${clean(req.query.q, 80).replace(/[%_\\]/g, '\\$&')}%`); where.push(`(a.name ILIKE $${args.length} OR a.summary ILIKE $${args.length})`); }
    if (req.query.category) { args.push(clean(req.query.category, 40)); where.push(`(a.category = $${args.length} OR a.kind = $${args.length})`); }
    if (req.query.kind) { args.push(clean(req.query.kind, 40)); where.push(`a.kind = $${args.length}`); }
    if (req.query.priceType) { args.push(clean(req.query.priceType, 20)); where.push(`a.price_type = $${args.length}`); }
    const c = req.query.cursor ? dec(req.query.cursor) : null;
    if (c) { args.push(c.t, c.i); where.push(`(a.created_at, a.id) < ($${args.length - 1}::timestamptz, $${args.length})`); }
    const rows = (await pool.query(`${assetSql} WHERE ${where.join(' AND ')} ORDER BY a.created_at DESC, a.id DESC LIMIT $1`, args)).rows;
    const page = rows.slice(0, limit);
    res.ok({ items: page.map(publicAsset), nextCursor: rows.length > limit ? enc({ t: iso(page.at(-1).created_at), i: page.at(-1).id }) : null });
  }));

  router.get('/marketplace/assets/:assetId', lim('catalog', 120), wrap(async (req, res) => {
    const r = (await pool.query(`${assetSql} WHERE a.status = 'published' AND (a.id = $1 OR a.slug = $1)`, [req.params.assetId])).rows[0];
    if (!r) fail(404, 'not_found', 'Asset not found');
    res.ok(publicAsset(r));
  }));

  function validateAssetBody(b) {
    const name = clean(b.name, 80), slug = clean(b.slug, 60).toLowerCase(), summary = clean(b.summary, 200), description = clean(b.description, 5000);
    if (name.length < 3) fail(400, 'invalid_name', 'name needs at least 3 characters');
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) fail(400, 'invalid_slug', 'slug: lowercase letters, digits and hyphens');
    if (summary.length < 10) fail(400, 'invalid_summary', 'summary needs at least 10 characters');
    if (!ASSET_KINDS.includes(b.kind)) fail(400, 'invalid_kind', `kind must be one of ${ASSET_KINDS.join(', ')}`);
    if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(String(b.version || ''))) fail(400, 'invalid_version', 'version must look like 1.0.0');
    if (!PRICE_TYPES.includes(b.priceType)) fail(400, 'invalid_price_type', `priceType must be one of ${PRICE_TYPES.join(', ')}`);
    const priceMinor = Number(b.priceMinor ?? 0);
    if (!Number.isInteger(priceMinor) || priceMinor < 0 || priceMinor > 1_000_000) fail(400, 'invalid_price', 'priceMinor must be an integer number of cents');
    if ((b.priceType === 'free') !== (priceMinor === 0)) fail(400, 'invalid_price', 'free items cost 0; paid items need a price above 0');
    if (priceMinor > 0 && priceMinor < 99) fail(400, 'invalid_price', 'the minimum price is 99 cents');
    const currency = String(b.currency || 'USD').toUpperCase();
    if (!/^[A-Z]{3}$/.test(currency)) fail(400, 'invalid_currency', 'currency must be a 3-letter code');
    const perms = Array.isArray(b.requestedPermissions) ? [...new Set(b.requestedPermissions.map(String))] : [];
    const bad = perms.filter((p) => !PERMISSIONS.includes(p));
    if (bad.length) fail(400, 'invalid_permissions', `unknown permissions: ${bad.join(', ')}`);
    const sha = b.sha256 ? String(b.sha256).toLowerCase() : null;
    if (sha && !/^[a-f0-9]{64}$/.test(sha)) fail(400, 'invalid_sha256', 'sha256 must be 64 hex characters');
    if (!clean(b.license, 400)) fail(400, 'license_required', 'a license declaration is required');
    if (b.ownershipAttestation !== true) fail(400, 'ownership_required', 'ownershipAttestation must be true: you confirm you own or may sell this work');
    return { name, slug, summary, description, kind: b.kind, category: clean(b.category, 40), version: b.version, priceType: b.priceType, priceMinor, currency, perms, sha, license: clean(b.license, 400), packageUploadId: b.packageUploadId ? clean(b.packageUploadId, 120) : null };
  }

  router.post('/creator/assets', ...auth, lim('creator-write', 20), wrap(async (req, res) => {
    await idempotent(req, res, '/creator/assets', async () => {
      const a = validateAssetBody(req.body || {});
      if (Number((await pool.query(`SELECT count(*) AS n FROM creator_assets WHERE owner_id = $1 AND status IN ('draft','pending_review')`, [req.user.id])).rows[0].n) >= 20) fail(429, 'too_many_drafts', 'Too many open submissions');
      try {
        const r = (await pool.query(
          `INSERT INTO creator_assets (id, owner_id, slug, name, summary, description, kind, category, version, price_type, price_minor, currency, package_upload_id, sha256, permissions, license)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb,$16) RETURNING *`,
          [rid('asset'), req.user.id, a.slug, a.name, a.summary, a.description, a.kind, a.category, a.version, a.priceType, a.priceMinor, a.currency, a.packageUploadId, a.sha, JSON.stringify(a.perms), a.license])).rows[0];
        return { status: 201, data: ownAsset({ ...r, owner_email: req.user.email }) };
      } catch (e) { if (e.code === '23505') fail(409, 'slug_taken', 'That slug is already used'); throw e; }
    });
  }));

  router.get('/creator/assets', ...auth, lim('creator-read', 60), wrap(async (req, res) => {
    const rows = (await pool.query(`${assetSql} WHERE a.owner_id = $1 ORDER BY a.created_at DESC LIMIT 100`, [req.user.id])).rows;
    res.ok({ items: rows.map(ownAsset), nextCursor: null });
  }));

  router.post('/creator/assets/:assetId/submit', ...auth, lim('creator-write', 20), wrap(async (req, res) => {
    await idempotent(req, res, `/creator/assets/${req.params.assetId}/submit`, async () => {
      const r = (await pool.query(`SELECT * FROM creator_assets WHERE id = $1 AND owner_id = $2`, [req.params.assetId, req.user.id])).rows[0];
      if (!r) fail(404, 'not_found', 'Asset not found');
      if (!['draft', 'rejected'].includes(r.status)) fail(409, 'invalid_state', `A ${r.status} submission cannot be submitted again`);
      if (r.status === 'rejected' && !clean(req.body?.changelog, 2000)) fail(400, 'changelog_required', 'A resubmission needs an updated version and a changelog');
      // paid or not, nothing is reviewed without its package: without file storage the package cannot be uploaded yet
      if (!r.package_upload_id || !r.sha256) fail(409, 'package_required', 'Upload the package (and give its SHA-256) before submitting. Package uploads are not enabled on this server yet');
      const u = (await pool.query(`UPDATE creator_assets SET status = 'pending_review', changelog = COALESCE(NULLIF($2,''), changelog), rejection_reason = NULL, updated_at = NOW() WHERE id = $1 RETURNING *`, [r.id, clean(req.body?.changelog, 2000)])).rows[0];
      return { data: ownAsset({ ...u, owner_email: req.user.email }) };
    });
  }));

  // owner-only moderation
  router.post('/admin/marketplace/assets/:assetId/review', ...auth, wrap(async (req, res) => {
    if (!isOwner(req.user)) fail(403, 'forbidden', 'Owner only');
    const decision = String(req.body?.decision || '');
    if (!['approve', 'reject'].includes(decision)) fail(400, 'invalid_decision', 'decision must be approve or reject');
    const r = (await pool.query(`UPDATE creator_assets SET status = $2, rejection_reason = $3, updated_at = NOW() WHERE id = $1 AND status = 'pending_review' RETURNING *`,
      [req.params.assetId, decision === 'approve' ? 'published' : 'rejected', decision === 'reject' ? clean(req.body?.reason, 500) || 'Rejected' : null])).rows[0];
    if (!r) fail(404, 'not_found', 'No submission pending review with that id');
    console.log(`[audit] marketplace ${decision} asset=${r.id} by=${req.user.id}`);
    res.ok(ownAsset({ ...r, owner_email: '' }));
  }));

  router.post('/marketplace/assets/:assetId/checkout', ...auth, lim('checkout', 10), wrap(async (req, res) => {
    await idempotent(req, res, `/marketplace/assets/${req.params.assetId}/checkout`, async () => {
      const a = (await pool.query(`SELECT * FROM creator_assets WHERE id = $1 AND status = 'published'`, [req.params.assetId])).rows[0];
      if (!a) fail(404, 'not_found', 'Asset not found');
      if (a.owner_id === req.user.id) fail(409, 'own_asset', 'You cannot buy your own asset');
      if (a.price_type !== 'free') unavailable('Paid checkout'); // payments, tax, split 85/15, webhook and ledger need the provider account; not enabled yet
      const id = rid('chk');
      await pool.query(`INSERT INTO marketplace_purchases (id, user_id, asset_id, amount_minor, currency, status) VALUES ($1,$2,$3,0,$4,'granted') ON CONFLICT (user_id, asset_id) DO NOTHING`, [id, req.user.id, a.id, a.currency]);
      await pool.query(`UPDATE creator_assets SET downloads = downloads + 1 WHERE id = $1`, [a.id]);
      return { data: { checkoutId: id, status: 'granted', checkoutUrl: null } };
    });
  }));

  router.post('/webhooks/marketplace-payments', (req, res) => res.status(501).json({ error: 'feature_unavailable', message: 'Marketplace payments are not enabled', requestId: req.requestId }));
  router.get('/creator/earnings', ...auth, lim('creator-read', 60), wrap(async (req, res) => {
    // no paid sales exist yet, so every amount is zero; the shape is the one of the contract
    res.ok({ currency: 'USD', grossMinor: 0, refundsMinor: 0, feeBaseMinor: 0, platformFeeMinor: 0, processorFeesMinor: 0, creatorNetMinor: 0, pendingMinor: 0, availableMinor: 0, paidMinor: 0, salesCount: 0, split: { creatorBps: 8500, platformBps: 1500 }, payoutsEnabled: false });
  }));
  router.get('/creator/payouts', ...auth, lim('creator-read', 60), wrap(async (_req, res) => res.ok({ items: [], nextCursor: null })));
  router.post('/creator/payout-account', ...auth, wrap(async () => unavailable('Creator payouts')));

  /* ---------- 4. Community ---------- */
  const postDto = (r) => ({ id: r.id, body: r.body, assetRefs: r.asset_refs, createdAt: iso(r.created_at), author: { id: r.user_id, displayName: String(r.email || 'user').split('@')[0].slice(0, 24) } });
  const postSql = `SELECT p.*, u.email FROM community_posts p JOIN app_users u ON u.id = p.user_id`;

  router.get('/community/feed', lim('feed', 120), wrap(async (req, res) => {
    const limit = num(req.query.limit, 20, 1, 50);
    const c = req.query.cursor ? dec(req.query.cursor) : null;
    const rows = (await pool.query(`${postSql} WHERE p.status = 'published' ${c ? 'AND (p.created_at, p.id) < ($2::timestamptz, $3)' : ''} ORDER BY p.created_at DESC, p.id DESC LIMIT $1`, c ? [limit + 1, c.t, c.i] : [limit + 1])).rows;
    const page = rows.slice(0, limit);
    res.ok({ items: page.map(postDto), nextCursor: rows.length > limit ? enc({ t: iso(page.at(-1).created_at), i: page.at(-1).id }) : null });
  }));

  router.post('/community/posts', ...auth, lim('post', 5, 60_000), wrap(async (req, res) => {
    const body = clean(req.body?.body ?? req.body?.text, 2000);
    if (body.length < 2) fail(400, 'invalid_body', 'The post needs some text');
    if ((body.match(/https?:\/\//gi) || []).length > 2) fail(400, 'too_many_links', 'Posts can include at most 2 links');
    const refs = Array.isArray(req.body?.assetRefs) ? req.body.assetRefs.slice(0, 4).map((x) => clean(x, 120)).filter(Boolean) : [];
    const daily = Number((await pool.query(`SELECT count(*) AS n FROM community_posts WHERE user_id = $1 AND created_at > NOW() - INTERVAL '1 day'`, [req.user.id])).rows[0].n);
    if (daily >= 30) fail(429, 'daily_limit', 'Daily post limit reached');
    const r = (await pool.query(`INSERT INTO community_posts (id, user_id, body, asset_refs) VALUES ($1,$2,$3,$4::jsonb) RETURNING *`, [rid('post'), req.user.id, body, JSON.stringify(refs)])).rows[0];
    res.ok(postDto({ ...r, email: req.user.email }), 201);
  }));

  router.post('/community/posts/:postId/report', ...auth, lim('report', 10), wrap(async (req, res) => {
    const reason = clean(req.body?.reason, 300) || 'unspecified';
    const p = (await pool.query(`SELECT id FROM community_posts WHERE id = $1 AND status = 'published'`, [req.params.postId])).rows[0];
    if (!p) fail(404, 'not_found', 'Post not found');
    await pool.query(`INSERT INTO community_reports (post_id, reporter_id, reason) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [p.id, req.user.id, reason]);
    const n = Number((await pool.query(`SELECT count(*) AS n FROM community_reports WHERE post_id = $1`, [p.id])).rows[0].n);
    if (n >= 3) await pool.query(`UPDATE community_posts SET status = 'held' WHERE id = $1 AND status = 'published'`, [p.id]); // three reports hold it for review
    res.ok({ reported: true }); // never tells who reported
  }));

  router.post('/community/users/:userId/follow', ...auth, lim('follow', 30), wrap(async (req, res) => {
    const target = String(req.params.userId);
    if (target === String(req.user.id)) fail(400, 'invalid_target', 'You cannot follow yourself');
    const exists = (await pool.query(`SELECT 1 FROM app_users WHERE id::text = $1`, [target])).rowCount;
    if (!exists) fail(404, 'not_found', 'User not found');
    const following = req.body?.following !== false; // {following:false} unfollows
    if (following) await pool.query(`INSERT INTO community_follows (follower_id, followee_id) VALUES ($1, $2::${await userIdType(pool)}) ON CONFLICT DO NOTHING`, [req.user.id, target]);
    else await pool.query(`DELETE FROM community_follows WHERE follower_id = $1 AND followee_id::text = $2`, [req.user.id, target]);
    res.ok({ userId: target, following });
  }));

  router.post('/admin/community/posts/:postId/moderate', ...auth, wrap(async (req, res) => {
    if (!isOwner(req.user)) fail(403, 'forbidden', 'Owner only');
    const status = req.body?.action === 'restore' ? 'published' : 'removed';
    const r = await pool.query(`UPDATE community_posts SET status = $2 WHERE id = $1 RETURNING id, status`, [req.params.postId, status]);
    if (!r.rowCount) fail(404, 'not_found', 'Post not found');
    console.log(`[audit] community ${status} post=${req.params.postId} by=${req.user.id}`);
    res.ok(r.rows[0]);
  }));

  /* ---------- 5. Developer console ---------- */
  router.get('/developer/overview', ...auth, lim('dev', 60), wrap(async (_req, res) => {
    res.ok({ status: 'available', apiVersion: 'v1', features: ['manifest-validation', 'marketplace-submission'], unavailable: ['signature-check', 'sandbox-analysis', 'builds'] });
  }));

  router.post('/developer/extensions/validate', ...auth, lim('dev', 20), wrap(async (req, res) => {
    const m = req.body?.manifest;
    if (!m || typeof m !== 'object' || Array.isArray(m)) fail(400, 'invalid_manifest', 'manifest (object) is required; the package itself is not executed or uploaded here');
    const text = JSON.stringify(m);
    if (Buffer.byteLength(text) > 64 * 1024) fail(413, 'manifest_too_large', 'manifest is too large');
    const errors = [], warnings = [];
    for (const f of ['name', 'version', 'entry']) if (!m[f]) errors.push(`missing field: ${f}`);
    if (m.version && !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(String(m.version))) errors.push('version must look like 1.0.0');
    const perms = Array.isArray(m.permissions) ? m.permissions.map(String) : [];
    const unknown = perms.filter((p) => !PERMISSIONS.includes(p));
    if (unknown.length) errors.push(`unknown permissions: ${unknown.join(', ')}`);
    for (const risky of ['network', 'storage', 'clipboard']) if (perms.includes(risky)) warnings.push(`requests "${risky}": explain why in the description, reviewers will ask`);
    if (/(\.\.\/|^\/|[a-z]:\\)/i.test(String(m.entry || ''))) errors.push('entry must be a relative path inside the package');
    if (m.scripts || m.exec || m.command) errors.push('manifests cannot declare shell commands or scripts to run');
    const digest = crypto.createHash('sha256').update(text).digest('hex');
    const ok = errors.length === 0;
    const id = rid('val');
    const assetId = req.body?.assetId ? clean(req.body.assetId, 120) : null;
    await pool.query(`INSERT INTO dev_validations (id, user_id, asset_id, digest, ok, report) VALUES ($1,$2,$3,$4,$5,$6::jsonb)`, [id, req.user.id, assetId, digest, ok, JSON.stringify({ errors, warnings, permissions: perms })]);
    res.ok({ id, ok, digest, errors, warnings, requestedPermissions: perms, analysis: 'static-manifest-only' });
  }));

  router.get('/developer/extensions/:extensionId/builds', ...auth, wrap(async () => unavailable('Build workers')));

  router.post('/developer/extensions/:extensionId/publish', ...auth, lim('dev', 10), wrap(async (req, res) => {
    await idempotent(req, res, `/developer/extensions/${req.params.extensionId}/publish`, async () => {
      const a = (await pool.query(`SELECT * FROM creator_assets WHERE id = $1 AND owner_id = $2`, [req.params.extensionId, req.user.id])).rows[0];
      if (!a) fail(404, 'not_found', 'Extension not found');
      if (!['draft', 'rejected'].includes(a.status)) fail(409, 'invalid_state', `A ${a.status} extension cannot be published again`);
      if (!clean(req.body?.changelog, 2000)) fail(400, 'changelog_required', 'changelog is required');
      const v = (await pool.query(`SELECT ok FROM dev_validations WHERE user_id = $1 AND asset_id = $2 ORDER BY created_at DESC LIMIT 1`, [req.user.id, a.id])).rows[0];
      if (!v?.ok) fail(409, 'validation_required', 'Pass a successful validation for this extension first');
      if (!a.package_upload_id || !a.sha256) fail(409, 'package_required', 'The package must be uploaded first. Package uploads are not enabled on this server yet');
      const u = (await pool.query(`UPDATE creator_assets SET status = 'pending_review', changelog = $2, updated_at = NOW() WHERE id = $1 RETURNING *`, [a.id, clean(req.body.changelog, 2000)])).rows[0];
      return { status: 202, data: { ...ownAsset({ ...u, owner_email: req.user.email }), message: 'Sent for moderation; it is not public until approved' } };
    });
  }));

  router.post('/uploads/init', ...auth, wrap(async () => unavailable('Signed uploads')));

  // errors of this router use the contract shape
  router.use((err, req, res, next) => {
    if (err instanceof ApiError) {
      if (err.status === 429 && err.extra?.retryAfter) res.setHeader('Retry-After', String(err.extra.retryAfter));
      return res.status(err.status).json({ error: err.apiCode, message: err.message, requestId: req.requestId, ...err.extra });
    }
    // authentication, rate limits and the rest keep the backend's usual answer, plus the request id
    const status = Number(err.status) || 500;
    if (status >= 500) { console.error(`[ecosystem] ${req.method} ${req.path}:`, err.code || '', err.message); return res.status(500).json({ error: 'internal_error', message: 'Internal server error', requestId: req.requestId }); }
    return res.status(status).json({ error: err.code || (status === 401 ? 'unauthenticated' : 'error'), message: err.message, requestId: req.requestId });
  });

  // rows deleted by the person are purged after the retention period
  async function purge() {
    try { await ensureSchema(); await pool.query(`DELETE FROM cloud_projects WHERE deleted_at IS NOT NULL AND deleted_at < NOW() - ($1 || ' days')::interval`, [String(limits().retentionDays)]); await pool.query(`DELETE FROM eco_idempotency WHERE created_at < NOW() - INTERVAL '2 days'`); } catch (e) { console.error('[ecosystem] purge:', e.message); }
  }
  const timer = setInterval(purge, 6 * 3600 * 1000); timer.unref?.();
  setTimeout(purge, 60_000).unref?.();

  return router;
}
