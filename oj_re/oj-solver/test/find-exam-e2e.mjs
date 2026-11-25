// test/find-exam-e2e.mjs —— 换一套考试系统也能找到答题页：不认域名、不认路径，只看界面特征
import http from 'node:http';
import { spawn } from 'node:child_process';
import { findExamTarget, listTargets, CDP, waitPort } from '../core/cdp.mjs';
import { findChrome, sleep } from '../core/platform.mjs';

let pass = 0, fail = 0;
const t = (n, c, e = '') => { c ? pass++ : fail++; console.log(`  ${c ? '\x1b[32mok\x1b[0m  ' : '\x1b[31mFAIL\x1b[0m'} ${n} ${c ? '' : e}`); };

// 模拟"另一家"考试系统：域名、路径、类名都和 oj.52jingsai.com 不一样
const HOME = `<!doctype html><meta charset="utf-8"><title>某考试平台首页</title>
<body><h1>欢迎</h1><p>请选择你的考试</p><a href="/quiz.html">开始</a></body>`;

const QUIZ = `<!doctype html><meta charset="utf-8"><title>在线答题 - X系统</title>
<body>
<div class="exam-head">第 3 / 60 题</div>
<input type="hidden" id="id" value="8899">
<div class="question">
  <p>下列哪个是 TCP 的三次握手第一步？</p>
  <div class="answer_choice">
    <label class="answer_item" data-k="A"><input type="radio" name="answer" value="A">A. 客户端发送 SYN</label>
    <label class="answer_item" data-k="B"><input type="radio" name="answer" value="B">B. 服务端发送 FIN</label>
    <label class="answer_item" data-k="C"><input type="radio" name="answer" value="C">C. 客户端发送 ACK</label>
  </div>
</div>
<button>上一题</button><button>下一题</button><button>交卷</button>
</body>`;

const srv = http.createServer((req, res) => {
  if (req.url === '/home.html' || req.url === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(HOME);
  }
  if (req.url === '/quiz.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(QUIZ);
  }
  res.writeHead(404); res.end();
});
const webPort = await new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));

const exe = findChrome();
if (!exe) { console.log('没有 Chrome，跳过'); process.exit(0); }
const cdpPort = 9700 + Math.floor(Math.random() * 90);
const chrome = spawn(exe, [
  '--headless=new', '--disable-gpu', `--remote-debugging-port=${cdpPort}`,
  '--user-data-dir=/tmp/chrome-findexam-test', 'about:blank',
], { detached: true, stdio: 'ignore' });
chrome.unref();
if (!(await waitPort(cdpPort, 40))) { console.log('端口没起来'); process.exit(1); }

// 先开一个不像答题的首页
async function openTab(url) {
  const targets = await listTargets(cdpPort);
  const blank = targets.find((x) => x.url === 'about:blank') || targets[0];
  const cdp = await CDP.connect(blank.webSocketDebuggerUrl);
  await cdp.send('Page.enable');
  await cdp.send('Page.navigate', { url });
  await sleep(1200);
  cdp.close();
}

await openTab(`http://127.0.0.1:${webPort}/home.html`);

// 1) 只有首页时，不该误认
const r1 = await findExamTarget({ port: cdpPort });
t('只有首页时不误认', r1.target === null, JSON.stringify(r1.tried?.map((x) => [x.url.slice(-20), x.score])));
t('首页界面分低于阈值', (r1.tried?.[0]?.score ?? 99) < 4, String(r1.tried?.[0]?.score));
try { r1.cdp?.close(); } catch {}

// 2) 打开"别家"答题页后，要认出来
await openTab(`http://127.0.0.1:${webPort}/quiz.html`);
await sleep(800);
const r2 = await findExamTarget({ port: cdpPort });
t('认出了答题页', !!r2.target, JSON.stringify(r2.tried?.map((x) => [x.url.slice(-22), x.score])));
t('认出的是 quiz.html', (r2.target?.url || '').includes('quiz.html'), r2.target?.url);
t('界面分达到阈值', r2.score >= 4, String(r2.score));

const info = r2.info || {};
t('识别到题目容器', info.hasQ === true, JSON.stringify(info));
t('识别到选项数 ≥2', (info.opts || 0) >= 2, String(info.opts));
t('识别到 #id 隐藏域', info.hasId === true, String(info.hasId));
t('识别到关键文案', info.kw === true, String(info.kw));
t('拿到了页面标题', (info.title || '').includes('答题'), info.title);

// 3) 探测时保持连接可用，能直接在页面里读数据
if (r2.cdp) {
  const v = await r2.cdp.eval(`(() => { const e = document.querySelector('#id'); return e ? e.value : null; })()`);
  t('探测后连接可直接用（读到 qid）', v === '8899', String(v));
  const opts = await r2.cdp.eval(`document.querySelectorAll('.answer_item').length`);
  t('能数出选项', opts === 3, String(opts));
}

// 4) hostMatch 指定不存在的域名时，仍能靠界面特征兜底
try { r2.cdp?.close(); } catch {}
await sleep(300);
const r3 = await findExamTarget({ port: cdpPort, hostMatch: ['oj.52jingsai.com'] });
t('hostMatch 不匹配时靠界面兜底', (r3.target?.url || '').includes('quiz.html'), r3.target?.url);
try { r3.cdp?.close(); } catch {}

// 5) 页面列表里带分数，便于排查
t('返回里带每页得分', Array.isArray(r3.tried) && r3.tried.length >= 1, JSON.stringify(r3.tried?.map((x) => x.score)));

try { process.kill(chrome.pid); } catch {}
srv.close();
console.log(`\n${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
