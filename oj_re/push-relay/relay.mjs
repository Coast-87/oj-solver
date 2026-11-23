#!/usr/bin/env node
// relay.mjs —— 自建推送中转：接 oj-solver 的推送，分发给手机网页（SSE + Web Push）
// 零依赖，Node 22+。HTTPS 交给反代（Caddy / Cloudflare Tunnel）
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
const TOKEN = opt('--token', ENV.PUSH_TOKEN || '');
const VAPID_SUBJECT = ENV.VAPID_SUBJECT || 'mailto:admin@localhost';
const PUBLIC_ORIGIN = ENV.PUBLIC_ORIGIN || ''; // 反代后的对外地址，仅用于日志/展示

if (!TOKEN || TOKEN.length < 8) {
  console.error('缺少 PUSH_TOKEN（至少 8 位）。在 .env 里写 PUSH_TOKEN=xxx，或 --token 传入');
  process.exit(1);
}
mkdirSync(DATA, { recursive: true });

const MSG_FILE = path.join(DATA, 'messages.jsonl');
const SUB_FILE = path.join(DATA, 'subs.json');
const KEY_FILE = path.join(DATA, 'vapid.json');

// ---------- VAPID 密钥 ----------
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
  const pubRaw = publicKey.export({ type: 'spki', format: 'der' }).subarray(-65); // 65 字节未压缩点
  writeFileSync(KEY_FILE, JSON.stringify({ priv: priv.toString('base64url'), pub: pubRaw.toString('base64url') }), 'utf8');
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

// ---------- 消息存储（JSONL + 内存环）----------
let seq = 0;
const ring = [];
const MAX_RING = 500;
if (existsSync(MSG_FILE)) {
  const lines = readFileSync(MSG_FILE, 'utf8').split('\n').filter(Boolean);
  for (const l of lines.slice(-MAX_RING)) {
    try { const m = JSON.parse(l); ring.push(m); if (m.id > seq) seq = m.id; } catch {}
  }
}
function addMessage(m) {
  seq += 1;
  const rec = { id: seq, ts: Date.now(), read: false, ...m };
  ring.push(rec);
  if (ring.length > MAX_RING) ring.shift();
  try { appendFileSync(MSG_FILE, JSON.stringify(rec) + '\n'); } catch (e) { console.error('[relay] 落盘失败', e.message); }
  return rec;
}

// ---------- 订阅 ----------
let subs = [];
if (existsSync(SUB_FILE)) { try { subs = JSON.parse(readFileSync(SUB_FILE, 'utf8')); } catch {} }
const saveSubs = () => writeFileSync(SUB_FILE, JSON.stringify(subs, null, 2), 'utf8');

// ---------- Web Push（空载荷，只发信号）----------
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

async function pushAll(rec) {
  const out = [];
  const dead = [];
  for (const s of subs) {
    const r = await sendPushSignal(s, { urgency: rec.urgency });
    out.push({ endpoint: s.endpoint.slice(0, 42) + '…', ...r });
    if (r.gone) dead.push(s.endpoint);
  }
  if (dead.length) {
    subs = subs.filter((s) => !dead.includes(s.endpoint));
    saveSubs();
    console.log(`[relay] 清理失效订阅 ${dead.length} 个`);
  }
  return out;
}

