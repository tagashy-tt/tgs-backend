// TGS Economy API v1 (see docs/ECONOMY_API.md): coins, daily streak, achievements, cosmetics shop, inventory, community-made cosmetics
// (owner moderated) and public profiles. Accounts are the TGS accounts of this backend (Bearer session token).
// Coins are earned by using the app (capped per day); there is no real-money purchase of coins in this module.
import crypto from 'node:crypto';
import express from 'express';
import { rateLimit } from './antiabuse.js';
import { userIdType } from './schema.js';

const KINDS = ['frame', 'banner', 'font', 'commentbg', 'title', 'avatar'];
const MAX_IMAGE = 300 * 1024;
const MAX_PRICE = 2000, MIN_PRICE = 10;
// action -> [coins per time, daily cap in coins]
const EARN = {
  process: [3, 30], download: [2, 20], enhance: [4, 32], upload: [3, 15], read: [1, 20], watch: [2, 20], post: [5, 15], like_received: [1, 20], club_visit: [1, 5],
};
const RANKS = [['Novato', 0], ['Aprendiz', 100], ['Creador', 400], ['Experto', 1200], ['Maestro', 3000], ['Leyenda', 8000]];
// key -> [title, desc, reward, goal, source]; source = earn action, or 'best_streak' / 'lifetime'
const ACHIEVEMENTS = {
  first_process: ['Primer proceso', 'Procesa tu primer video', 10, 1, 'process'],
  '10_downloads': ['Coleccionista', 'Descarga 10 videos', 25, 10, 'download'],
  '100_downloads': ['Archivista', 'Descarga 100 videos', 100, 100, 'download'],
  streak_7: ['Constante', 'Racha de 7 dias', 30, 7, 'best_streak'],
  streak_30: ['Imparable', 'Racha de 30 dias', 150, 30, 'best_streak'],
  first_post: ['Primera publicacion', 'Publica en la comunidad', 10, 1, 'post'],
  reader_50: ['Lector', 'Lee 50 capitulos', 50, 50, 'read'],
  watcher_25: ['Maratonista', 'Mira 25 episodios', 50, 25, 'watch'],
  enhancer_10: ['Mejorador', 'Mejora 10 veces con IA', 40, 10, 'enhance'],
  rich_500: ['Ahorrador', 'Gana 500 monedas en total', 100, 500, 'lifetime'],
};
const SEED = [
  ['frame', 'Neon Blanco', 60, { type: 'ring', colors: ['#ffffff', '#9aa4ff'], glow: true }],
  ['frame', 'Llamarada Solar', 150, { type: 'ring', colors: ['#ffb347', '#ff5e3a'], animated: 'flame' }],
  ['frame', 'Inner Ring', 40, { type: 'ring', colors: ['#d4d4d8', '#71717a'], inner: true }],
  ['frame', 'Plasma', 200, { type: 'ring', colors: ['#c084fc', '#22d3ee'], animated: 'pulse' }],
  ['frame', 'Hielo', 90, { type: 'ring', colors: ['#e0f2fe', '#7dd3fc'] }],
  ['banner', 'Aurora', 80, { type: 'gradient', colors: ['#0f172a', '#7c3aed'], angle: 135 }],
  ['banner', 'Ambar', 120, { type: 'gradient', colors: ['#1c1917', '#f59e0b'], angle: 135 }],
  ['banner', 'Oceano', 100, { type: 'gradient', colors: ['#082f49', '#06b6d4'], angle: 160 }],
  ['banner', 'Noir', 20, { type: 'gradient', colors: ['#000000', '#27272a'], angle: 180 }],
  ['font', 'Script', 150, { type: 'font', family: 'script' }],
  ['font', 'Mono', 100, { type: 'font', family: 'mono' }],
  ['commentbg', 'Plasma Core', 120, { type: 'gradient', colors: ['#4c1d95', '#0e7490'], angle: 120 }],
  ['commentbg', 'Cristal', 80, { type: 'color', value: 'rgba(255,255,255,0.10)' }],
  ['title', 'Pionero', 400, { type: 'text', value: 'Pionero' }],
];

