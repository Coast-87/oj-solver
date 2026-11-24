// test/tenant-e2e.mjs —— 多租户隔离：两个用户之间不能看到彼此的题、设备、在线连接
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const t = (n, c, e = '') => { c ? pass++ : fail++; console.log(`  ${c ? '\x1b[32mok\x1b[0m  ' : '\x1b[31mFAIL\x1b[0m'} ${n} ${c ? '' : e}`); };

// 假推送端点：记录每次请求带的是哪个 endpoint，用来验证只推给该用户的设备
const pushHits = [];
const pusher = http.createServer((req, res) => {
  pushHits.push({ url: req.url, auth: (req.headers.authorization || '').slice(0, 20) });
  res.writeHead(201);
  res.end();
});
const pushPort = await new Promise((r) => pusher.listen(0, '127.0.0.1', () => r(pusher.address().port)));

const dataDir = mkdtempSync(path.join(tmpdir(), 'relay-tenant-'));
const port = 8400 + Math.floor(Math.random() * 150);
const ADMIN = 'ADMINTOKEN-tenant-test-1';

const proc = spawn(process.execPath, ['relay.mjs', '--port', String(port), '--host', '127.0.0.1', '--data', dataDir, '--token', ADMIN], {
  cwd: path.resolve(import.meta.dirname, '..'),
  stdio: ['ignore', 'pipe', 'pipe'],
});
let out = '';
proc.stdout.on('data', (d) => { out += d; });
proc.stderr.on('data', (d) => { out += d; });

const base = `http://127.0.0.1:${port}`;
for (let i = 0; i < 60; i++) {
  try { const r = await fetch(base + '/api/health'); if (r.ok) break; } catch {}
  await sleep(150);
}

