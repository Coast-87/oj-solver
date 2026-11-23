// test/link-e2e.mjs —— 两端联动：oj-solver 的 push 模块 → relay → 手机侧 SSE
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { push, loadPushConfig } from '../../oj-solver/core/push.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const t = (n, c, e = '') => { c ? pass++ : fail++; console.log(`  ${c ? '\x1b[32mok\x1b[0m  ' : '\x1b[31mFAIL\x1b[0m'} ${n} ${c ? '' : e}`); };

const dataDir = mkdtempSync(path.join(tmpdir(), 'relay-link-'));
const port = 8300 + Math.floor(Math.random() * 150);
const TOKEN = 'LINKTOKEN-9f8e7d6c5b4a';

const proc = spawn(process.execPath, ['relay.mjs', '--port', String(port), '--host', '127.0.0.1', '--data', dataDir, '--token', TOKEN], {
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

// 手机侧 SSE（模拟浏览器）
const got = [];
const ac = new AbortController();
const res = await fetch(`${base}/api/stream?token=${encodeURIComponent(TOKEN)}`, { signal: ac.signal });
const reader = res.body.getReader();
const dec = new TextDecoder();
(async () => {
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      for (const blk of dec.decode(value).split('\n\n')) {
        const ev = (blk.match(/^event: (.+)$/m) || [])[1];
        const dt = (blk.match(/^data: (.+)$/m) || [])[1];
        if (ev && dt) got.push({ ev, data: JSON.parse(dt) });
      }
    }
  } catch {}
})();
await sleep(250);

// oj-solver 侧：按 config.json 的形态构造
const cfg = {
  relay: { url: `${base}/api/push`, token: TOKEN },
  group: 'OJ',
  sound: 'minuet',
};

const r1 = await push(cfg, { title: '第17题 → C', body: 'C. 无监督学习\n置信 高', tag: 'q17' });
t('oj-solver 推 relay 成功', r1.length === 1 && r1[0].ch === 'relay' && r1[0].ok, JSON.stringify(r1));

await sleep(400);
t('手机侧 SSE 收到这条', got.some((g) => g.ev === 'msg' && g.data.title === '第17题 → C'), JSON.stringify(got.map((g) => g.ev)));
t('正文完整送达', got.some((g) => g.ev === 'msg' && g.data.body.includes('无监督学习')));
t('tag 透传', got.some((g) => g.ev === 'msg' && g.data.tag === 'q17'));

// 带其他渠道一起推，relay 不受影响
const r2 = await push({ ...cfg, webhook: 'http://127.0.0.1:1/nope' }, { title: '多渠道路径', body: 'b' });
const relayPart = r2.find((x) => x.ch === 'relay');
t('其他渠道失败不影响 relay', relayPart?.ok === true, JSON.stringify(r2));

// 错 token
const r3 = await push({ relay: { url: `${base}/api/push`, token: 'WRONG' } }, { title: 'x', body: 'y' });
t('错 token 推 relay 报失败但抛出', r3.length === 1 && r3[0].ok === false && r3[0].status === 401, JSON.stringify(r3));

// relay 挂掉
const r4 = await push({ relay: { url: 'http://127.0.0.1:1/api/push', token: 'x' } }, { title: 'x', body: 'y' });
t('relay 不可达时标记失败', r4.length === 1 && r4[0].ok === false && !!r4[0].reason, JSON.stringify(r4));

// 环境变量形态
process.env.PUSH_RELAY = `${base}/api/push`;
process.env.PUSH_RELAY_TOKEN = TOKEN;
const c2 = loadPushConfig(null);
t('环境变量能配 relay', c2.relay?.url === `${base}/api/push` && c2.relay?.token === TOKEN, JSON.stringify(c2.relay));

// 历史里能查到
const h = await (await fetch(`${base}/api/messages?since=0&token=${TOKEN}`)).json();
t('relay 侧历史有记录', h.messages.length >= 2, String(h.messages?.length));

ac.abort();
proc.kill();
console.log(`\n${pass} 通过 / ${fail} 失败`);
if (fail) console.log('\nrelay 输出:\n' + out.slice(-800));
process.exit(fail === 0 ? 0 : 1);