const rid = (p) => `${p}_${crypto.randomBytes(9).toString('base64url')}`;
const num = (v, d, min, max) => { const n = Number(v); return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.trunc(n))) : d; };
const iso = (d) => (d ? new Date(d).toISOString() : null);
const enc = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
const dec = (s) => { try { return JSON.parse(Buffer.from(String(s), 'base64url').toString('utf8')); } catch { return null; } };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const clean = (v, max) => String(v ?? '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F<>]/g, '').trim().slice(0, max);

class ApiError extends Error {
  constructor(status, code, message, extra = {}) { super(message); this.status = status; this.apiCode = code; this.extra = extra; }
}
const fail = (status, code, message, extra) => { throw new ApiError(status, code, message, extra); };

/** The real type of an image from its first bytes (never from what the client says). */
export function sniffImage(buf) {
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length >= 12 && buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  if (buf.length >= 6 && ['GIF87a', 'GIF89a'].includes(buf.subarray(0, 6).toString('latin1'))) return 'image/gif';
  return '';
}
const rankOf = (lifetime) => {
  let i = 0; RANKS.forEach(([, min], k) => { if (lifetime >= min) i = k; });
  const next = RANKS[i + 1];
  return { name: RANKS[i][0], nextName: next ? next[0] : null, lifetime, progress: next ? Math.min(1, (lifetime - RANKS[i][1]) / (next[1] - RANKS[i][1])) : 1 };
};
const nextReward = (effectiveStreak) => Math.min(5 + effectiveStreak * 2, 30);

export function createEconomy({ pool, getUser, hasPremium, isOwner, env }) {
  const router = express.Router();
  const enabled = () => String(env('ECONOMY_ENABLED') || 'true').toLowerCase() !== 'false';
  const mult = async (user) => ((await hasPremium(user)) ? num(env('ECONOMY_PREMIUM_MULT') || 2, 2, 1, 10) : 1);

  let ready = null;
  function ensureSchema() {
    ready ??= userIdType(pool).then(async (T) => {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS public.eco_idempotency (
          user_id ${T} NOT NULL REFERENCES public.app_users(id) ON DELETE CASCADE, scope TEXT NOT NULL, key TEXT NOT NULL,
          status INTEGER NOT NULL, body JSONB NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), PRIMARY KEY (user_id, scope, key));
        CREATE TABLE IF NOT EXISTS public.eco_wallets (
          user_id ${T} PRIMARY KEY REFERENCES public.app_users(id) ON DELETE CASCADE,
          balance INTEGER NOT NULL DEFAULT 0 CHECK (balance >= 0), lifetime INTEGER NOT NULL DEFAULT 0,
          streak INTEGER NOT NULL DEFAULT 0, best_streak INTEGER NOT NULL DEFAULT 0, last_checkin DATE, display_name TEXT,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
        CREATE TABLE IF NOT EXISTS public.eco_ledger (
          id BIGSERIAL PRIMARY KEY, user_id ${T} NOT NULL REFERENCES public.app_users(id) ON DELETE CASCADE, delta INTEGER NOT NULL,
          reason TEXT NOT NULL, ref TEXT, idem_key TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), UNIQUE (user_id, idem_key));
        CREATE TABLE IF NOT EXISTS public.eco_earn_daily (
          user_id ${T} NOT NULL REFERENCES public.app_users(id) ON DELETE CASCADE, day DATE NOT NULL, action TEXT NOT NULL,
          count INTEGER NOT NULL DEFAULT 0, coins INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (user_id, day, action));
        CREATE TABLE IF NOT EXISTS public.eco_achievements (
          user_id ${T} NOT NULL REFERENCES public.app_users(id) ON DELETE CASCADE, key TEXT NOT NULL, claimed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), PRIMARY KEY (user_id, key));
        CREATE TABLE IF NOT EXISTS public.cosmetics (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(), kind TEXT NOT NULL CHECK (kind IN ('frame','banner','font','commentbg','title','avatar')),
          name TEXT NOT NULL, style JSONB, image BYTEA, image_mime TEXT, price INTEGER NOT NULL CHECK (price >= 0),
          official BOOLEAN NOT NULL DEFAULT FALSE, creator_id ${T} REFERENCES public.app_users(id) ON DELETE SET NULL,
          status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')), reject_reason TEXT,
          sales INTEGER NOT NULL DEFAULT 0, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
        CREATE INDEX IF NOT EXISTS cosmetics_shop_idx ON public.cosmetics (status, kind, created_at DESC);
        CREATE TABLE IF NOT EXISTS public.cosmetic_inventory (
          user_id ${T} NOT NULL REFERENCES public.app_users(id) ON DELETE CASCADE, cosmetic_id UUID NOT NULL REFERENCES public.cosmetics(id) ON DELETE CASCADE,
          acquired_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), PRIMARY KEY (user_id, cosmetic_id));
        CREATE TABLE IF NOT EXISTS public.cosmetic_equipped (
          user_id ${T} NOT NULL REFERENCES public.app_users(id) ON DELETE CASCADE, kind TEXT NOT NULL,
          cosmetic_id UUID NOT NULL REFERENCES public.cosmetics(id) ON DELETE CASCADE, PRIMARY KEY (user_id, kind));
      `);
      const have = (await pool.query(`SELECT 1 FROM cosmetics WHERE official LIMIT 1`)).rowCount;
      if (!have) for (const [kind, name, price, style] of SEED) await pool.query(`INSERT INTO cosmetics (kind, name, price, style, official, status) VALUES ($1,$2,$3,$4,TRUE,'approved')`, [kind, name, price, JSON.stringify(style)]);
    }).catch((e) => { ready = null; throw e; });
    return ready;
  }

  router.use('/', (req, res, next) => {
    req.requestId = rid('req');
    res.setHeader('X-Request-Id', req.requestId);
    res.ok = (data, status = 200) => res.status(status).json({ data, requestId: req.requestId });
    next();
  });
  const wrap = (fn) => async (req, res, next) => {
    try { if (!enabled()) fail(501, 'feature_unavailable', 'The economy is disabled on this server'); await ensureSchema(); await fn(req, res); } catch (e) { next(e); }
  };
  const auth = [getUser];
  const lim = (name, max, windowMs = 60_000) => rateLimit({ name: `economy-${name}`, windowMs, max, key: (r) => r.user?.id || r.ip });
  const owner = (req) => { if (!isOwner(req.user)) fail(403, 'forbidden', 'Owner only'); };

  async function tx(fn) {
    for (let attempt = 0; ; attempt++) {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        const out = await fn(c);
        await c.query('COMMIT');
        return out;
      } catch (e) {
        await c.query('ROLLBACK').catch(() => {});
        if (e.code === '40P01' && attempt < 2) continue; // deadlock: retry
        throw e;
      } finally { c.release(); }
    }
  }
  const lockWallet = async (c, uid) => {
    await c.query(`INSERT INTO eco_wallets (user_id) VALUES ($1) ON CONFLICT DO NOTHING`, [uid]);
    return (await c.query(`SELECT *, (NOW() AT TIME ZONE 'UTC')::date AS today FROM eco_wallets WHERE user_id = $1 FOR UPDATE`, [uid])).rows[0];
  };
  /** Adds (or removes) coins. Same (user, idemKey) is applied only once. Returns { applied, balance }. */
  async function adjust(c, uid, delta, reason, ref, idemKey) {
    await c.query(`INSERT INTO eco_wallets (user_id) VALUES ($1) ON CONFLICT DO NOTHING`, [uid]);
    const ins = await c.query(`INSERT INTO eco_ledger (user_id, delta, reason, ref, idem_key) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (user_id, idem_key) DO NOTHING RETURNING id`, [uid, delta, reason, ref || null, idemKey || null]);
    if (!ins.rowCount) return { applied: false, balance: (await c.query(`SELECT balance FROM eco_wallets WHERE user_id = $1`, [uid])).rows[0].balance };
    const w = await c.query(`UPDATE eco_wallets SET balance = balance + $2, lifetime = lifetime + GREATEST($2, 0) WHERE user_id = $1 RETURNING balance`, [uid, delta]);
    return { applied: true, balance: w.rows[0].balance };
  }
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

  const publicName = (r) => r.display_name || `Creator-${crypto.createHash('md5').update(String(r.user_id || r.id)).digest('hex').slice(0, 6)}`;
  const cosDto = (r) => ({
    id: r.id, kind: r.kind, name: r.name, price: r.price, official: r.official, sales: r.sales, style: r.style || null,
    imageUrl: r.image_mime ? `/api/v1/cosmetics/${r.id}/image` : null, creatorName: r.creator_id ? publicName({ display_name: r.creator_display, id: r.creator_id }) : null,
    ...(r.owned !== undefined ? { owned: !!r.owned } : {}),
  });
  const COS_SELECT = `c.id, c.kind, c.name, c.price, c.official, c.sales, c.style, c.image_mime, c.creator_id, c.status, c.created_at, w.display_name AS creator_display`;
  const COS_JOIN = `LEFT JOIN eco_wallets w ON w.user_id = c.creator_id`;

  async function equippedOf(uid) {
    const rows = (await pool.query(`SELECT ${COS_SELECT} FROM cosmetic_equipped e JOIN cosmetics c ON c.id = e.cosmetic_id ${COS_JOIN} WHERE e.user_id = $1`, [uid])).rows;
    const out = { frame: null, banner: null, font: null, commentbg: null, title: null, avatar: null };
    for (const r of rows) out[r.kind] = cosDto(r);
    return out;
  }
  async function counters(uid) {
    const rows = (await pool.query(`SELECT action, SUM(count)::int AS n FROM eco_earn_daily WHERE user_id = $1 GROUP BY action`, [uid])).rows;
    return Object.fromEntries(rows.map((r) => [r.action, r.n]));
  }
  const progressOf = (src, w, cnt) => (src === 'best_streak' ? w.best_streak : src === 'lifetime' ? w.lifetime : cnt[src] || 0);

  /* ---------- wallet, streak, achievements ---------- */
  router.get('/economy/me', ...auth, lim('read', 60), wrap(async (req, res) => {
    const w = await tx((c) => lockWallet(c, req.user.id));
    const q = (await pool.query(`SELECT (last_checkin = (NOW() AT TIME ZONE 'UTC')::date) AS today, (last_checkin = (NOW() AT TIME ZONE 'UTC')::date - 1) AS yday FROM eco_wallets WHERE user_id = $1`, [req.user.id])).rows[0];
    const effective = q.today || q.yday ? w.streak : 0;
    const claimed = (await pool.query(`SELECT key FROM eco_achievements WHERE user_id = $1`, [req.user.id])).rows.map((r) => r.key);
    const cnt = await counters(req.user.id);
    res.ok({
      balance: w.balance, lifetime: w.lifetime,
      streak: { current: effective, best: w.best_streak, claimedToday: !!q.today, nextReward: nextReward(effective) },
      rank: rankOf(w.lifetime), equipped: await equippedOf(req.user.id), displayName: publicName(w),
      achievements: Object.entries(ACHIEVEMENTS).map(([key, [title, desc, reward, goal, src]]) => {
        const progress = Math.min(goal, progressOf(src, w, cnt));
        return { key, title, desc, reward, progress, goal, unlocked: progress >= goal, claimed: claimed.includes(key) };
      }),
    });
  }));

  router.post('/economy/checkin', ...auth, lim('checkin', 30), wrap(async (req, res) => {
    const out = await tx(async (c) => {
      const w = await lockWallet(c, req.user.id);
      const st = (await c.query(`SELECT (last_checkin = $2::date) AS today, (last_checkin = $2::date - 1) AS yday FROM eco_wallets WHERE user_id = $1`, [req.user.id, w.today])).rows[0];
      if (st.today) fail(409, 'already_claimed', 'Today\'s check-in was already claimed');
      const prev = st.yday ? w.streak : 0;
      const streak = prev + 1, granted = nextReward(prev);
      await c.query(`UPDATE eco_wallets SET streak = $2, best_streak = GREATEST(best_streak, $2), last_checkin = $3::date WHERE user_id = $1`, [req.user.id, streak, w.today]);
      const a = await adjust(c, req.user.id, granted, 'checkin', String(streak), `checkin:${iso(w.today).slice(0, 10)}`);
      return { granted, balance: a.balance, streak: { current: streak, best: Math.max(w.best_streak, streak), claimedToday: true, nextReward: nextReward(streak) } };
    });
    res.ok(out);
  }));

  router.post('/economy/earn', ...auth, lim('earn', 60), wrap(async (req, res) => {
    const action = String(req.body?.action || '');
    if (!EARN[action]) fail(400, 'invalid_action', `action must be one of ${Object.keys(EARN).join(', ')}`);
    const key = String(req.headers['idempotency-key'] || '');
    if (key && (key.length < 8 || key.length > 128)) fail(400, 'invalid_idempotency_key', 'Idempotency-Key must be 8-128 chars');
    const m = await mult(req.user);
    const [per, cap] = [EARN[action][0] * m, EARN[action][1] * m];
    const out = await tx(async (c) => {
      const w = await lockWallet(c, req.user.id);
      if (key) {
        const prev = (await c.query(`SELECT delta FROM eco_ledger WHERE user_id = $1 AND idem_key = $2`, [req.user.id, `earn:${key}`])).rows[0];
        if (prev) return { granted: prev.delta, capped: false, balance: w.balance, replay: true };
      }
      const d = (await c.query(`SELECT coins FROM eco_earn_daily WHERE user_id = $1 AND day = $2 AND action = $3`, [req.user.id, w.today, action])).rows[0];
      const grant = Math.min(per, cap - (d?.coins || 0));
      if (grant <= 0) return { granted: 0, capped: true, balance: w.balance };
      await c.query(`INSERT INTO eco_earn_daily (user_id, day, action, count, coins) VALUES ($1,$2,$3,1,$4)
        ON CONFLICT (user_id, day, action) DO UPDATE SET count = eco_earn_daily.count + 1, coins = eco_earn_daily.coins + $4`, [req.user.id, w.today, action, grant]);
      const a = await adjust(c, req.user.id, grant, `earn:${action}`, clean(req.body?.ref, 120), key ? `earn:${key}` : null);
      return { granted: grant, capped: false, balance: a.balance };
    });
    res.ok(out);
  }));

  router.post('/economy/achievements/:key/claim', ...auth, lim('claim', 30), wrap(async (req, res) => {
    const def = ACHIEVEMENTS[req.params.key];
    if (!def) fail(404, 'not_found', 'Unknown achievement');
    const out = await tx(async (c) => {
      const w = await lockWallet(c, req.user.id);
      const cnt = Object.fromEntries((await c.query(`SELECT action, SUM(count)::int AS n FROM eco_earn_daily WHERE user_id = $1 GROUP BY action`, [req.user.id])).rows.map((r) => [r.action, r.n]));
      if (progressOf(def[4], w, cnt) < def[3]) fail(409, 'not_unlocked', 'Achievement is not unlocked yet');
      const ins = await c.query(`INSERT INTO eco_achievements (user_id, key) VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING key`, [req.user.id, req.params.key]);
      if (!ins.rowCount) fail(409, 'already_claimed', 'Achievement already claimed');
      const a = await adjust(c, req.user.id, def[2], 'achievement', req.params.key, `ach:${req.params.key}`);
      return { key: req.params.key, granted: def[2], balance: a.balance };
    });
    res.ok(out);
  }));

  /* ---------- shop ---------- */
  router.get('/shop/items', ...auth, lim('read', 60), wrap(async (req, res) => {
    const limit = num(req.query.limit, 20, 1, 50);
    const kind = req.query.kind ? String(req.query.kind) : '';
    if (kind && !KINDS.includes(kind)) fail(400, 'invalid_kind', `kind must be one of ${KINDS.join(', ')}`);
    const order = { popular: 'c.sales DESC, c.created_at DESC, c.id', new: 'c.created_at DESC, c.id', price: 'c.price ASC, c.id' }[String(req.query.sort || 'popular')] || 'c.sales DESC, c.created_at DESC, c.id';
    const off = req.query.cursor ? num(dec(req.query.cursor)?.o, 0, 0, 100000) : 0;
    const args = [req.user.id, limit + 1, off]; if (kind) args.push(kind);
    const rows = (await pool.query(
      `SELECT ${COS_SELECT}, (i.user_id IS NOT NULL) AS owned FROM cosmetics c ${COS_JOIN}
        LEFT JOIN cosmetic_inventory i ON i.cosmetic_id = c.id AND i.user_id = $1
        WHERE c.status = 'approved' ${kind ? 'AND c.kind = $4' : ''} ORDER BY ${order} LIMIT $2 OFFSET $3`, args)).rows;
    res.ok({ items: rows.slice(0, limit).map(cosDto), nextCursor: rows.length > limit ? enc({ o: off + limit }) : null });
  }));

  router.post('/shop/items/:id/buy', ...auth, lim('buy', 30), wrap(async (req, res) => {
    if (!UUID.test(req.params.id)) fail(404, 'not_found', 'Item not found');
    await idempotent(req, res, `/shop/items/${req.params.id}/buy`, async () => {
      const data = await tx(async (c) => {
        const w = await lockWallet(c, req.user.id);
        const item = (await c.query(`SELECT * FROM cosmetics WHERE id = $1 AND status = 'approved' FOR UPDATE`, [req.params.id])).rows[0];
        if (!item) fail(404, 'not_found', 'Item not found');
        if ((await c.query(`SELECT 1 FROM cosmetic_inventory WHERE user_id = $1 AND cosmetic_id = $2`, [req.user.id, item.id])).rowCount) fail(409, 'already_owned', 'You already own this item');
        if (w.balance < item.price) fail(402, 'insufficient_coins', 'Not enough coins', { balance: w.balance, price: item.price });
        const a = await adjust(c, req.user.id, -item.price, 'purchase', item.id, `buy:${item.id}`);
        await c.query(`INSERT INTO cosmetic_inventory (user_id, cosmetic_id) VALUES ($1,$2)`, [req.user.id, item.id]);
        await c.query(`UPDATE cosmetics SET sales = sales + 1 WHERE id = $1`, [item.id]);
        if (item.creator_id && item.creator_id !== req.user.id && item.price > 0) {
          await adjust(c, item.creator_id, Math.max(1, Math.floor(item.price * 0.1)), 'sale', item.id, `sale:${req.user.id}:${item.id}`);
        }
        return { itemId: item.id, price: item.price, balance: a.balance };
      });
      return { status: 201, data };
    });
  }));

  router.get('/inventory', ...auth, lim('read', 60), wrap(async (req, res) => {
    const rows = (await pool.query(`SELECT ${COS_SELECT}, TRUE AS owned, (e.user_id IS NOT NULL) AS equipped FROM cosmetic_inventory i JOIN cosmetics c ON c.id = i.cosmetic_id ${COS_JOIN}
      LEFT JOIN cosmetic_equipped e ON e.user_id = i.user_id AND e.cosmetic_id = c.id WHERE i.user_id = $1 ORDER BY i.acquired_at DESC`, [req.user.id])).rows;
    res.ok({ items: rows.map((r) => ({ ...cosDto(r), equipped: !!r.equipped })) });
  }));

  router.post('/inventory/equip', ...auth, lim('equip', 60), wrap(async (req, res) => {
    const kind = String(req.body?.kind || '');
    if (!KINDS.includes(kind)) fail(400, 'invalid_kind', `kind must be one of ${KINDS.join(', ')}`);
    const itemId = req.body?.itemId ?? null;
    if (itemId === null) { await pool.query(`DELETE FROM cosmetic_equipped WHERE user_id = $1 AND kind = $2`, [req.user.id, kind]); return res.ok({ equipped: await equippedOf(req.user.id) }); }
    if (!UUID.test(String(itemId))) fail(404, 'not_found', 'Item not found');
    const own = (await pool.query(`SELECT c.kind FROM cosmetic_inventory i JOIN cosmetics c ON c.id = i.cosmetic_id WHERE i.user_id = $1 AND i.cosmetic_id = $2`, [req.user.id, itemId])).rows[0];
    if (!own) fail(403, 'not_owned', 'You do not own this item');
    if (own.kind !== kind) fail(400, 'kind_mismatch', `This item is a ${own.kind}, not a ${kind}`);
    await pool.query(`INSERT INTO cosmetic_equipped (user_id, kind, cosmetic_id) VALUES ($1,$2,$3) ON CONFLICT (user_id, kind) DO UPDATE SET cosmetic_id = EXCLUDED.cosmetic_id`, [req.user.id, kind, itemId]);
    res.ok({ equipped: await equippedOf(req.user.id) });
  }));

  // public image of an approved cosmetic (the creator and the owner can also see their pending ones)
  router.get('/cosmetics/:id/image', wrap(async (req, res) => {
    if (!UUID.test(req.params.id)) fail(404, 'not_found', 'Not found');
    const r = (await pool.query(`SELECT image, image_mime, status, creator_id FROM cosmetics WHERE id = $1 AND image IS NOT NULL`, [req.params.id])).rows[0];
    if (!r) fail(404, 'not_found', 'Not found');
    let visible = r.status === 'approved';
    if (!visible && req.headers.authorization) {
      await new Promise((ok) => getUser(req, res, () => ok()));
      visible = !!req.user && (isOwner(req.user) || req.user.id === r.creator_id);
    }
    if (!visible) fail(404, 'not_found', 'Not found');
    res.set({ 'Content-Type': r.image_mime, 'Cache-Control': r.status === 'approved' ? 'public, max-age=86400' : 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'" });
    res.end(r.image);
  }));

  /* ---------- creators ---------- */
  function imageFrom(body) {
    const b64 = String(body?.imageBase64 || '').replace(/^data:[^,]*,/, '');
    if (!b64) fail(400, 'image_required', 'imageBase64 is required');
    if (b64.length > Math.ceil(MAX_IMAGE * 4 / 3) + 8) fail(413, 'image_too_large', `Images are limited to ${MAX_IMAGE} bytes`);
    const buf = Buffer.from(b64, 'base64');
    if (buf.length > MAX_IMAGE) fail(413, 'image_too_large', `Images are limited to ${MAX_IMAGE} bytes`);
    const real = sniffImage(buf);
    if (!real || (body?.mime && String(body.mime) !== real)) fail(415, 'unsupported_image', 'Only real PNG, WebP, GIF or JPEG images are accepted');
    return { buf, mime: real };
  }
  const priceOf = (v) => { const p = Number(v); if (!Number.isInteger(p) || p < MIN_PRICE || p > MAX_PRICE) fail(400, 'invalid_price', `price must be an integer ${MIN_PRICE}-${MAX_PRICE}`); return p; };

  router.post('/creator/cosmetics', express.json({ limit: '700kb' }), ...auth, lim('creator', 20), wrap(async (req, res) => {
    const kind = String(req.body?.kind || '');
    if (!KINDS.includes(kind)) fail(400, 'invalid_kind', `kind must be one of ${KINDS.join(', ')}`);
    const name = clean(req.body?.name, 40);
    if (name.length < 2) fail(400, 'invalid_name', 'name must have 2-40 characters');
    const price = priceOf(req.body?.price);
    const { buf, mime } = imageFrom(req.body);
    const s = (await pool.query(`SELECT COUNT(*) FILTER (WHERE status = 'pending')::int AS pending, COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '1 hour')::int AS hour FROM cosmetics WHERE creator_id = $1`, [req.user.id])).rows[0];
    if (s.hour >= 3) fail(429, 'submit_rate', 'You can submit 3 items per hour');
    if (s.pending >= 5) fail(429, 'pending_limit', 'You already have 5 items waiting for review');
    const r = (await pool.query(`INSERT INTO cosmetics (kind, name, price, image, image_mime, creator_id, status) VALUES ($1,$2,$3,$4,$5,$6,'pending') RETURNING id, kind, name, price, status, created_at`, [kind, name, price, buf, mime, req.user.id])).rows[0];
    res.ok({ id: r.id, kind: r.kind, name: r.name, price: r.price, status: r.status, message: 'Sent for review; it is not public until approved' }, 201);
  }));

  router.get('/creator/cosmetics', ...auth, lim('read', 60), wrap(async (req, res) => {
    const rows = (await pool.query(`SELECT id, kind, name, price, status, reject_reason, sales, image_mime, created_at FROM cosmetics WHERE creator_id = $1 ORDER BY created_at DESC LIMIT 100`, [req.user.id])).rows;
    res.ok({ items: rows.map((r) => ({ id: r.id, kind: r.kind, name: r.name, price: r.price, status: r.status, rejectReason: r.reject_reason, sales: r.sales, imageUrl: `/api/v1/cosmetics/${r.id}/image`, createdAt: iso(r.created_at) })) });
  }));

  /* ---------- owner ---------- */
  router.get('/admin/cosmetics', ...auth, wrap(async (req, res) => {
    owner(req);
    const status = ['pending', 'approved', 'rejected'].includes(req.query.status) ? req.query.status : 'pending';
    const rows = (await pool.query(`SELECT ${COS_SELECT}, u.email AS creator_email, c.reject_reason FROM cosmetics c ${COS_JOIN} LEFT JOIN app_users u ON u.id = c.creator_id WHERE c.status = $1 ORDER BY c.created_at ASC LIMIT 100`, [status])).rows;
    res.ok({ items: rows.map((r) => ({ ...cosDto(r), status: r.status, creatorEmail: r.creator_email, rejectReason: r.reject_reason, createdAt: iso(r.created_at) })) });
  }));

  router.post('/admin/cosmetics/:id/review', ...auth, wrap(async (req, res) => {
    owner(req);
    if (!UUID.test(req.params.id)) fail(404, 'not_found', 'Not found');
    if (typeof req.body?.approve !== 'boolean') fail(400, 'invalid_body', 'approve (boolean) is required');
    const price = req.body.price === undefined ? null : priceOf(req.body.price);
    const r = (await pool.query(
      `UPDATE cosmetics SET status = $2, reject_reason = $3, price = COALESCE($4, price) WHERE id = $1 AND status = 'pending' RETURNING id, status, price`,
      [req.params.id, req.body.approve ? 'approved' : 'rejected', req.body.approve ? null : clean(req.body.reason, 300) || 'Rejected', price])).rows[0];
    if (!r) fail(404, 'not_found', 'No pending item with that id');
    res.ok(r);
  }));

  router.post('/admin/cosmetics', express.json({ limit: '700kb' }), ...auth, wrap(async (req, res) => {
    owner(req);
    const kind = String(req.body?.kind || '');
    if (!KINDS.includes(kind)) fail(400, 'invalid_kind', `kind must be one of ${KINDS.join(', ')}`);
    const name = clean(req.body?.name, 40);
    if (name.length < 2) fail(400, 'invalid_name', 'name must have 2-40 characters');
    const price = num(req.body?.price, -1, -1, 100000);
    if (price < 0) fail(400, 'invalid_price', 'price must be a non-negative integer');
    let style = null;
    if (req.body?.style !== undefined && req.body.style !== null) {
      if (typeof req.body.style !== 'object' || Array.isArray(req.body.style) || JSON.stringify(req.body.style).length > 2048) fail(400, 'invalid_style', 'style must be an object up to 2 KB');
      style = req.body.style;
    }
    const img = req.body?.imageBase64 ? imageFrom(req.body) : null;
    if (!style && !img) fail(400, 'style_or_image_required', 'Send a style or an image');
    const nid = (await pool.query(`INSERT INTO cosmetics (kind, name, price, style, image, image_mime, official, status) VALUES ($1,$2,$3,$4,$5,$6,TRUE,'approved') RETURNING id`,
      [kind, name, price, style ? JSON.stringify(style) : null, img?.buf || null, img?.mime || null])).rows[0].id;
    const r = (await pool.query(`SELECT ${COS_SELECT} FROM cosmetics c ${COS_JOIN} WHERE c.id = $1`, [nid])).rows[0];
    res.ok(cosDto(r), 201);
  }));

  router.post('/admin/economy/grant', ...auth, wrap(async (req, res) => {
    owner(req);
    const userId = String(req.body?.userId || '');
    const amount = Number(req.body?.amount);
    if (!UUID.test(userId)) fail(400, 'invalid_user', 'userId must be a user id');
    if (!Number.isInteger(amount) || amount < 1 || amount > 100000) fail(400, 'invalid_amount', 'amount must be an integer 1-100000');
    if (!(await pool.query(`SELECT 1 FROM app_users WHERE id = $1`, [userId])).rowCount) fail(404, 'not_found', 'User not found');
    const out = await tx((c) => adjust(c, userId, amount, 'grant', clean(req.body?.reason, 120) || 'owner grant', `grant:${rid('g')}`));
    res.ok({ userId, amount, balance: out.balance });
  }));

  /* ---------- profiles ---------- */
  async function profile(uid) {
    const w = (await pool.query(`SELECT * FROM eco_wallets WHERE user_id = $1`, [uid])).rows[0];
    if (!w) {
      if (!(await pool.query(`SELECT 1 FROM app_users WHERE id = $1`, [uid])).rowCount) fail(404, 'not_found', 'Profile not found');
    }
    const ww = w || { user_id: uid, lifetime: 0, streak: 0, best_streak: 0, display_name: null };
    return { userId: uid, name: publicName(ww), rank: rankOf(ww.lifetime), equipped: await equippedOf(uid), stats: { lifetime: ww.lifetime, streak: ww.streak, best: ww.best_streak } };
  }
  router.get('/profiles/me', ...auth, lim('read', 60), wrap(async (req, res) => res.ok(await profile(req.user.id))));
  router.post('/profiles/me', ...auth, lim('profile', 20), wrap(async (req, res) => {
    const name = clean(req.body?.displayName, 24);
    if (name.length < 2) fail(400, 'invalid_name', 'displayName must have 2-24 characters');
    await pool.query(`INSERT INTO eco_wallets (user_id, display_name) VALUES ($1,$2) ON CONFLICT (user_id) DO UPDATE SET display_name = EXCLUDED.display_name`, [req.user.id, name]);
    res.ok(await profile(req.user.id));
  }));
  router.get('/profiles/:userId', lim('profile-public', 120), wrap(async (req, res) => {
    if (!UUID.test(req.params.userId)) fail(404, 'not_found', 'Profile not found');
    res.ok(await profile(req.params.userId));
  }));

  // errors of this router use the contract shape
  router.use((err, req, res, next) => {
    if (err instanceof ApiError) return res.status(err.status).json({ error: err.apiCode, message: err.message, requestId: req.requestId, ...err.extra });
    if (err?.type === 'entity.too.large') return res.status(413).json({ error: 'image_too_large', message: 'Request body is too large', requestId: req.requestId });
    const status = Number(err.status) || 500;
    if (status >= 500) { console.error(`[economy] ${req.method} ${req.path}:`, err.code || '', err.message); return res.status(500).json({ error: 'internal_error', message: 'Internal server error', requestId: req.requestId }); }
    return res.status(status).json({ error: err.code || (status === 401 ? 'unauthenticated' : 'error'), message: err.message, requestId: req.requestId });
  });

  const purge = async () => { try { await ensureSchema(); await pool.query(`DELETE FROM eco_idempotency WHERE created_at < NOW() - INTERVAL '2 days'`); await pool.query(`DELETE FROM eco_earn_daily WHERE day < (NOW() AT TIME ZONE 'UTC')::date - 400`); } catch (e) { console.error('[economy] purge:', e.message); } };
  const timer = setInterval(purge, 6 * 3600 * 1000); timer.unref?.();

  return router;
}