// ---------- SSE ----------
const clients = new Set();
const sse = (res, ev, data) => { try { res.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`); } catch {} };
const broadcast = (ev, data) => { for (const c of clients) sse(c, ev, data); };

// ---------- HTTP ----------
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
const authed = (req, url) => {
  const h = req.headers.authorization || '';
  const t = h.startsWith('Bearer ') ? h.slice(7) : (url.searchParams.get('token') || '');
  return t === TOKEN;
};

// 简单限速：每 IP 每分钟 120 次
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

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const p = u.pathname;
  const ip = req.socket.remoteAddress || '?';

  try {
    // 静态
    if (req.method === 'GET' && !p.startsWith('/api/')) {
      const rel = p === '/' ? 'index.html' : p.replace(/^\/+/, '');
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

    // 公钥（无需鉴权，订阅时要用）
    if (p === '/api/vapid') return json(res, 200, { ok: true, key: PUB_B64 });

    // 推送入口（oj-solver 调这里）
    if (p === '/api/push' && req.method === 'POST') {
      if (!authed(req, u)) return json(res, 401, { ok: false, error: 'unauthorized' });
      const b = await readBody(req);
      if (!b || (!b.title && !b.body)) return json(res, 400, { ok: false, error: 'title 或 body 必填' });
      const rec = addMessage({ title: String(b.title || '').slice(0, 200), body: String(b.body || '').slice(0, 4000), tag: b.tag || null, urgency: b.urgency || 'high' });
      broadcast('msg', rec);
      const pus = await pushAll(rec);
      console.log(`[relay] #${rec.id} ${rec.title.slice(0, 40)} | sse=${clients.size} push=${pus.filter((x) => x.ok).length}/${pus.length}`);
      return json(res, 200, { ok: true, id: rec.id, delivered: { sse: clients.size, push: pus.filter((x) => x.ok).length }, push: pus });
    }

    // 历史
    if (p === '/api/messages' && req.method === 'GET') {
      if (!authed(req, u)) return json(res, 401, { ok: false, error: 'unauthorized' });
      const since = Number(u.searchParams.get('since') || 0);
      const limit = Math.min(Number(u.searchParams.get('limit') || 100), 500);
      const msgs = ring.filter((m) => m.id > since).slice(-limit);
      return json(res, 200, { ok: true, messages: msgs, lastId: seq, unread: ring.filter((m) => !m.read).length });
    }

    // 已读
    if (p === '/api/read' && req.method === 'POST') {
      if (!authed(req, u)) return json(res, 401, { ok: false, error: 'unauthorized' });
      const b = await readBody(req);
      const ids = Array.isArray(b?.ids) ? b.ids : [];
      let n = 0;
      for (const m of ring) if (!ids.length || ids.includes(m.id)) { if (!m.read) { m.read = true; n++; } }
      broadcast('read', { ids });
      return json(res, 200, { ok: true, marked: n });
    }

    // SSE
    if (p === '/api/stream' && req.method === 'GET') {
      if (!authed(req, u)) return json(res, 401, { ok: false, error: 'unauthorized' });
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.write(': connected\n\n');
      clients.add(res);
      sse(res, 'hello', { lastId: seq, unread: ring.filter((m) => !m.read).length });
      const ka = setInterval(() => { try { res.write(': ka\n\n'); } catch {} }, 20000);
      req.on('close', () => { clearInterval(ka); clients.delete(res); });
      return;
    }

    // 订阅
    if (p === '/api/subscribe' && req.method === 'POST') {
      if (!authed(req, u)) return json(res, 401, { ok: false, error: 'unauthorized' });
      const b = await readBody(req);
      const sub = b?.subscription || b;
      if (!sub?.endpoint) return json(res, 400, { ok: false, error: 'subscription.endpoint 必填' });
      const exists = subs.find((s) => s.endpoint === sub.endpoint);
      if (exists) { exists.keys = sub.keys || exists.keys; exists.ua = b?.ua || exists.ua; }
      else subs.push({ endpoint: sub.endpoint, keys: sub.keys || null, ua: b?.ua || null, at: Date.now() });
      saveSubs();
      console.log(`[relay] 订阅 ${subs.length} 个 (${(b?.ua || 'unknown').slice(0, 40)})`);
      return json(res, 200, { ok: true, total: subs.length });
    }

    if (p === '/api/subscribe' && req.method === 'DELETE') {
      if (!authed(req, u)) return json(res, 401, { ok: false, error: 'unauthorized' });
      const b = await readBody(req);
      subs = subs.filter((s) => s.endpoint !== b?.endpoint);
      saveSubs();
      return json(res, 200, { ok: true, total: subs.length });
    }

    // 自检
    if (p === '/api/health') {
      return json(res, 200, { ok: true, msgs: ring.length, lastId: seq, subs: subs.length, sse: clients.size, origin: PUBLIC_ORIGIN || null });
    }

    json(res, 404, { ok: false, error: 'not found' });
  } catch (e) {
    json(res, 500, { ok: false, error: e.message });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`[relay] ${HOST}:${PORT}  data=${DATA}`);
  console.log(`[relay] 消息 ${ring.length} 条，订阅 ${subs.length} 个`);
  console.log(`[relay] 手机打开 http://<本机IP>:${PORT}/ ，输入 token 后点「开启通知」`);
  console.log(`[relay] oj-solver 侧配置: {"relay":{"url":"http://<本机IP>:${PORT}/api/push","token":"<PUSH_TOKEN>"}}`);
});
