#!/usr/bin/env node
// relay.mjs —— 自建推送中转（多租户）：每个用户自己的 token、自己的消息、自己的设备
// 零依赖，Node 20+。HTTPS 交给反代（Caddy / Cloudflare Tunnel）
//
// 隔离模型：
//   users.json   每个用户 { id, name, token, enabled, admin, createdAt }
//   消息         带 uid，/api/messages 与 SSE 只回自己的
//   订阅         带 uid，Web Push 只推自己的设备
//   已读         只动自己的
import http from 'node:http';
import crypto from 'node:crypto';
import { readFileSync, writeFileSync, appendFileSync, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const opt = (n, d = null) => { const i = argv.indexOf(n); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d; };

// ---------- 配置 ----------
function loadEnv() {
  const f = path.join(HERE, '.env');
  const env = { ...process.env };
  if (existsSync(f)) {
    for (const line of readFileSync(f, 'utf8').split('\n')) {
      const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*)\s*$/);
      if (m && !env[m[1]]) env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  }
  return env;
}
const ENV = loadEnv();
const PORT = Number(opt('--port', ENV.RELAY_PORT || 7870));
const HOST = opt('--host', ENV.RELAY_HOST || '0.0.0.0');
const DATA = opt('--data', ENV.RELAY_DATA || path.join(HERE, 'data'));
const BOOT_TOKEN = opt('--token', ENV.PUSH_TOKEN || '');   // 仅在首次启动、无 users.json 时用来建初始管理员
const VAPID_SUBJECT = ENV.VAPID_SUBJECT || 'mailto:admin@localhost';
const PUBLIC_ORIGIN = ENV.PUBLIC_ORIGIN || '';

mkdirSync(DATA, { recursive: true });

const USER_FILE = path.join(DATA, 'users.json');
const MSG_FILE = path.join(DATA, 'messages.jsonl');
const SUB_FILE = path.join(DATA, 'subs.json');
const KEY_FILE = path.join(DATA, 'vapid.json');

const newId = () => 'u_' + crypto.randomBytes(4).toString('hex');
const newToken = () => crypto.randomBytes(24).toString('hex');
const mask = (t) => (t ? t.slice(0, 6) + '…' + t.slice(-4) : '');
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

// ---------- 用户表 ----------
let users = {}; // id → { id, name, token, enabled, admin, createdAt }
function loadUsers() {
  if (existsSync(USER_FILE)) {
    try { users = JSON.parse(readFileSync(USER_FILE, 'utf8')); } catch { users = {}; }
  }
  // 首次启动：把 PUSH_TOKEN 变成一个管理员用户，保证老部署直接升级
  if (!Object.keys(users).length) {
    if (!BOOT_TOKEN || BOOT_TOKEN.length < 8) {
      console.error('首次启动需要 PUSH_TOKEN（至少 8 位）来初始化管理员。可在 .env 写 PUSH_TOKEN=xxx，或 --token 传入');
      process.exit(1);
    }
    const id = newId();
    users[id] = { id, name: '管理员', token: BOOT_TOKEN, enabled: true, admin: true, createdAt: Date.now() };
    saveUsers();
    console.log(`[relay] 初始化管理员 ${id}，token 沿用 PUSH_TOKEN（${mask(BOOT_TOKEN)}）`);
  }
  // 保证至少一个管理员
  if (!Object.values(users).some((u) => u.admin && u.enabled)) {
    const first = Object.values(users)[0];
    if (first) { first.admin = true; saveUsers(); }
  }
}
const saveUsers = () => writeFileSync(USER_FILE, JSON.stringify(users, null, 2), { mode: 0o600 });
const userByToken = (t) => Object.values(users).find((u) => u.enabled && u.token === t) || null;
const userById = (id) => users[id] || null;

loadUsers();

// ---------- VAPID ----------
function loadKeys() {
  if (existsSync(KEY_FILE)) {
    const k = JSON.parse(readFileSync(KEY_FILE, 'utf8'));
    return {
      privateKey: crypto.createPrivateKey({ key: Buffer.from(k.priv, 'base64url'), format: 'der', type: 'pkcs8' }),
      publicRaw: Buffer.from(k.pub, 'base64url'),
    };
  }
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const priv = privateKey.export({ type: 'pkcs8', format: 'der' });
  const pubRaw = publicKey.export({ type: 'spki', format: 'der' }).subarray(-65);
  writeFileSync(KEY_FILE, JSON.stringify({ priv: priv.toString('base64url'), pub: pubRaw.toString('base64url') }), { mode: 0o600 });
  console.log('[relay] 已生成 VAPID 密钥 →', KEY_FILE);
  return { privateKey, publicRaw: pubRaw };
}
const KEYS = loadKeys();
const PUB_B64 = KEYS.publicRaw.toString('base64url');

