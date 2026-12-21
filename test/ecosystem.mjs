// Integration test of the Creative Ecosystem API v1 (src/ecosystem.js) against a real PostgreSQL.
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import pg from 'pg';
import fs from 'node:fs';

const DB = process.env.TEST_DATABASE_URL || 'postgres://postgres@localhost:54329/tgs';
const PORT = 3921, BASE = `http://127.0.0.1:${PORT}`;
const pool = new pg.Pool({ connectionString: DB, host: process.env.PGHOST, ssl: false });
await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
await pool.query(fs.readFileSync(new URL('../sql/schema.sql', import.meta.url), 'utf8'));

const env = {
  ...process.env, PORT: String(PORT), DATABASE_URL: DB, DATABASE_SSL: 'disable', PAYPAL_CLIENT_ID: 'x', PAYPAL_CLIENT_SECRET: 'x', APP_BASE_URL: 'http://localhost',
  OWNER_EMAIL: 'owner@test.dev', RENDER_QUEUE_ENABLED: 'true', CLOUD_FREE_PROJECTS: '2', SUBS_DAILY_SECONDS: '120', SUBS_MAX_SECONDS: '100', SUBS_MONTHLY_SECONDS: '200',
  TRIAL_MAX_DEVICES_PER_IP: '5', UPSCALE_PER_MINUTE: '100', TRUST_PROXY: 'true', SUBS_PER_MINUTE: '30', TRIAL_CLAIMS_PER_HOUR: '100',
  BETA_PREMIUM_EMAILS: '"beta1@test.dev","Beta2@Test.dev"\n  beta3@test.dev; <beta4@test.dev> , beta5@test.dev',
};
const srv = spawn('node', ['src/server.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
let logs = ''; srv.stdout.on('data', (d) => (logs += d)); srv.stderr.on('data', (d) => (logs += d));
for (let i = 0; i < 60; i++) { try { if ((await fetch(`${BASE}/health`)).ok) break; } catch {} await new Promise((r) => setTimeout(r, 250)); }

let n = 0;
const ok = (name) => console.log(`  ok ${++n} ${name}`);
const call = async (path, { method = 'GET', body, token, device, ip, raw, query = '', headers = {} } = {}) => {
  const h = { ...headers };
  if (token) h.authorization = `Bearer ${token}`;
  if (device) h['x-device-id'] = device;
  if (ip) h['x-forwarded-for'] = ip;
  let payload;
  if (raw) { h['content-type'] = 'audio/mp4'; payload = raw; } else if (body) { h['content-type'] = 'application/json'; payload = JSON.stringify(body); }
  const r = await fetch(BASE + path + query, { method, headers: h, body: payload });
  return { status: r.status, json: await r.json().catch(() => ({})) };
};
const PASS = 'a-long-password-123';
const signup = async (email, device, ip = '10.0.0.1') => {
  const r = await call('/api/v1/auth/register', { method: 'POST', body: { email, password: PASS }, ip });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const l = await call('/api/v1/auth/login', { method: 'POST', body: { email, password: PASS }, device, ip });
  assert.equal(l.status, 200);
  return l.json.accessToken;
};
const dev = (c) => `device-${c}-aaaaaaaaaaaaaaaaaaaaaaaa`;


try {
  const T1 = await signup('eco1@test.dev', dev('E1'), '10.1.0.1');
  const T2 = await signup('eco2@test.dev', dev('E2'), '10.1.0.2');
  const TO = await signup('owner@test.dev', dev('EO'), '10.1.0.3');
  const idem = () => ({ 'idempotency-key': 'k-' + Math.random().toString(36).slice(2, 12) + '-test' });
  const id1 = (await pool.query(`SELECT id FROM app_users WHERE email='eco1@test.dev'`)).rows[0].id;
  const id2 = (await pool.query(`SELECT id FROM app_users WHERE email='eco2@test.dev'`)).rows[0].id;

  // auth and envelope
  let r = await call('/api/v1/cloud/projects'); assert.equal(r.status, 401); assert.ok(r.json.requestId); ok('private routes need a session and answer with a requestId');

  // 1. cloud projects
  r = await call('/api/v1/cloud/projects', { method: 'POST', token: T1, body: { name: 'AMV edit', projectType: 'video', manifest: { schemaVersion: 1, localProjectId: 'l1', assetCount: 4 } } });
  assert.equal(r.status, 201, JSON.stringify(r.json)); assert.equal(r.json.data.revision, 1); const P = r.json.data.id; ok('create cloud project');
  r = await call('/api/v1/cloud/projects', { method: 'POST', token: T1, body: { name: 'x', projectType: 'rocket', manifest: {} } }); assert.equal(r.status, 400); assert.equal(r.json.error, 'invalid_project_type'); ok('project type validated');
  r = await call('/api/v1/cloud/projects', { method: 'POST', token: T1, body: { name: 'Second', manifest: {} } }); assert.equal(r.status, 201);
  r = await call('/api/v1/cloud/projects', { method: 'POST', token: T1, body: { name: 'Third', manifest: {} } }); assert.equal(r.status, 403); assert.equal(r.json.error, 'project_limit'); ok('free accounts have a project limit');
  r = await call('/api/v1/cloud/projects', { token: T1, query: '?limit=1' }); assert.equal(r.json.data.items.length, 1); assert.ok(r.json.data.nextCursor);
  const page2 = await call('/api/v1/cloud/projects', { token: T1, query: `?limit=1&cursor=${r.json.data.nextCursor}` }); assert.equal(page2.json.data.items.length, 1); assert.notEqual(page2.json.data.items[0].id, r.json.data.items[0].id); ok('cursor pagination');
  r = await call(`/api/v1/cloud/projects/${P}/revisions`, { method: 'POST', token: T1, body: { baseRevision: 1, manifest: { v: 2 } } }); assert.equal(r.status, 400); assert.equal(r.json.error, 'idempotency_key_required'); ok('revisions require Idempotency-Key');
  const hk = idem();
  r = await call(`/api/v1/cloud/projects/${P}/revisions`, { method: 'POST', token: T1, headers: hk, body: { baseRevision: 1, manifest: { v: 2 } } }); assert.equal(r.status, 201); assert.equal(r.json.data.revision, 2);
  const again = await call(`/api/v1/cloud/projects/${P}/revisions`, { method: 'POST', token: T1, headers: hk, body: { baseRevision: 1, manifest: { v: 2 } } }); assert.equal(again.status, 201); assert.equal(again.json.data.revision, 2); ok('revision created and replayed with the same key (no second revision)');
  r = await call(`/api/v1/cloud/projects/${P}/revisions`, { method: 'POST', token: T1, headers: idem(), body: { baseRevision: 1, manifest: { v: 3 } } }); assert.equal(r.status, 409); assert.equal(r.json.error, 'revision_conflict'); assert.equal(r.json.currentRevision, 2); ok('stale base revision -> 409 revision_conflict');
  r = await call(`/api/v1/cloud/projects/${P}/revisions`, { method: 'POST', token: T2, headers: idem(), body: { baseRevision: 2, manifest: {} } }); assert.equal(r.status, 404); ok('other users cannot touch my project');
  r = await call(`/api/v1/cloud/projects/${P}/restore`, { method: 'POST', token: T1, body: { revision: 1 } }); assert.equal(r.status, 200); assert.equal(r.json.data.manifest.localProjectId, 'l1'); assert.equal(r.json.data.sha256.length, 64); ok('restore returns the old manifest with checksum');
  r = await call(`/api/v1/cloud/projects/${P}`, { method: 'DELETE', token: T1 }); assert.equal(r.status, 200);
  r = await call(`/api/v1/cloud/projects/${P}/restore`, { method: 'POST', token: T1, body: { revision: 1 } }); assert.equal(r.status, 404); ok('delete (grace policy) hides the project');

  // 2. render queue
  r = await call('/api/v1/render/jobs', { method: 'POST', token: T1, headers: idem(), body: { assetId: 'a1', operation: 'rm -rf /', options: {} } }); assert.equal(r.status, 400); assert.equal(r.json.error, 'invalid_operation'); ok('render: arbitrary operations are refused');
  r = await call('/api/v1/render/jobs', { method: 'POST', token: T1, headers: idem(), body: { assetId: 'a1', operation: 'enhance_video', options: {} } }); assert.equal(r.status, 403); assert.equal(r.json.error, 'premium_required'); ok('render: Premium-only operation checked server-side');
  r = await call('/api/v1/render/jobs', { method: 'POST', token: T1, headers: idem(), body: { assetId: 'a1', operation: 'upscale_image', clientJobId: 'c1', name: 'clip.png', options: { scale: 4 } } }); assert.equal(r.status, 202, JSON.stringify(r.json)); const J = r.json.data.id; assert.equal(r.json.data.status, 'queued'); assert.equal(r.json.data.canCancel, true); ok('render: job queued (202)');
  r = await call('/api/v1/render/jobs', { token: T1 }); assert.equal(r.json.data.items.length, 1);
  r = await call('/api/v1/render/jobs', { token: T2 }); assert.equal(r.json.data.items.length, 0); r = await call(`/api/v1/render/jobs/${J}`, { token: T2 }); assert.equal(r.status, 404); ok('render: only the owner sees a job');
  r = await call(`/api/v1/render/jobs/${J}/cancel`, { method: 'POST', token: T1 }); assert.equal(r.json.data.status, 'cancelled'); r = await call(`/api/v1/render/jobs/${J}/cancel`, { method: 'POST', token: T1 }); assert.equal(r.json.data.status, 'cancelled'); assert.equal(r.json.data.canCancel, false); ok('render: cancel is idempotent');

  // 3. creator assets and catalog
  const asset = (over = {}) => ({ name: 'Aurora LUT Pack', slug: 'aurora-lut', summary: 'Soft cinematic LUTs for night edits', description: 'd', kind: 'lut', version: '1.0.0', priceType: 'free', priceMinor: 0, currency: 'USD', requestedPermissions: [], license: 'Own work, sold under the TGS marketplace license', ownershipAttestation: true, ...over });
  r = await call('/api/v1/creator/assets', { method: 'POST', token: T1, headers: idem(), body: asset({ ownershipAttestation: false }) }); assert.equal(r.status, 400); assert.equal(r.json.error, 'ownership_required'); ok('creator: ownership attestation is mandatory');
  r = await call('/api/v1/creator/assets', { method: 'POST', token: T1, headers: idem(), body: asset({ requestedPermissions: ['root'] }) }); assert.equal(r.json.error, 'invalid_permissions');
  r = await call('/api/v1/creator/assets', { method: 'POST', token: T1, headers: idem(), body: asset({ priceType: 'one_time', priceMinor: 10 }) }); assert.equal(r.json.error, 'invalid_price'); ok('creator: price and permissions validated');
  r = await call('/api/v1/creator/assets', { method: 'POST', token: T1, headers: idem(), body: asset() }); assert.equal(r.status, 201, JSON.stringify(r.json)); const A = r.json.data.id; assert.equal(r.json.data.status, 'draft');
  r = await call('/api/v1/creator/assets', { method: 'POST', token: T2, headers: idem(), body: asset() }); assert.equal(r.status, 409); assert.equal(r.json.error, 'slug_taken'); ok('creator: draft created, slug unique');
  r = await call(`/api/v1/creator/assets/${A}/submit`, { method: 'POST', token: T2, headers: idem(), body: {} }); assert.equal(r.status, 404);
  r = await call(`/api/v1/creator/assets/${A}/submit`, { method: 'POST', token: T1, headers: idem(), body: {} }); assert.equal(r.status, 409); assert.equal(r.json.error, 'package_required'); ok('creator: nothing is submitted without its package');
  r = await call('/api/v1/marketplace/assets'); assert.equal(r.json.data.items.length, 0); ok('catalog: drafts are not public');
  await pool.query(`UPDATE creator_assets SET package_upload_id='up_1', sha256=$2 WHERE id=$1`, [A, 'a'.repeat(64)]); // simulates a finished upload
  r = await call(`/api/v1/creator/assets/${A}/submit`, { method: 'POST', token: T1, headers: idem(), body: {} }); assert.equal(r.status, 200); assert.equal(r.json.data.status, 'pending_review');
  r = await call(`/api/v1/admin/marketplace/assets/${A}/review`, { method: 'POST', token: T1, body: { decision: 'approve' } }); assert.equal(r.status, 403); ok('review is owner-only');
  r = await call(`/api/v1/admin/marketplace/assets/${A}/review`, { method: 'POST', token: TO, body: { decision: 'approve' } }); assert.equal(r.status, 200); assert.equal(r.json.data.status, 'published');
  r = await call('/api/v1/marketplace/assets', { query: '?q=aurora' }); assert.equal(r.json.data.items.length, 1); assert.equal(r.json.data.items[0].creator.displayName, 'eco1'); assert.equal(r.json.data.items[0].sha256, undefined); ok('catalog: approved items are public, no internals leaked');
  r = await call(`/api/v1/marketplace/assets/${A}/checkout`, { method: 'POST', token: T2, headers: idem(), body: {} }); assert.equal(r.status, 200); assert.equal(r.json.data.status, 'granted'); ok('free asset checkout grants the item');
  r = await call(`/api/v1/marketplace/assets/${A}/checkout`, { method: 'POST', token: T1, headers: idem(), body: {} }); assert.equal(r.status, 409); ok('cannot buy your own asset');
  await pool.query(`UPDATE creator_assets SET price_type='one_time', price_minor=499 WHERE id=$1`, [A]);
  r = await call(`/api/v1/marketplace/assets/${A}/checkout`, { method: 'POST', token: TO, headers: idem(), body: {} }); assert.equal(r.status, 501); assert.equal(r.json.error, 'feature_unavailable'); ok('paid checkout answers 501 until payments are enabled');
  r = await call('/api/v1/webhooks/marketplace-payments', { method: 'POST', body: {} }); assert.equal(r.status, 501);
  r = await call('/api/v1/creator/earnings', { token: T1 }); assert.equal(r.json.data.creatorNetMinor, 0); assert.equal(r.json.data.split.creatorBps, 8500); r = await call('/api/v1/creator/payouts', { token: T1 }); assert.deepEqual(r.json.data.items, []); ok('earnings / payouts in contract shape');

  // 4. community
  r = await call('/api/v1/community/posts', { method: 'POST', token: T1, body: { body: 'Hola a todos' } }); assert.equal(r.status, 201); const POST = r.json.data.id;
  r = await call('/api/v1/community/posts', { method: 'POST', token: T1, body: { body: 'http://a.com http://b.com http://c.com' } }); assert.equal(r.json.error, 'too_many_links'); ok('community: post and link limit');
  r = await call('/api/v1/community/feed'); assert.equal(r.json.data.items.length, 1); assert.equal(r.json.data.items[0].author.displayName, 'eco1'); assert.equal(JSON.stringify(r.json).includes('@'), false); ok('community: public feed without e-mail addresses');
  r = await call(`/api/v1/community/users/${id2}/follow`, { method: 'POST', token: T1, body: {} }); assert.equal(r.json.data.following, true); r = await call(`/api/v1/community/users/${id2}/follow`, { method: 'POST', token: T1, body: {} }); assert.equal(r.status, 200);
  assert.equal((await pool.query(`SELECT count(*) AS n FROM community_follows WHERE follower_id=$1`, [id1])).rows[0].n, '1'); r = await call(`/api/v1/community/users/${id2}/follow`, { method: 'POST', token: T1, body: { following: false } }); assert.equal(r.json.data.following, false); ok('follow is idempotent and can be undone');
  r = await call(`/api/v1/community/users/${id1}/follow`, { method: 'POST', token: T1, body: {} }); assert.equal(r.status, 400);
  for (const [i, t] of [[0, T2], [1, TO]]) { r = await call(`/api/v1/community/posts/${POST}/report`, { method: 'POST', token: t, body: { reason: 'spam' } }); assert.equal(r.status, 200); }
  await call(`/api/v1/community/posts/${POST}/report`, { method: 'POST', token: T2, body: { reason: 'spam' } }); // same reporter again: idempotent
  assert.equal((await pool.query(`SELECT status FROM community_posts WHERE id=$1`, [POST])).rows[0].status, 'published'); ok('report is idempotent (same reporter counts once)');
  r = await call(`/api/v1/admin/community/posts/${POST}/moderate`, { method: 'POST', token: T2, body: {} }); assert.equal(r.status, 403);
  r = await call(`/api/v1/admin/community/posts/${POST}/moderate`, { method: 'POST', token: TO, body: {} }); assert.equal(r.json.data.status, 'removed'); r = await call('/api/v1/community/feed'); assert.equal(r.json.data.items.length, 0); ok('moderation removes a post from the feed');

  // 5. developer console
  r = await call('/api/v1/developer/overview', { token: T1 }); assert.equal(r.json.data.status, 'available'); assert.equal(r.json.data.features.includes('sandbox-analysis'), false); ok('developer overview lists only what exists');
  r = await call('/api/v1/developer/extensions/validate', { method: 'POST', token: T1, body: { manifest: { name: 'x', version: '1.0.0', entry: '../../etc/passwd', permissions: ['root'], scripts: { a: 'rm -rf' } } } }); assert.equal(r.json.data.ok, false); assert.ok(r.json.data.errors.length >= 3);
  r = await call('/api/v1/developer/extensions/validate', { method: 'POST', token: T1, body: { assetId: A, manifest: { name: 'Aurora', version: '1.0.0', entry: 'index.js', permissions: ['storage'] } } }); assert.equal(r.json.data.ok, true); assert.equal(r.json.data.warnings.length, 1); ok('manifest validation: path traversal, scripts and unknown permissions rejected');
  r = await call('/api/v1/developer/extensions/x/builds', { token: T1 }); assert.equal(r.status, 501);
  r = await call('/api/v1/uploads/init', { method: 'POST', token: T1, body: {} }); assert.equal(r.status, 501); ok('uploads and builds answer 501');
  await pool.query(`UPDATE creator_assets SET status='rejected' WHERE id=$1`, [A]);
  r = await call(`/api/v1/developer/extensions/${A}/publish`, { method: 'POST', token: T1, headers: idem(), body: { changelog: '1.0.1: fixes' } }); assert.equal(r.status, 202); assert.equal(r.json.data.status, 'pending_review'); ok('publish = request for moderation, never immediate');

  console.log(`\necosystem OK (${n} checks)`);
} catch (e) {
  console.error('\nFAILED:', e.stack || e.message); console.error(logs.split('\n').slice(-12).join('\n')); process.exitCode = 1;
} finally {
  srv.kill(); await pool.end();
}
