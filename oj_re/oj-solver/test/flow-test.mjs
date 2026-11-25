// test/flow-test.mjs —— 一键全流程：读屏 → 自动解题 → 自动推送（离线）
// 真浏览器 + 本地假答题页 + 本地假 LLM + 本地假推送接收端
import http from 'node:http';
import { spawn } from 'node:child_process';
import { Engine } from '../core/engine.mjs';
import { CDP, listTargets, waitPort } from '../core/cdp.mjs';
import { findChrome, sleep, tmpdir } from '../core/platform.mjs';

let pass = 0, fail = 0;
const t = (n, c, e = '') => { c ? pass++ : fail++; console.log(`  ${c ? '\x1b[32mok\x1b[0m  ' : '\x1b[31mFAIL\x1b[0m'} ${n} ${c ? '' : e}`); };

// ---------- 假 LLM：永远答 A ----------
const llmSeen = [];
const llmSrv = http.createServer((req, res) => {
  let b = '';
  req.on('data', (c) => { b += c; });
  req.on('end', () => {
    llmSeen.push({ url: req.url, body: (() => { try { return JSON.parse(b); } catch { return null; } })() });
    if (req.url === '/v1/chat/completions') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ choices: [{ message: { content: '{"answer":["A"],"confidence":"high","analysis":"测试"}' } }] }));
    }
    res.writeHead(404); res.end('{}');
  });
});
const llmPort = await new Promise((r) => llmSrv.listen(0, '127.0.0.1', () => r(llmSrv.address().port)));

// ---------- 假推送接收端 ----------
const pushed = [];
const pushSrv = http.createServer((req, res) => {
  let b = '';
  req.on('data', (c) => { b += c; });
  req.on('end', () => {
    pushed.push({ path: req.url, body: (() => { try { return JSON.parse(b); } catch { return null; } })() });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"code":200}');
  });
});
const pushPort = await new Promise((r) => pushSrv.listen(0, '127.0.0.1', () => r(pushSrv.address().port)));

// ---------- 假答题页：题目从 URL hash 切，模拟翻页 ----------
const QUESTIONS = [
  { id: 501, question_type: 1, describe: '<p>全流程题一：HTTP 默认端口？</p>', answer: [{ id: 1, title: '80' }, { id: 2, title: '8080' }] },
  { id: 502, question_type: 1, describe: '<p>全流程题二：DNS 默认端口？</p>', answer: [{ id: 1, title: '53' }, { id: 2, title: '25' }] },
];
const PAGE = `<!doctype html><meta charset="utf-8"><title>全流程答题页</title>
<div id="app"><div class="question"><h3 class="describe"></h3></div></div>
<input id="id" type="hidden" value="501">
<script>
  const QS = ${JSON.stringify(QUESTIONS)};
  window.__QS__ = QS;
  // 页面内存通道：整卷挂在组件状态里
  document.getElementById('app')._vnode = { component: { data: { examinfo: { subjectList: QS.map(q => ({
    subjectId: q.id, subjectType: q.question_type, subjectTitle: q.describe,
    subjectOptionVOList: q.answer.map(a => ({ optionTitle: a.title, optionOrder: a.id })),
  })) } }, subTree: null } };
  // 翻页：改 #id 隐藏域
  window.__go = (qid) => {
    document.getElementById('id').value = String(qid);
    const q = QS.find(x => x.id === qid);
    if (q) document.querySelector('.describe').innerHTML = q.describe;
  };
  __go(501);
</script></body>`;

const pageSrv = http.createServer((req, res) => {
  if (req.url.startsWith('/exam')) { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(PAGE); }
  res.writeHead(404); res.end();
});
const pagePort = await new Promise((r) => pageSrv.listen(0, '127.0.0.1', () => r(pageSrv.address().port)));

// ---------- 浏览器 ----------
const exe = findChrome();
if (!exe) { console.log('没有 Chrome，跳过'); console.log(`\n${pass} 通过 / ${fail} 失败`); process.exit(fail ? 1 : 0); }
const cdpPort = 9650 + Math.floor(Math.random() * 40);
const chrome = spawn(exe, [
  '--headless=new', '--disable-gpu', '--disable-extensions',
  `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${tmpdir()}/oj-flow-test-${Date.now()}`,
  'about:blank',
], { detached: true, stdio: 'ignore' });
chrome.unref();
if (!(await waitPort(cdpPort, 40))) { console.log('端口没起来'); process.exit(1); }