function vapidJwt(audience) {
  const b64u = (o) => Buffer.from(typeof o === 'string' ? o : JSON.stringify(o)).toString('base64url');
  const head = b64u({ typ: 'JWT', alg: 'ES256' });
  const body = b64u({ aud: audience, exp: Math.floor(Date.now() / 1000) + 3600, sub: VAPID_SUBJECT });
  const sig = crypto.sign('sha256', Buffer.from(`${head}.${body}`), { key: KEYS.privateKey, dsaEncoding: 'ieee-p1363' });
  return `${head}.${body}.${sig.toString('base64url')}`;
}

// ---------- 消息（带 uid，按用户过滤）----------
let seq = 0;
const ring = [];
const MAX_RING = 2000;
let migrated = 0;
if (existsSync(MSG_FILE)) {
  const lines = readFileSync(MSG_FILE, 'utf8').split('\n').filter(Boolean);
  const fallbackUid = Object.values(users).sort((a, b) => a.createdAt - b.createdAt)[0]?.id || null;
  const out = [];
  for (const l of lines) {
    try {
      const m = JSON.parse(l);
      if (!m.uid && fallbackUid) { m.uid = fallbackUid; migrated++; }   // 老数据归到最早的用户
      out.push(m);
      if (m.id > seq) seq = m.id;
    } catch {}
  }
  ring.push(...out.slice(-MAX_RING));
  if (migrated) {
    writeFileSync(MSG_FILE, out.map((m) => JSON.stringify(m)).join('\n') + '\n');
    console.log(`[relay] 迁移 ${migrated} 条历史消息，补上 uid`);
  }
}
// 启动时清掉属于已删用户的消息（删用户没删干净的历史遗留）
{
  const known = new Set(Object.keys(users));
  const orphans = ring.filter((m) => !m.uid || !known.has(m.uid));
  if (orphans.length && ring.length) {
    for (let i = ring.length - 1; i >= 0; i--) if (!known.has(ring[i].uid)) ring.splice(i, 1);
    try { writeFileSync(MSG_FILE, ring.map((m) => JSON.stringify(m)).join('\n') + '\n'); } catch {}
    console.log(`[relay] 清理 ${orphans.length} 条无主消息（用户已删）`);
  }
}

function addMessage(uid, m) {
  seq += 1;
  const rec = { id: seq, uid, ts: Date.now(), read: false, ...m };
  ring.push(rec);
  if (ring.length > MAX_RING) {
    // 超出时只裁掉最老的非本用户消息也不行——按全局裁，但保留每用户最近 200 条
    const perUser = new Map();
    const keep = new Set();
    for (let i = ring.length - 1; i >= 0; i--) {
      const u = ring[i].uid;
      const n = perUser.get(u) || 0;
      if (n < 200) { keep.add(ring[i]); perUser.set(u, n + 1); }
    }
    const drop = ring.filter((m) => !keep.has(m));
    for (const d of drop) ring.splice(ring.indexOf(d), 1);
  }
  try { appendFileSync(MSG_FILE, JSON.stringify(rec) + '\n'); } catch (e) { console.error('[relay] 落盘失败', e.message); }
  return rec;
}
const msgsOf = (uid) => ring.filter((m) => m.uid === uid);
const unreadOf = (uid) => ring.filter((m) => m.uid === uid && !m.read).length;

// ---------- 订阅（带 uid）----------
let subs = [];
if (existsSync(SUB_FILE)) {
  try { subs = JSON.parse(readFileSync(SUB_FILE, 'utf8')); } catch { subs = []; }
  const fallbackUid = Object.values(users).sort((a, b) => a.createdAt - b.createdAt)[0]?.id || null;
  let fixed = 0;
  for (const s of subs) if (!s.uid && fallbackUid) { s.uid = fallbackUid; fixed++; }
  if (fixed) { writeFileSync(SUB_FILE, JSON.stringify(subs, null, 2)); console.log(`[relay] 迁移 ${fixed} 个订阅补上 uid`); }
}
const saveSubs = () => writeFileSync(SUB_FILE, JSON.stringify(subs, null, 2), { mode: 0o600 });
const subsOf = (uid) => subs.filter((s) => s.uid === uid);

