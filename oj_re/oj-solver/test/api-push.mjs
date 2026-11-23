// test/api-push.mjs —— 起真 server + 本地接收端，验证 UI 的配置/推送接口端到端可用
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const got = [];
const recv = http.createServer((req, res) => {
  let b = '';
  req.on('data', (c) => { b += c; });
  req.on('end', () => {
    got.push({ path: req.url, auth: req.headers.authorization || null, body: (() => { try { return JSON.parse(b); } catch { return null; } })() });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"code":200}');
  });
});
const recvPort = await new Promise((r) => recv.listen(0, '127.0.0.1', () => r(recv.address().port)));
const recvBase = `http://127.0.0.1:${recvPort}`;

const dir = mkdtempSync(path.join(tmpdir(), 'oj-api-'));
const cfgFile = path.join(dir, 'config.json');
const httpPort = 7900 + Math.floor(Math.random() * 90);

const srv = spawn(process.execPath, ['server.mjs', '--http-port', String(httpPort), '--config', cfgFile], {
  cwd: path.resolve(import.meta.dirname, '..'),
  stdio: ['ignore', 'pipe', 'pipe'],
});
const srvLog = [];
srv.stdout.on('data', (d) => srvLog.push(d.toString()));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
for (let i = 0; i < 40; i++) {
  try { const r = await fetch(`http://127.0.0.1:${httpPort}/api/state`); if (r.ok) break; } catch {}
  await sleep(150);
}

const api = async (p, body) => {
  const r = await fetch(`http://127.0.0.1:${httpPort}${p}`, body === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  return r.json();
};

let pass = 0, fail = 0;
const t = (n, c, e = '') => { c ? pass++ : fail++; console.log(`  ${c ? '\x1b[32mok\x1b[0m  ' : '\x1b[31mFAIL\x1b[0m'} ${n} ${c ? '' : e}`); };

// 1. 初始配置：全空
const c0 = await api('/api/config');
t('GET /api/config 可用', c0.ok === true);
t('初始没有 bark key', c0.config?.bark?.hasKey === false, JSON.stringify(c0.config?.bark));

// 2. 未配置时推送：明确失败但不 500
const p0 = await api('/api/push', { title: 't', body: 'b' });
t('未配置时推送返回 ok=false', p0.ok === false);
t('未配置时 results 为空', Array.isArray(p0.results) && p0.results.length === 0, JSON.stringify(p0));

// 3. 保存配置
const s1 = await api('/api/config', { bark: { server: recvBase, key: 'TESTKEY999' }, group: 'OJ测试' });
t('保存配置成功', s1.ok === true, JSON.stringify(s1));
t('key 脱敏显示', String(s1.config?.bark?.key || '').includes('****'), s1.config?.bark?.key);
t('config.json 已落盘', (() => { try { return JSON.parse(readFileSync(cfgFile, 'utf8')).bark?.key === 'TESTKEY999'; } catch { return false; } })());

// 4. 推送
got.length = 0;
const p1 = await api('/api/push', { title: '第17题 → C', body: '选择：C\nC. 无监督学习' });
t('推送 ok=true', p1.ok === true, JSON.stringify(p1));
t('接收端收到 1 条', got.length === 1, String(got.length));
t('走 /push 路径', got[0]?.path === '/push', got[0]?.path);
t('带 device_key', got[0]?.body?.device_key === 'TESTKEY999');
t('带标题', got[0]?.body?.title === '第17题 → C');
t('带分组', got[0]?.body?.group === 'OJ测试');

// 5. 重复保存不带 key 时保留旧 key
const s2 = await api('/api/config', { bark: { server: recvBase, key: '' }, group: 'OJ' });
t('留空 key 保留原值', (() => { try { return JSON.parse(readFileSync(cfgFile, 'utf8')).bark?.key === 'TESTKEY999'; } catch { return false; } })(), JSON.stringify(s2.config?.bark));

// 6. 保存后立刻生效（不需要重启）
got.length = 0;
const p2 = await api('/api/push', { title: '二次', body: 'b' });
t('改配置后免重启生效', p2.ok === true && got.length === 1, JSON.stringify(p2));

// 7. relay 渠道：配置 + 真发
const s3 = await api('/api/config', { relay: { url: `${recvBase}/relayapi`, token: 'RELAYTOK-1' } });
t('relay 配置保存', s3.ok === true && s3.config?.relay?.url === `${recvBase}/relayapi`, JSON.stringify(s3.config?.relay));
t('relay 令牌不回落明文', !JSON.stringify(s3.config?.relay || {}).includes('RELAYTOK-1'), JSON.stringify(s3.config?.relay));

got.length = 0;
const pRelay = await api('/api/push', { title: '走 relay', body: 'b' });
const relayHit = got.find((g) => g.path === '/relayapi');
t('relay 收到请求', !!relayHit, JSON.stringify(got.map((g) => g.path)));
t('relay 带 Bearer', relayHit?.auth === 'Bearer RELAYTOK-1', String(relayHit?.auth));
t('bark 与 relay 同时到达', got.length === 2, String(got.length));

// 8. 非法 body 不崩
const p3 = await api('/api/sheet', { sheet: null });
t('坏 body 返回 400', p3.ok === false);

srv.kill();
recv.close();
console.log(`\n${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
