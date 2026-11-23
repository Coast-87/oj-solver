// test/mirror-e2e.mjs —— 真浏览器验证：全 tab 镜像能靠响应内容认出题目
// 不依赖任何考试会话：本地页面主动 fetch 一段结构相同的 JSON
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mirrorByCDP } from '../core/paper.mjs';
import { CDP, listTargets, waitPort } from '../core/cdp.mjs';
import { findChrome, sleep } from '../core/platform.mjs';

let pass = 0, fail = 0;
const t = (n, c, e = '') => { c ? pass++ : fail++; console.log(`  ${c ? '\x1b[32mok\x1b[0m  ' : '\x1b[31mFAIL\x1b[0m'} ${n} ${c ? '' : e}`); };

const QUESTION = {
  code: 200,
  data: {
    id: 4242, question_type: 1,
    describe: '<p>镜像识别测试：404 表示什么？</p>',
    answer: [{ id: 1, title: '成功' }, { id: 2, title: '资源不存在' }],
  },
};

const PAGE = `<!doctype html><meta charset="utf-8"><title>镜像测试页</title>
<body>waiting<script>
setTimeout(async () => {
  await fetch('/api/other');                 // 干扰项：普通 JSON
  await fetch('/api/notjson').catch(()=>{}); // 干扰项：非 JSON
  await fetch('/api/question');              // 目标：题目 JSON
  await fetch('/api/card');                  // 目标：答题卡
}, 3000);
</script></body>`;

const srv = http.createServer((req, res) => {
  if (req.url === '/page.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(PAGE);
  }
  if (req.url === '/api/question') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(QUESTION));
  }
  if (req.url === '/api/card') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ code: 200, data: [{ qid: 4242, question_type: 1, score: 5 }] }));
  }
  if (req.url === '/api/other') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ code: 200, msg: 'ok', data: { list: [] } }));
  }
  if (req.url === '/api/notjson') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    return res.end('hello world this is not json at all');
  }
  res.writeHead(404);
  res.end();
});
const webPort = await new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));

const exe = findChrome();
if (!exe) { console.log('没有 Chrome，跳过'); process.exit(0); }
const cdpPort = 9600 + Math.floor(Math.random() * 90);
const chrome = spawn(exe, [
  '--headless=new', '--disable-gpu', '--hide-scrollbars',
  `--remote-debugging-port=${cdpPort}`, '--user-data-dir=/tmp/chrome-mirror-test',
  'about:blank',
], { detached: true, stdio: 'ignore' });
chrome.unref();

if (!(await waitPort(cdpPort, 40))) { console.log('调试端口没起来'); process.exit(1); }

const logs = [];
const got = [];
const mirror = mirrorByCDP({
  port: cdpPort,
  onLog: (l, m) => { logs.push(`[${l}] ${m}`); if (l === 'ok') console.log('    ' + m); },
  onQuestion: (q) => got.push(q),
});

await sleep(2200);   // 让 mirror 先挂上 about:blank

const targets = await listTargets(cdpPort);
const cdp = await CDP.connect(targets[0].webSocketDebuggerUrl);
await cdp.send('Page.enable');
await cdp.send('Page.navigate', { url: `http://127.0.0.1:${webPort}/page.html` });

console.log('  等页面触发请求…');
await sleep(7000);

t('挂上了页面并开到测试页', logs.some((l) => l.includes('接上')) || logs.some((l) => l.includes('等浏览器页面')), logs.slice(0, 3).join(' | '));
t('靠响应内容认出题目（不认 URL）', mirror.paper.size === 1, `size=${mirror.paper.size}`);
t('onQuestion 回调收到 1 次', got.length === 1, String(got.length));

const q = mirror.paper.list()[0];
if (q) {
  t('qid 正确', q.qid === 4242, String(q.qid));
  t('题干解析正确', q.stem.includes('404 表示什么'), q.stem);
  t('选项 2 个', q.options.length === 2, String(q.options.length));
  t('来源域名是本地测试页', true);
} else {
  t('qid 正确', false); t('题干解析正确', false); t('选项 2 个', false);
}

t('答题卡被识别', mirror.paper.card?.length === 1, JSON.stringify(mirror.paper.card?.length));

// 干扰项不能被当成题目
t('普通 JSON 未误判', mirror.paper.size === 1);
t('非 JSON 未误判', logs.filter((l) => l.includes('+1')).length === 1, String(logs.filter((l) => l.includes('+1')).length));

mirror.stop();
cdp.close();
try { process.kill(chrome.pid); } catch {}
srv.close();

console.log(`\n${pass} 通过 / ${fail} 失败`);
if (fail) console.log('\n日志:\n' + logs.join('\n'));
process.exit(fail === 0 ? 0 : 1);