async function sendPushSignal(sub, meta) {
  const url = sub.endpoint;
  let aud;
  try { aud = new URL(url).origin; } catch { return { ok: false, reason: 'bad endpoint' }; }
  try {
    const r = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `vapid t=${vapidJwt(aud)}, k=${PUB_B64}`,
        TTL: '86400',
        Urgency: meta?.urgency || 'high',
        'Content-Length': '0',
      },
      signal: AbortSignal.timeout(8000),
    });
    if (r.status === 404 || r.status === 410) return { ok: false, gone: true, status: r.status };
    return { ok: r.ok, status: r.status };
  } catch (e) {
    return { ok: false, reason: e.message };
  }
}

// 只推这个用户自己的设备
async function pushTo(uid, rec) {
  const mine = subsOf(uid);
  const out = [];
  const dead = [];
  for (const s of mine) {
    const r = await sendPushSignal(s, { urgency: rec.urgency });
    out.push({ endpoint: s.endpoint.slice(0, 38) + '…', ...r });
    if (r.gone) dead.push(s.endpoint);
  }
  if (dead.length) {
    subs = subs.filter((s) => !dead.includes(s.endpoint));
    saveSubs();
    console.log(`[relay] 用户 ${uid} 清理失效订阅 ${dead.length} 个`);
  }
  return out;
}

