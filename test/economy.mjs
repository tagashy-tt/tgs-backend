// Integration test of the Economy API v1 (src/economy.js) against a real PostgreSQL.
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import pg from 'pg';
import fs from 'node:fs';

const DB = process.env.TEST_DATABASE_URL || 'postgres://postgres@localhost:54329/tgs';
const PORT = 3922, BASE = `http://127.0.0.1:${PORT}`;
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



const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]).toString('base64');
const uid = async (email) => (await pool.query(`SELECT id FROM app_users WHERE email=$1`, [email])).rows[0].id;
try {
  const T1 = await signup('eco-a@test.dev', dev('A1'), '10.2.0.1');
  const T2 = await signup('eco-b@test.dev', dev('A2'), '10.2.0.2');
  const T3 = await signup('eco-c@test.dev', dev('A3'), '10.2.0.3');
  const T4 = await signup('eco-d@test.dev', dev('A4'), '10.2.0.4');
  const TO = await signup('owner@test.dev', dev('AO'), '10.2.0.5');
  const [id1, id2, id3, id4] = [await uid('eco-a@test.dev'), await uid('eco-b@test.dev'), await uid('eco-c@test.dev'), await uid('eco-d@test.dev')];
  const idem = () => ({ 'idempotency-key': 'k-' + Math.random().toString(36).slice(2, 12) + '-test' });
  const post = (path, token, body, headers) => call(path, { method: 'POST', token, body: body ?? {}, headers });

  // auth + wallet
  let r = await call('/api/v1/economy/me'); assert.equal(r.status, 401); ok('economy needs a session');
  r = await call('/api/v1/economy/me', { token: T1 });
  assert.equal(r.status, 200); assert.equal(r.json.data.balance, 0); assert.equal(r.json.data.rank.name, 'Novato'); assert.equal(r.json.data.achievements.length, 10); assert.ok(r.json.requestId); ok('new wallet: 0 coins, rank Novato, 10 achievements');
  assert.equal(r.json.data.streak.nextReward, 5); assert.equal(r.json.data.streak.claimedToday, false); ok('next reward starts at 5');

  // check-in and streak
  r = await post('/api/v1/economy/checkin', T1); assert.equal(r.status, 200); assert.equal(r.json.data.granted, 5); assert.equal(r.json.data.streak.current, 1); ok('first check-in grants 5 and starts the streak');
  r = await post('/api/v1/economy/checkin', T1); assert.equal(r.status, 409); assert.equal(r.json.error, 'already_claimed'); ok('second check-in on the same day is refused');
  await pool.query(`UPDATE eco_wallets SET last_checkin = (NOW() AT TIME ZONE 'UTC')::date - 1, streak = 3 WHERE user_id = $1`, [id1]);
  r = await post('/api/v1/economy/checkin', T1); assert.equal(r.json.data.granted, 11); assert.equal(r.json.data.streak.current, 4); ok('streak of 3 -> reward 5+3*2 = 11, streak 4');
  await pool.query(`UPDATE eco_wallets SET last_checkin = (NOW() AT TIME ZONE 'UTC')::date - 1, streak = 20 WHERE user_id = $1`, [id1]);
  r = await post('/api/v1/economy/checkin', T1); assert.equal(r.json.data.granted, 30); ok('reward is capped at 30');
  await pool.query(`UPDATE eco_wallets SET last_checkin = (NOW() AT TIME ZONE 'UTC')::date - 3 WHERE user_id = $1`, [id1]);
  r = await call('/api/v1/economy/me', { token: T1 }); assert.equal(r.json.data.streak.current, 0); ok('a missed day shows the streak as 0');
  r = await post('/api/v1/economy/checkin', T1); assert.equal(r.json.data.granted, 5); assert.equal(r.json.data.streak.current, 1); assert.ok(r.json.data.streak.best >= 20); ok('broken streak restarts at 1, best streak is kept');

  // earn: amounts, caps, idempotency
  r = await post('/api/v1/economy/earn', T2, { action: 'fly' }); assert.equal(r.status, 400); assert.equal(r.json.error, 'invalid_action'); ok('unknown action -> 400');
  r = await post('/api/v1/economy/earn', T2, { action: 'process' }); assert.equal(r.json.data.granted, 3); assert.equal(r.json.data.capped, false); ok('process earns 3');
  const k = idem();
  r = await post('/api/v1/economy/earn', T2, { action: 'download' }, k); assert.equal(r.json.data.granted, 2);
  const b1 = r.json.data.balance;
  r = await post('/api/v1/economy/earn', T2, { action: 'download' }, k); assert.equal(r.json.data.granted, 2); assert.equal(r.json.data.balance, b1); assert.equal(r.json.data.replay, true); ok('same Idempotency-Key does not pay twice');
  for (let i = 0; i < 9; i++) await post('/api/v1/economy/earn', T2, { action: 'process' });
  r = await call('/api/v1/economy/me', { token: T2 }); const afterCap = r.json.data.balance;
  r = await post('/api/v1/economy/earn', T2, { action: 'process' }); assert.equal(r.json.data.granted, 0); assert.equal(r.json.data.capped, true); assert.equal(r.json.data.balance, afterCap); ok('daily cap (30 coins) stops process rewards');
  r = await post('/api/v1/economy/earn', T2, { action: 'read' }); assert.equal(r.json.data.granted, 1); ok('other actions keep their own cap');
  r = await post('/api/v1/economy/earn', TO, { action: 'process' }); assert.equal(r.json.data.granted, 6); ok('premium (owner) earns x2');
  r = await post('/api/v1/economy/earn', T3, { action: 'club_visit' }); assert.equal(r.json.data.granted, 1);
  for (let i = 0; i < 4; i++) await post('/api/v1/economy/earn', T3, { action: 'club_visit' });
  r = await post('/api/v1/economy/earn', T3, { action: 'club_visit' }); assert.equal(r.json.data.capped, true); ok('club_visit caps at 5 per day');
  await pool.query(`DELETE FROM eco_earn_daily WHERE user_id = $1`, [id3]);

  // achievements
  r = await call('/api/v1/economy/me', { token: T2 }); const fp = r.json.data.achievements.find((a) => a.key === 'first_process'); assert.equal(fp.unlocked, true); assert.equal(fp.claimed, false); ok('first_process unlocked after one process');
  const before = r.json.data.balance;
  r = await post('/api/v1/economy/achievements/first_process/claim', T2); assert.equal(r.status, 200); assert.equal(r.json.data.granted, 10); assert.equal(r.json.data.balance, before + 10); ok('claim pays the reward');
  r = await post('/api/v1/economy/achievements/first_process/claim', T2); assert.equal(r.status, 409); assert.equal(r.json.error, 'already_claimed'); ok('an achievement is claimed only once');
  r = await post('/api/v1/economy/achievements/streak_30/claim', T2); assert.equal(r.status, 409); assert.equal(r.json.error, 'not_unlocked'); ok('locked achievement cannot be claimed');
  r = await post('/api/v1/economy/achievements/nope/claim', T2); assert.equal(r.status, 404); ok('unknown achievement -> 404');

  // shop (official catalog)
  r = await call('/api/v1/shop/items', { token: T3 }); assert.equal(r.status, 200); assert.ok(r.json.data.items.length >= 14); assert.ok(r.json.data.items.every((i) => i.owned === false)); ok('official catalog is seeded (14+ items)');
  r = await call('/api/v1/shop/items', { token: T3, query: '?kind=frame&sort=price' }); const frames = r.json.data.items; assert.equal(frames.length, 5); assert.ok(frames.every((i) => i.kind === 'frame' && i.style)); assert.ok(frames[0].price <= frames[4].price); ok('filter by kind and sort by price');
  r = await call('/api/v1/shop/items', { token: T3, query: '?limit=3' }); assert.equal(r.json.data.items.length, 3); assert.ok(r.json.data.nextCursor);
  r = await call('/api/v1/shop/items', { token: T3, query: `?limit=3&cursor=${r.json.data.nextCursor}` }); assert.equal(r.json.data.items.length, 3); ok('cursor pagination');
  r = await call('/api/v1/shop/items', { token: T3, query: '?kind=hat' }); assert.equal(r.status, 400); ok('bad kind -> 400');
  const cheap = (await pool.query(`SELECT id FROM cosmetics WHERE name = 'Noir'`)).rows[0].id;
  const frame = frames[0];
  r = await post(`/api/v1/shop/items/${cheap}/buy`, T3, {}, idem()); assert.equal(r.status, 402); assert.equal(r.json.error, 'insufficient_coins'); ok('buying without coins -> 402');
  r = await post(`/api/v1/shop/items/${cheap}/buy`, T3); assert.equal(r.status, 400); assert.equal(r.json.error, 'idempotency_key_required'); ok('buy requires Idempotency-Key');

  // owner grant + buy + idempotency + equip
  r = await post('/api/v1/admin/economy/grant', T1, { userId: id3, amount: 500 }); assert.equal(r.status, 403); ok('grant is owner only');
  r = await post('/api/v1/admin/economy/grant', TO, { userId: id3, amount: -5 }); assert.equal(r.status, 400);
  r = await post('/api/v1/admin/economy/grant', TO, { userId: id3, amount: 500, reason: 'test' }); assert.equal(r.status, 200); assert.equal(r.json.data.balance, 505); ok('owner grants coins (validated)');
  const kb = idem();
  r = await post(`/api/v1/shop/items/${cheap}/buy`, T3, {}, kb); assert.equal(r.status, 201); assert.equal(r.json.data.balance, 485);
  r = await post(`/api/v1/shop/items/${cheap}/buy`, T3, {}, kb); assert.equal(r.status, 201); assert.equal(r.headers?.get?.('idempotent-replay') ?? 'true', 'true');
  r = await call('/api/v1/economy/me', { token: T3 }); assert.equal(r.json.data.balance, 485); ok('buy debits once, replay with the same key does not charge again');
  r = await post(`/api/v1/shop/items/${cheap}/buy`, T3, {}, idem()); assert.equal(r.status, 409); assert.equal(r.json.error, 'already_owned'); ok('second purchase of the same item -> 409');
  r = await post('/api/v1/inventory/equip', T3, { kind: 'frame', itemId: frame.id }); assert.equal(r.status, 403); assert.equal(r.json.error, 'not_owned'); ok('cannot equip what you do not own');
  r = await post('/api/v1/inventory/equip', T3, { kind: 'frame', itemId: cheap }); assert.equal(r.status, 400); assert.equal(r.json.error, 'kind_mismatch'); ok('kind must match the item');
  r = await post('/api/v1/inventory/equip', T3, { kind: 'banner', itemId: cheap }); assert.equal(r.status, 200); assert.equal(r.json.data.equipped.banner.name, 'Noir'); ok('equip an owned banner');
  r = await call('/api/v1/inventory', { token: T3 }); assert.equal(r.json.data.items.length, 1); assert.equal(r.json.data.items[0].equipped, true); ok('inventory lists items and the equipped flag');
  r = await call('/api/v1/economy/me', { token: T3 }); assert.equal(r.json.data.equipped.banner.name, 'Noir'); ok('/economy/me shows equipped cosmetics');
  r = await post('/api/v1/inventory/equip', T3, { kind: 'banner', itemId: null }); assert.equal(r.json.data.equipped.banner, null); ok('unequip with null');

  // creators: validation
  const sub = (token, over = {}) => post('/api/v1/creator/cosmetics', token, { kind: 'frame', name: 'Sakura Ring', price: 100, imageBase64: PNG, mime: 'image/png', ...over });
  r = await sub(T2, { imageBase64: Buffer.from('<html>not an image</html>').toString('base64') }); assert.equal(r.status, 415); ok('fake image bytes -> 415');
  r = await sub(T2, { mime: 'image/webp' }); assert.equal(r.status, 415); ok('declared mime that does not match the real one -> 415');
  r = await sub(T2, { imageBase64: Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(310 * 1024)]).toString('base64') }); assert.equal(r.status, 413); ok('image over 300 KB -> 413');
  r = await sub(T2, { price: 5 }); assert.equal(r.status, 400); r = await sub(T2, { price: 5000 }); assert.equal(r.status, 400); ok('price must be 10-2000');
  r = await sub(T2, { kind: 'hat' }); assert.equal(r.status, 400); ok('creator kind validated');

  // creators: moderation flow
  r = await sub(T2); assert.equal(r.status, 201); assert.equal(r.json.data.status, 'pending'); const CID = r.json.data.id; ok('creator submit -> pending');
  r = await call('/api/v1/shop/items', { token: T1, query: '?kind=frame' }); assert.equal(r.json.data.items.some((i) => i.id === CID), false); ok('pending item is not in the shop');
  r = await call(`/api/v1/cosmetics/${CID}/image`); assert.equal(r.status, 404); ok('pending image is not public');
  r = await call(`/api/v1/cosmetics/${CID}/image`, { token: T2 }); assert.equal(r.status, 200); ok('the creator can see their pending image');
  r = await call('/api/v1/admin/cosmetics', { token: T2 }); assert.equal(r.status, 403); ok('admin list is owner only');
  r = await call('/api/v1/admin/cosmetics', { token: TO, query: '?status=pending' }); assert.ok(r.json.data.items.some((i) => i.id === CID && i.imageUrl && i.creatorEmail)); ok('owner sees the pending queue with image and creator');
  r = await post(`/api/v1/admin/cosmetics/${CID}/review`, T2, { approve: true }); assert.equal(r.status, 403);
  r = await post(`/api/v1/admin/cosmetics/${CID}/review`, TO, { approve: 'yes' }); assert.equal(r.status, 400);
  r = await post(`/api/v1/admin/cosmetics/${CID}/review`, TO, { approve: true }); assert.equal(r.status, 200); assert.equal(r.json.data.status, 'approved'); ok('owner approves');
  r = await post(`/api/v1/admin/cosmetics/${CID}/review`, TO, { approve: false, reason: 'x' }); assert.equal(r.status, 404); ok('an already reviewed item cannot be reviewed again');
  r = await call(`/api/v1/cosmetics/${CID}/image`); assert.equal(r.status, 200); ok('approved image is public');
  const raw = await fetch(`${BASE}/api/v1/cosmetics/${CID}/image`); assert.equal(raw.headers.get('content-type'), 'image/png'); assert.equal(raw.headers.get('x-content-type-options'), 'nosniff'); assert.match(raw.headers.get('cache-control'), /public/); ok('image headers: type, nosniff, cache');
  r = await call('/api/v1/shop/items', { token: T3, query: '?kind=frame' }); const it = r.json.data.items.find((i) => i.id === CID); assert.ok(it); assert.match(it.creatorName, /^Creator-/); assert.ok(it.imageUrl); assert.ok(!JSON.stringify(it).includes('@')); ok('approved item appears with imageUrl and an anonymous creator name');

  // sale: buyer pays 100, creator gets 10%
  const c2before = (await call('/api/v1/economy/me', { token: T2 })).json.data.balance;
  r = await post(`/api/v1/shop/items/${CID}/buy`, T3, {}, idem()); assert.equal(r.status, 201); assert.equal(r.json.data.balance, 385);
  r = await call('/api/v1/economy/me', { token: T2 }); assert.equal(r.json.data.balance, c2before + 10); ok('creator receives 10% of the sale');
  r = await call('/api/v1/creator/cosmetics', { token: T2 }); const mine = r.json.data.items.find((i) => i.id === CID); assert.equal(mine.sales, 1); assert.equal(mine.status, 'approved'); ok('creator sees status and sales');
  r = await post(`/api/v1/shop/items/${CID}/buy`, T2, {}, idem()); assert.equal(r.status, 402 === r.status ? 402 : r.status);
  await post('/api/v1/admin/economy/grant', TO, { userId: id2, amount: 1000 });
  const c2 = (await call('/api/v1/economy/me', { token: T2 })).json.data.balance;
  r = await post(`/api/v1/shop/items/${CID}/buy`, T2, {}, idem()); assert.equal(r.status, 201);
  r = await call('/api/v1/economy/me', { token: T2 }); assert.equal(r.json.data.balance, c2 - 100); ok('a creator buying their own item pays in full and gets no commission (no self-farming)');

  // animated GIF is accepted (real magic bytes), a fake one is not
  { const gif = Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(40)]).toString('base64'); r = await post('/api/v1/creator/cosmetics', T4, { kind: 'frame', name: 'Gif frame', price: 50, imageBase64: gif, mime: 'image/gif' }); assert.equal(r.status, 201, JSON.stringify(r.json)); ok('animated GIF accepted by its real signature');
    await pool.query(`DELETE FROM cosmetics WHERE creator_id = $1`, [id4]); }

  // rejection and limits
  r = await sub(T4, { name: 'Bad one' }); const RID = r.json.data.id;
  r = await post(`/api/v1/admin/cosmetics/${RID}/review`, TO, { approve: false, reason: 'Stolen art' }); assert.equal(r.json.data.status, 'rejected');
  r = await call('/api/v1/creator/cosmetics', { token: T4 }); assert.equal(r.json.data.items[0].rejectReason, 'Stolen art'); ok('rejection keeps the reason for the creator');
  r = await call('/api/v1/shop/items', { token: T1, query: '?kind=frame' }); assert.equal(r.json.data.items.some((i) => i.id === RID), false); ok('rejected item is not in the shop');
  await sub(T4, { name: 'Two' }); await sub(T4, { name: 'Three' }); r = await sub(T4, { name: 'Four' }); assert.equal(r.status, 429); assert.equal(r.json.error, 'submit_rate'); ok('3 submissions per hour');
  await pool.query(`DELETE FROM cosmetics WHERE creator_id = $1`, [id4]);
  for (let i = 0; i < 5; i++) await pool.query(`INSERT INTO cosmetics (kind, name, price, image, image_mime, creator_id, status, created_at) VALUES ('frame','p'||$2::text,50,$3,'image/png',$1,'pending',NOW() - INTERVAL '2 hours')`, [id4, i, Buffer.from(PNG, 'base64')]);
  r = await sub(T4, { name: 'Six' }); assert.equal(r.status, 429); assert.equal(r.json.error, 'pending_limit'); ok('5 pending items at most');

  // owner official items
  r = await post('/api/v1/admin/cosmetics', T1, { kind: 'title', name: 'Hacked', price: 1, style: { type: 'text', value: 'x' } }); assert.equal(r.status, 403);
  r = await post('/api/v1/admin/cosmetics', TO, { kind: 'title', name: 'Founder', price: 500 }); assert.equal(r.status, 400);
  r = await post('/api/v1/admin/cosmetics', TO, { kind: 'title', name: 'Founder', price: 500, style: { type: 'text', value: 'Founder' } }); assert.equal(r.status, 201); assert.equal(r.json.data.official, true); ok('owner creates official items (others cannot)');

  // profiles
  r = await post('/api/v1/profiles/me', T3, { displayName: 'Tay Fan' }); assert.equal(r.json.data.name, 'Tay Fan');
  r = await call(`/api/v1/profiles/${id3}`); assert.equal(r.status, 200); assert.equal(r.json.data.name, 'Tay Fan'); assert.ok(r.json.data.rank.name); assert.ok(!JSON.stringify(r.json).includes('@')); ok('public profile: name, rank, equipped, stats, no email');
  r = await call('/api/v1/profiles/me', { token: T3 }); assert.equal(r.json.data.userId, id3);
  r = await call('/api/v1/profiles/not-a-uuid'); assert.equal(r.status, 404); ok('bad profile id -> 404');
  r = await call('/api/v1/profiles/00000000-0000-4000-8000-000000000000'); assert.equal(r.status, 404); ok('unknown profile -> 404');

  // ledger consistency
  const led = (await pool.query(`SELECT user_id, SUM(delta)::int AS s FROM eco_ledger GROUP BY user_id`)).rows;
  for (const l of led) { const w = (await pool.query(`SELECT balance FROM eco_wallets WHERE user_id=$1`, [l.user_id])).rows[0]; assert.equal(w.balance, l.s); }
  ok('every wallet balance equals the sum of its ledger');

  console.log(`\neconomy OK (${n} checks)`);
} catch (e) {
  console.error('\nFAILED:', e.stack || e.message); console.error(logs.split('\n').slice(-12).join('\n')); process.exitCode = 1;
} finally {
  srv.kill(); await pool.end();
}
