// test/relay-e2e.mjs —— relay 端到端：鉴权 / 推送 / 历史 / SSE / VAPID / 订阅清理
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const t = (n, c, e = '') => { c ? pass++ : fail++; console.log(`  ${c ? '\x1b[32mok\x1b[0m  ' : '\x1b[31mFAIL\x1b[0m'} ${n} ${c ? '' : e}`); };

// 假的推送服务端：记录 VAPID 头，第一次 201，第二次 410（模拟订阅失效）
const pushEnv = [];
let pushHits = 0;
const pusher = http.createServer((req, res) => {
  pushHits++;
  pushEnv.push({ url: req.url, method: req.method, auth: req.headers.authorization, ttl: req.headers.ttl, urgency: req.headers.urgency, len: req.headers['content-length'] });
  if (pushHits === 1) { res.writeHead(201); res.end(); }
  else { res.writeHead(410); res.end(); }
});
const pushPort = await new Promise((r) => pusher.listen(0, '127.0.0.1', () => r(pusher.address().port)));

const dataDir = mkdtempSync(path.join(tmpdir(), 'relay-'));
const relayPort = 8100 + Math.floor(Math.random() * 200);
const TOKEN = 'TESTTOKEN-abcdef123456';

const proc = spawn(process.execPath, ['relay.mjs', '--port', String(relayPort), '--host', '127.0.0.1', '--data', dataDir, '--token', TOKEN], {
  cwd: path.resolve(import.meta.dirname, '..'),
  stdio: ['ignore', 'pipe', 'pipe'],
});
let out = '';
proc.stdout.on('data', (d) => { out += d.toString(); });
proc.stderr.on('data', (d) => { out += d.toString(); });

const base = `http://127.0.0.1:${relayPort}`;
for (let i = 0; i < 60; i++) {
  try { const r = await fetch(base + '/api/health'); if (r.ok) break; } catch {}
  await sleep(150);
}

const J = async (p, body, token = TOKEN, method) => {
  const r = await fetch(base + p, {
    method: method || (body === undefined ? 'GET' : 'POST'),
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let j = null;
  try { j = await r.json(); } catch {}
  return { status: r.status, ...(j || {}) };
};

// 1. 静态资源
const home = await fetch(base + '/');
t('手机页面可访问', home.status === 200 && (await home.text()).includes('推送'));
const sw = await fetch(base + '/sw.js');
t('sw.js 可访问', sw.status === 200);
const mf = await fetch(base + '/manifest.json');
t('manifest 可访问', mf.status === 200);
const ic = await fetch(base + '/icon-192.png');
t('图标可访问', ic.status === 200 && ic.headers.get('content-type').includes('png'));

// 2. 鉴权
const noTok = await J('/api/push', { title: 'x' }, null);
t('无 token → 401', noTok.status === 401, JSON.stringify(noTok));
const badTok = await J('/api/push', { title: 'x' }, 'wrong');
t('错 token → 401', badTok.status === 401);
const noTokMsg = await J('/api/messages?since=0', undefined, null);
t('历史接口也要鉴权', noTokMsg.status === 401);

// 3. VAPID 公钥
const vap = await J('/api/vapid');
t('公钥是 65 字节未压缩点', vap.key && Buffer.from(vap.key, 'base64url').length === 65, String(vap.key?.length));

// 4. 推送
const p1 = await J('/api/push', { title: '第17题 → C', body: 'C. 无监督学习', tag: 'q17' });
t('推送成功', p1.ok === true && typeof p1.id === 'number', JSON.stringify(p1));
t('无订阅时 push 数为 0', p1.delivered?.push === 0);

// 5. 历史
const m1 = await J('/api/messages?since=0');
t('历史里有 1 条', m1.messages?.length === 1, JSON.stringify(m1.messages?.length));
t('标题正确', m1.messages?.[0]?.title === '第17题 → C');
t('tag 保留', m1.messages?.[0]?.tag === 'q17');
t('未读数 1', m1.unread === 1, String(m1.unread));

// 6. 落盘
const jsonl = path.join(dataDir, 'messages.jsonl');
t('messages.jsonl 已写', existsSync(jsonl) && readFileSync(jsonl, 'utf8').includes('第17题'));

// 7. SSE：连上后推一条，能收到
const sseGot = [];
const ac = new AbortController();
const sseReq = fetch(`${base}/api/stream?token=${encodeURIComponent(TOKEN)}`, { signal: ac.signal });
const sseRes = await sseReq;
t('SSE 建连 200', sseRes.status === 200);
t('SSE 是 event-stream', String(sseRes.headers.get('content-type')).includes('text/event-stream'));
const reader = sseRes.body.getReader();
const dec = new TextDecoder();
(async () => {
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const s = dec.decode(value);
      for (const blk of s.split('\n\n')) {
        const ev = (blk.match(/^event: (.+)$/m) || [])[1];
        const dt = (blk.match(/^data: (.+)$/m) || [])[1];
        if (ev && dt) sseGot.push({ ev, data: JSON.parse(dt) });
      }
    }
  } catch {}
})();
await sleep(300);
const p2 = await J('/api/push', { title: '实时一条', body: 'b2' });
await sleep(400);
t('SSE 收到 hello', sseGot.some((x) => x.ev === 'hello'), JSON.stringify(sseGot.map((x) => x.ev)));
t('SSE 收到 msg', sseGot.some((x) => x.ev === 'msg' && x.data.title === '实时一条'), JSON.stringify(sseGot));
t('push 返回 sse 计数 ≥1', p2.delivered?.sse >= 1, JSON.stringify(p2.delivered));