// ---------- SSE（连接带 uid，只收自己）----------
const clients = new Set(); // { res, uid }
const sse = (res, ev, data) => { try { res.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`); } catch {} };
const sseCountOf = (uid) => [...clients].filter((c) => c.uid === uid).length;
const broadcastTo = (uid, ev, data) => { for (const c of clients) if (c.uid === uid) sse(c.res, ev, data); };

// ---------- HTTP 工具 ----------
const readBody = (req, limit = 32 * 1024) => new Promise((resolve) => {
  let b = ''; let over = false;
  req.on('data', (c) => {
    if (over) return;
    b += c;
    if (b.length > limit) { over = true; b = ''; }
  });
  req.on('end', () => { if (over) return resolve(null); try { resolve(b ? JSON.parse(b) : {}); } catch { resolve(null); } });
  req.on('error', () => resolve(null));
});
const json = (res, code, o) => {
  const s = JSON.stringify(o);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(s) });
  res.end(s);
};
const tokenOf = (req, url) => {
  const h = req.headers.authorization || '';
  return h.startsWith('Bearer ') ? h.slice(7) : (url.searchParams.get('token') || '');
};
const authed = (req, url) => userByToken(tokenOf(req, url));

const hits = new Map();
function rateOk(ip) {
  const now = Date.now();
  const w = hits.get(ip) || [];
  const fresh = w.filter((t) => now - t < 60000);
  fresh.push(now);
  hits.set(ip, fresh);
  return fresh.length <= 120;
}
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };

const publicUser = (u) => ({ id: u.id, name: u.name, enabled: u.enabled, admin: !!u.admin, createdAt: u.createdAt });

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const p = u.pathname;
  const ip = req.socket.remoteAddress || '?';

  try {
    // 静态
    if (req.method === 'GET' && !p.startsWith('/api/')) {
      const rel = p === '/' ? 'index.html' : p === '/admin' ? 'admin.html' : p.replace(/^\/+/, '');
      const file = path.join(HERE, 'public', rel);
      if (!file.startsWith(path.join(HERE, 'public'))) { res.writeHead(403); return res.end(); }
      if (existsSync(file) && path.extname(file)) {
        const ext = path.extname(file);
        res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': ext === '.html' ? 'no-store' : 'public, max-age=3600' });
        return res.end(readFileSync(file));
      }
      res.writeHead(404); return res.end('not found');
    }

    if (!rateOk(ip)) return json(res, 429, { ok: false, error: 'too many requests' });

    if (p === '/api/vapid') return json(res, 200, { ok: true, key: PUB_B64 });

    // 当前身份
    if (p === '/api/whoami') {
      const me = authed(req, u);
      if (!me) return json(res, 401, { ok: false, error: 'unauthorized' });
      return json(res, 200, { ok: true, user: publicUser(me), unread: unreadOf(me.id), total: msgsOf(me.id).length, devices: subsOf(me.id).length });
    }

    // 推送入口
    if (p === '/api/push' && req.method === 'POST') {
      const me = authed(req, u);
      if (!me) return json(res, 401, { ok: false, error: 'unauthorized' });
      const b = await readBody(req);
      if (!b || (!b.title && !b.body)) return json(res, 400, { ok: false, error: 'title 或 body 必填' });
      const rec = addMessage(me.id, {
        title: String(b.title || '').slice(0, 200),
        body: String(b.body || '').slice(0, 4000),
        tag: b.tag || null,
        urgency: b.urgency || 'high',
      });
      broadcastTo(me.id, 'msg', rec);
      const pus = await pushTo(me.id, rec);
      console.log(`[relay] ${me.id} #${rec.id} ${rec.title.slice(0, 36)} | sse=${sseCountOf(me.id)} push=${pus.filter((x) => x.ok).length}/${pus.length}`);
      return json(res, 200, {
        ok: true, id: rec.id,
        delivered: { sse: sseCountOf(me.id), push: pus.filter((x) => x.ok).length },
        push: pus,
      });
    }

    // 历史：只自己的
    if (p === '/api/messages' && req.method === 'GET') {
      const me = authed(req, u);
      if (!me) return json(res, 401, { ok: false, error: 'unauthorized' });
      const since = Number(u.searchParams.get('since') || 0);
      const limit = Math.min(Number(u.searchParams.get('limit') || 100), 500);
      const msgs = msgsOf(me.id).filter((m) => m.id > since).slice(-limit);
      return json(res, 200, { ok: true, messages: msgs, lastId: seq, unread: unreadOf(me.id) });
    }

    // 已读：只动自己的
    if (p === '/api/read' && req.method === 'POST') {
      const me = authed(req, u);
      if (!me) return json(res, 401, { ok: false, error: 'unauthorized' });
      const b = await readBody(req);
      const ids = Array.isArray(b?.ids) ? b.ids : [];
      let n = 0;
      for (const m of msgsOf(me.id)) {
        if ((!ids.length || ids.includes(m.id)) && !m.read) { m.read = true; n++; }
      }
      if (n) {
        try { writeFileSync(MSG_FILE, ring.map((m) => JSON.stringify(m)).join('\n') + '\n'); } catch {}
      }
      broadcastTo(me.id, 'read', { ids });
      return json(res, 200, { ok: true, marked: n });
    }

    // SSE：只推自己的
    if (p === '/api/stream' && req.method === 'GET') {
      const me = authed(req, u);
      if (!me) return json(res, 401, { ok: false, error: 'unauthorized' });
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.write(': connected\n\n');
      const entry = { res, uid: me.id };
      clients.add(entry);
      sse(res, 'hello', { lastId: seq, unread: unreadOf(me.id), user: publicUser(me) });
      const ka = setInterval(() => { try { res.write(': ka\n\n'); } catch {} }, 20000);
      req.on('close', () => { clearInterval(ka); clients.delete(entry); });
      return;
    }

    // 订阅：记到当前用户名下
    if (p === '/api/subscribe' && req.method === 'POST') {
      const me = authed(req, u);
      if (!me) return json(res, 401, { ok: false, error: 'unauthorized' });
      const b = await readBody(req);
      const sub = b?.subscription || b;
      if (!sub?.endpoint) return json(res, 400, { ok: false, error: 'subscription.endpoint 必填' });
      const exists = subs.find((s) => s.endpoint === sub.endpoint);
      if (exists) {
        exists.keys = sub.keys || exists.keys;
        exists.ua = b?.ua || exists.ua;
        exists.uid = me.id;               // 同一设备换号订阅，改归属
      } else {
        subs.push({ uid: me.id, endpoint: sub.endpoint, keys: sub.keys || null, ua: b?.ua || null, at: Date.now() });
      }
      saveSubs();
      console.log(`[relay] ${me.id} 订阅，该用户设备数 ${subsOf(me.id).length}`);
      return json(res, 200, { ok: true, total: subsOf(me.id).length });
    }

    if (p === '/api/subscribe' && req.method === 'DELETE') {
      const me = authed(req, u);
      if (!me) return json(res, 401, { ok: false, error: 'unauthorized' });
      const b = await readBody(req);
      subs = subs.filter((s) => !(s.uid === me.id && s.endpoint === b?.endpoint));
      saveSubs();
      return json(res, 200, { ok: true, total: subsOf(me.id).length });
    }

    // ---------- 管理接口（需 admin）----------
    if (p.startsWith('/api/admin/')) {
      const me = authed(req, u);
      if (!me) return json(res, 401, { ok: false, error: 'unauthorized' });
      if (!me.admin) return json(res, 403, { ok: false, error: '需要管理员权限' });

      if (p === '/api/admin/users' && req.method === 'GET') {
        return json(res, 200, {
          ok: true,
          users: Object.values(users).map((x) => ({
            ...publicUser(x),
            tokenMasked: mask(x.token),
            msgs: msgsOf(x.id).length,
            unread: unreadOf(x.id),
            devices: subsOf(x.id).length,
            online: sseCountOf(x.id),
          })),
        });
      }

      if (p === '/api/admin/users' && req.method === 'POST') {
        const b = await readBody(req);
        const name = String(b?.name || '').trim().slice(0, 40) || '未命名';
        const id = newId();
        const token = newToken();
        users[id] = { id, name, token, enabled: true, admin: false, createdAt: Date.now() };
        saveUsers();
        console.log(`[relay] 新建用户 ${id} (${name})`);
        return json(res, 200, { ok: true, user: publicUser(users[id]), token });   // 明文只返回这一次
      }

      const m = p.match(/^\/api\/admin\/users\/([\w]+)(?:\/(token|enable|disable|admin))?$/);
      if (m) {
        const target = userById(m[1]);
        if (!target) return json(res, 404, { ok: false, error: '用户不存在' });
        const action = m[2];

        if (!action && req.method === 'DELETE') {
          if (target.id === me.id) return json(res, 400, { ok: false, error: '不能删自己' });
          delete users[target.id];
          subs = subs.filter((s) => s.uid !== target.id);
          // 连同消息一起删，否则留在内存里没人能访问到
          const before = ring.length;
          for (let i = ring.length - 1; i >= 0; i--) if (ring[i].uid === target.id) ring.splice(i, 1);
          const removedMsgs = before - ring.length;
          if (removedMsgs) { try { writeFileSync(MSG_FILE, ring.map((m) => JSON.stringify(m)).join('\n') + '\n'); } catch {} }
          saveUsers(); saveSubs();
          console.log(`[relay] 删除用户 ${target.id}，连带 ${removedMsgs} 条消息`);
          return json(res, 200, { ok: true, removed: target.id, removedMsgs });
        }
        if (action === 'token' && req.method === 'POST') {
          target.token = newToken();
          saveUsers();
          return json(res, 200, { ok: true, token: target.token });
        }
        if (action === 'enable' || action === 'disable') {
          target.enabled = action === 'enable';
          saveUsers();
          // 踢掉该用户所有在线连接
          if (!target.enabled) for (const c of [...clients]) if (c.uid === target.id) { try { c.res.end(); } catch {} clients.delete(c); }
          return json(res, 200, { ok: true, user: publicUser(target) });
        }
        if (action === 'admin' && req.method === 'POST') {
          const b = await readBody(req);
          target.admin = b?.admin !== false;
          saveUsers();
          return json(res, 200, { ok: true, user: publicUser(target) });
        }
      }
      return json(res, 404, { ok: false, error: 'not found' });
    }

    // 公开健康检查：不含用户数据
    if (p === '/api/health') {
      return json(res, 200, {
        ok: true, version: 2, users: Object.keys(users).length,
        msgs: ring.length, lastId: seq, subs: subs.length, sse: clients.size,
        origin: PUBLIC_ORIGIN || null,
      });
    }

    json(res, 404, { ok: false, error: 'not found' });
  } catch (e) {
    json(res, 500, { ok: false, error: e.message });
  }
});

server.listen(PORT, HOST, () => {
  const admins = Object.values(users).filter((x) => x.admin).length;
  console.log(`[relay] v2 多租户 ${HOST}:${PORT}  data=${DATA}`);
  console.log(`[relay] 用户 ${Object.keys(users).length} 个（管理员 ${admins}）｜消息 ${ring.length} 条｜订阅 ${subs.length} 个`);
  console.log(`[relay] 手机端 http://<IP>:${PORT}/   管理端 http://<IP>:${PORT}/admin`);
  const admin = Object.values(users).find((x) => x.admin);
  if (admin) console.log(`[relay] 管理员 token: ${mask(admin.token)}（完整值在 data/users.json 或 --token 传入的那个）`);
});