const tabs = await listTargets(cdpPort);
const cdp = await CDP.connect(tabs[0].webSocketDebuggerUrl);
await cdp.send('Page.enable');
await cdp.send('Page.navigate', { url: `http://127.0.0.1:${pagePort}/exam.html` });
await sleep(2000);

// ---------- Engine ----------
const logs = [];
const eng = new Engine({ port: cdpPort, quiet: true });
eng.on('log', (r) => logs.push(`[${r.level}] ${r.msg}`));
eng.llmCfg = {
  provider: 'custom', baseUrl: `http://127.0.0.1:${llmPort}/v1`, path: '/chat/completions',
  apiKey: 'K', authStyle: 'bearer', authHeaderName: 'x-api-key', extraHeaders: {},
  model: 'fake', temperature: 0, maxTokens: 256, jsonMode: true,
  responsePath: 'choices[0].message.content', timeoutMs: 10000, retries: 0,
  concurrency: 2, rps: 100, samples: 1,
};
eng.pushCfg = { bark: { key: 'TESTKEY', server: `http://127.0.0.1:${pushPort}` } };

// 先拉题
const g = await eng.grab({ timeoutMs: 4000 });
t('拉题成功（内存层）', g.ok && eng.paper.size === 2, `${g.ok}/${eng.paper.size}`);

// 开全流程
logs.length = 0;
eng.autoFlow({ interval: 500, autoSolve: true, autoPush: true });

// 等第 1 题被解 + 推
await sleep(3000);
const solved1 = eng.paper.list().find((q) => q.qid === 501);
t('第 1 题被自动解出', !!solved1?.answer, JSON.stringify(solved1?.answer));
t('第 1 题答案是 A', solved1?.answer === 'A', String(solved1?.answer));
t('LLM 被调用', llmSeen.length > 0, String(llmSeen.length));
t('LLM 请求带题干', llmSeen.some((x) => JSON.stringify(x.body || {}).includes('HTTP 默认端口')));
t('推送发出 1 条', pushed.length >= 1, String(pushed.length));
t('推送标题含题号和答案', /第1题 → A/.test(pushed[0]?.body?.title || ''), JSON.stringify(pushed[0]?.body?.title));
t('推送走 Bark /push', (pushed[0]?.path || '').includes('/push'), pushed[0]?.path);

// 翻到第 2 题
logs.length = 0;
await cdp.eval(`window.__go(502)`);
await sleep(3500);
const solved2 = eng.paper.list().find((q) => q.qid === 502);
t('翻页后第 2 题被自动解出', !!solved2?.answer, JSON.stringify(solved2?.answer));
t('第 2 题答案是 A', solved2?.answer === 'A', String(solved2?.answer));
t('推送增加到 2 条', pushed.length >= 2, String(pushed.length));
t('第 2 题推送标题正确', pushed.some((p) => /第2题 → A/.test(p?.body?.title || '')), JSON.stringify(pushed.map((p) => p.body?.title)));

// 计数
t('flow.solved >= 2', eng.flow.solved >= 2, String(eng.flow.solved));
t('flow.pushed >= 2', eng.flow.pushed >= 2, String(eng.flow.pushed));

// 重复翻回同一题不重复推送
const before = pushed.length;
await cdp.eval(`window.__go(501)`);
await sleep(2500);
t('翻回旧题不重复推送', pushed.length === before, `${before} → ${pushed.length}`);

// 停止
eng.stopFlow();
t('停止后 flow.on=false', eng.flow.on === false);
const afterStop = pushed.length;
await cdp.eval(`window.__go(502)`);
await sleep(1800);
t('停止后不再推送', pushed.length === afterStop, `${afterStop} → ${pushed.length}`);

// 无 LLM 时只对齐不解题
const eng2 = new Engine({ port: cdpPort, quiet: true });
eng2.llmCfg = null;
eng2.pushCfg = null;
await eng2.grab({ timeoutMs: 3000 });
eng2.autoFlow({ interval: 500, autoSolve: true, autoPush: true });
await sleep(2000);
t('无模型配置时不死循环、不崩', eng2.flow.solved === 0 && eng2.flow.on === true, String(eng2.flow.solved));
t('无模型时日志有提示', logs.some((m) => m.includes('模型未配置')) || eng2.logs.some((l) => l.msg.includes('模型未配置')));
eng2.stopFlow();

eng.stop();
try { process.kill(chrome.pid); } catch {}
cdp.close();
llmSrv.close(); pushSrv.close(); pageSrv.close();
console.log(`\n${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