// 8. 订阅 + Web Push 头
const ep = `http://127.0.0.1:${pushPort}/push-endpoint/abc`;
const subRes = await J('/api/subscribe', {
  subscription: { endpoint: ep, keys: { p256dh: 'Bfake', auth: 'fake' } },
  ua: 'test-agent',
});
t('订阅成功', subRes.ok === true && subRes.total === 1, JSON.stringify(subRes));

pushEnv.length = 0;
const p3 = await J('/api/push', { title: '带推送订阅', body: 'b3' });
await sleep(300);
t('向订阅端点发出了请求', pushEnv.length === 1, String(pushEnv.length));
t('Authorization 是 vapid t=..., k=...', /^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=[\w-]+$/.test(pushEnv[0]?.auth || ''), String(pushEnv[0]?.auth).slice(0, 80));
t('带 TTL 头', String(pushEnv[0]?.ttl || '').length > 0, String(pushEnv[0]?.ttl));
t('带 Urgency 头', pushEnv[0]?.urgency === 'high');
t('空载荷（content-length 0）', String(pushEnv[0]?.len) === '0', String(pushEnv[0]?.len));
t('push 成功计数 1', p3.delivered?.push === 1, JSON.stringify(p3.delivered));

// 9. 410 → 清理订阅
await J('/api/push', { title: '触发 410', body: 'b4' });
await sleep(300);
const h = await J('/api/health');
t('410 后订阅被清理', h.subs === 0, String(h.subs));

// 10. 已读
const rd = await J('/api/read', { ids: [] });
t('标记全部已读', rd.ok === true && rd.marked >= 4, JSON.stringify(rd));
const m2 = await J('/api/messages?since=0');
t('未读归零', m2.unread === 0, String(m2.unread));

// 11. 边界
const empty = await J('/api/push', {});
t('空推送拒收 400', empty.status === 400, String(empty.status));
const big = await J('/api/push', { title: 'x'.repeat(500), body: 'y'.repeat(50000) });
t('超长 body 不 500', big.status === 200 || big.status === 400, String(big.status));

ac.abort();
proc.kill();
pusher.close();
console.log(`\n${pass} 通过 / ${fail} 失败`);
if (fail) console.log('\nrelay 输出:\n' + out.slice(-1200));
process.exit(fail === 0 ? 0 : 1);