const call = async (p, { token, body, method } = {}) => {
  const r = await fetch(base + p, {
    method: method || (body === undefined ? 'GET' : 'POST'),
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let j = null;
  try { j = await r.json(); } catch {}
  return { status: r.status, ...(j || {}) };
};

// ---------- 1. 管理员建两个用户 ----------
const ua = await call('/api/admin/users', { token: ADMIN, body: { name: '用户A' } });
const ub = await call('/api/admin/users', { token: ADMIN, body: { name: '用户B' } });
t('建用户 A 成功', ua.ok === true && !!ua.token, JSON.stringify(ua).slice(0, 120));
t('建用户 B 成功', ub.ok === true && !!ub.token);
t('两个 token 不同', ua.token !== ub.token);
t('新建的都不是管理员', ua.user.admin === false && ub.user.admin === false);
t('明文 token 只在创建时返回', typeof ua.token === 'string' && ua.token.length >= 32, String(ua.token?.length));

const TA = ua.token, TB = ub.token;
const IA = ua.user.id, IB = ub.user.id;

// ---------- 2. 各自推送，消息互不可见 ----------
await call('/api/push', { token: TA, body: { title: 'A 的第1题', body: 'A 的答案', tag: 'qA' } });
await call('/api/push', { token: TB, body: { title: 'B 的第1题', body: 'B 的答案', tag: 'qB' } });

const ma = await call('/api/messages?since=0', { token: TA });
const mb = await call('/api/messages?since=0', { token: TB });
t('A 只看到自己的 1 条', ma.messages?.length === 1, String(ma.messages?.length));
t('A 看到的是自己的内容', ma.messages?.[0]?.title === 'A 的第1题', ma.messages?.[0]?.title);
t('B 只看到自己的 1 条', mb.messages?.length === 1, String(mb.messages?.length));
t('B 看到的是自己的内容', mb.messages?.[0]?.title === 'B 的第1题');
t('A 的未读只算自己', ma.unread === 1, String(ma.unread));

// ---------- 3. SSE 不串号 ----------
const gotA = [];
const ac = new AbortController();
const connA = await fetch(`${base}/api/stream?token=${encodeURIComponent(TA)}`, { signal: ac.signal });
const rd = connA.body.getReader();
const dec = new TextDecoder();
(async () => {
  try {
    while (true) {
      const { done, value } = await rd.read();
      if (done) break;
      for (const blk of dec.decode(value).split('\n\n')) {
        const ev = (blk.match(/^event: (.+)$/m) || [])[1];
        const dt = (blk.match(/^data: (.+)$/m) || [])[1];
        if (ev && dt) gotA.push({ ev, data: JSON.parse(dt) });
      }
    }
  } catch {}
})();
await sleep(350);

// B 推一条，A 的连接不该收到
await call('/api/push', { token: TB, body: { title: 'B 偷偷推的', body: 'x' } });
await sleep(600);
t('A 的 SSE 没收到 B 的推送', !gotA.some((x) => x.ev === 'msg' && x.data.title === 'B 偷偷推的'), JSON.stringify(gotA.map((x) => x.data?.title)));

// A 推一条，A 应该收到
await call('/api/push', { token: TA, body: { title: 'A 自己推的', body: 'y' } });
await sleep(600);
t('A 的 SSE 收到自己的推送', gotA.some((x) => x.ev === 'msg' && x.data.title === 'A 自己推的'), JSON.stringify(gotA.map((x) => x.data?.title)));

// hello 里带身份
t('SSE hello 带身份', gotA.some((x) => x.ev === 'hello' && x.data.user?.id === IA), JSON.stringify(gotA.find((x) => x.ev === 'hello')?.data?.user));

// ---------- 4. 设备隔离 ----------
await call('/api/subscribe', { token: TA, body: { subscription: { endpoint: `http://127.0.0.1:${pushPort}/devA`, keys: { p256dh: 'BfakeA', auth: 'aA' } }, ua: 'A-phone' } });
await call('/api/subscribe', { token: TB, body: { subscription: { endpoint: `http://127.0.0.1:${pushPort}/devB`, keys: { p256dh: 'BfakeB', auth: 'aB' } }, ua: 'B-phone' } });

const whoA = await call('/api/whoami', { token: TA });
const whoB = await call('/api/whoami', { token: TB });
t('A 只有 1 台设备', whoA.devices === 1, String(whoA.devices));
t('B 只有 1 台设备', whoB.devices === 1, String(whoB.devices));

pushHits.length = 0;
await call('/api/push', { token: TA, body: { title: '只该发给A', body: 'z' } });
await sleep(350);
t('只推了 A 的设备（1 次）', pushHits.length === 1, JSON.stringify(pushHits.map((h) => h.url)));
t('推到的是 devA', pushHits[0]?.url === '/devA', pushHits[0]?.url);

// ---------- 5. 已读隔离 ----------
await call('/api/read', { token: TA, body: { ids: [] } });
const mb2 = await call('/api/messages?since=0', { token: TB });
t('A 全部已读不影响 B 的未读（B 有 2 条仍未读）', mb2.unread === 2, String(mb2.unread));
const ma2 = await call('/api/messages?since=0', { token: TA });
t('A 自己的未读已清零', ma2.unread === 0, String(ma2.unread));

// ---------- 6. 越权 ----------
const forbidden = await call('/api/admin/users', { token: TA });
t('普通用户访问管理接口 403', forbidden.status === 403, String(forbidden.status));
const noTok = await call('/api/messages?since=0', {});
t('无 token 401', noTok.status === 401);
const badTok = await call('/api/push', { token: 'nope', body: { title: 'x' } });
t('错 token 401', badTok.status === 401);

// ---------- 7. 禁用 / 重置 token ----------
await call(`/api/admin/users/${IA}/disable`, { token: ADMIN, method: 'POST', body: {} });
const afterDisable = await call('/api/messages?since=0', { token: TA });
t('禁用后旧 token 立即失效', afterDisable.status === 401, String(afterDisable.status));
await call(`/api/admin/users/${IA}/enable`, { token: ADMIN, method: 'POST', body: {} });
const afterEnable = await call('/api/messages?since=0', { token: TA });
t('重新启用后恢复', afterEnable.status === 200, String(afterEnable.status));

const rk = await call(`/api/admin/users/${IB}/token`, { token: ADMIN, method: 'POST', body: {} });
t('重置 token 返回新值', !!rk.token && rk.token !== TB);
const oldTokenDead = await call('/api/messages?since=0', { token: TB });
t('旧 token 立刻失效', oldTokenDead.status === 401, String(oldTokenDead.status));
const newTokenOk = await call('/api/messages?since=0', { token: rk.token });
t('新 token 可用且数据还在', newTokenOk.status === 200 && newTokenOk.messages?.length === 2, String(newTokenOk.messages?.length));

// ---------- 8. 管理列表 ----------
const list = await call('/api/admin/users', { token: ADMIN });
t('管理列表 3 个用户', list.users?.length === 3, String(list.users?.length));
t('列表里 token 是掩码', list.users.every((u) => u.tokenMasked && u.tokenMasked.includes('…')), JSON.stringify(list.users.map((u) => u.tokenMasked)));
t('列表不含明文 token', !JSON.stringify(list).includes(TA) && !JSON.stringify(list).includes(rk.token));

// ---------- 9. 落盘结构 ----------
const usersFile = JSON.parse(readFileSync(path.join(dataDir, 'users.json'), 'utf8'));
t('users.json 保存了 3 个用户', Object.keys(usersFile).length === 3);
const lines = readFileSync(path.join(dataDir, 'messages.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
t('每条消息都带 uid', lines.every((m) => typeof m.uid === 'string' && m.uid.startsWith('u_')), JSON.stringify(lines.map((m) => m.uid)));
t('A 的消息 uid 正确', lines.filter((m) => m.uid === IA).length >= 2, String(lines.filter((m) => m.uid === IA).length));

ac.abort();
proc.kill();
pusher.close();
console.log(`\n${pass} 通过 / ${fail} 失败`);
if (fail) console.log('\nrelay 输出:\n' + out.slice(-1500));
process.exit(fail === 0 ? 0 : 1);
