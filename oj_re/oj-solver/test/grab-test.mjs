// test/grab-test.mjs —— 一键拉题：内存层规范化 + 编排回退（离线，本地假页面）
import http from 'node:http';
import { spawn } from 'node:child_process';
import { normalizeGeneric } from '../core/memory.mjs';
import { Engine } from '../core/engine.mjs';
import { CDP, listTargets, waitPort } from '../core/cdp.mjs';
import { findChrome, sleep, tmpdir } from '../core/platform.mjs';

let pass = 0, fail = 0;
const t = (n, c, e = '') => { c ? pass++ : fail++; console.log(`  ${c ? '\x1b[32mok\x1b[0m  ' : '\x1b[31mFAIL\x1b[0m'} ${n} ${c ? '' : e}`); };

// ---------- normalizeGeneric：三种形状 ----------
// ① 本站 OJ 形状
const oj = normalizeGeneric({
  id: 100, question_type: 1,
  describe: '<p>404 表示什么？</p>',
  answer: [{ id: 1, title: '成功' }, { id: 2, title: '资源不存在' }],
}, 1);
t('OJ 形状：qid 取自 id', oj && oj.qid === 100, JSON.stringify(oj?.qid));
t('OJ 形状：题干去 HTML', oj && oj.stem === '404 表示什么？', JSON.stringify(oj?.stem));
t('OJ 形状：选项 2 个且带字母', oj && oj.options.length === 2 && oj.options[0].key === 'A' && oj.options[1].key === 'B');
t('OJ 形状：题型单选', oj && oj.type === 1 && oj.typeName === '单选题');

// ② Sxz 形状
const sxz = normalizeGeneric({
  subjectId: 888, subjectType: 3,
  subjectTitle: '以下哪些属于关系型数据库？',
  subjectOptionVOList: [
    { optionTitle: 'MySQL', optionOrder: 2 },
    { optionTitle: 'PostgreSQL', optionOrder: 1 },
  ],
}, 2);
t('Sxz 形状：qid 取自 subjectId', sxz && sxz.qid === 888, JSON.stringify(sxz?.qid));
t('Sxz 形状：读 subjectTitle', sxz && sxz.stem.includes('关系型数据库'), JSON.stringify(sxz?.stem));
t('Sxz 形状：按 optionOrder 排序', sxz && sxz.options[0].text === 'PostgreSQL' && sxz.options[1].text === 'MySQL',
  JSON.stringify(sxz?.options.map((o) => o.text)));
t('Sxz 形状：题型多选题', sxz && sxz.type === 3, String(sxz?.type));

// ③ 通用形状 + 判断题推断
const gen = normalizeGeneric({ title: '二叉树每个节点最多有两个子节点。', choices: ['对', '错'] }, 3);
t('通用形状：读 title + choices', gen && gen.stem.includes('二叉树') && gen.options.length === 2);
t('判断题由选项内容推断', gen && gen.type === 3, String(gen?.type));

// ④ 无选项 → 填空
const blank = normalizeGeneric({ stem: 'HTTP 默认端口是 ____。' }, 4);
t('无选项判为填空', blank && blank.type === 5, String(blank?.type));

// ⑤ 无题干 → 丢弃
t('无题干返回 null', normalizeGeneric({ id: 1, options: ['a', 'b'] }) === null);
t('非对象返回 null', normalizeGeneric(null) === null && normalizeGeneric('x') === null);

// ⑥ 题干过短（纯 HTML 空壳）→ 丢弃
t('空题干返回 null', normalizeGeneric({ id: 9, describe: '<p>  </p>' }) === null);

// ---------- 端到端：真浏览器 + 假考试页 ----------
// 页面把整卷挂在 Vue 风格的对象上，内存层应零请求读出
const PAPER = {
  data: {
    subjectList: [
      { subjectId: 11, subjectType: 1, subjectTitle: '内存层第一题：HTML 的全称是什么？', subjectOptionVOList: [{ optionTitle: 'HyperText Markup Language', optionOrder: 1 }, { optionTitle: 'High Level Language', optionOrder: 2 }] },
      { subjectId: 12, subjectType: 1, subjectTitle: '内存层第二题：HTTP 状态码 200 表示？', subjectOptionVOList: [{ optionTitle: '成功', optionOrder: 1 }, { optionTitle: '未找到', optionOrder: 2 }] },
      { subjectId: 13, subjectType: 3, subjectTitle: '内存层第三题：以下哪些是编程语言？', subjectOptionVOList: [{ optionTitle: 'Python', optionOrder: 1 }, { optionTitle: 'HTML', optionOrder: 2 }] },
    ],
  },
};

const PAGE = `<!doctype html><meta charset="utf-8"><title>内存测试答题页</title>
<div id="app"><div class="question">占位</div></div>
<script>
  // 伪装成 Vue 3 的组件实例树：内存探测会走 #app._vnode.component
  window.__PAPER__ = ${JSON.stringify(PAPER)};
  const inst = { data: { examinfo: window.__PAPER__.data }, subTree: null };
  document.getElementById('app')._vnode = { component: inst };
</script></body>`;

// 干扰页：有大量对象但没有题目数组
const NOISE = `<!doctype html><meta charset="utf-8"><title>干扰页</title><div id="app"></div>
<script>
  const inst = { data: { list: [{ a: 1 }, { b: 2 }], settings: { theme: 'dark' } }, subTree: null };
  document.getElementById('app')._vnode = { component: inst };
</script></body>`;

// React 风格：整卷挂在 fiber 的 hook 链上
const REACT_PAGE = `<!doctype html><meta charset="utf-8"><title>React 答题页</title><div id="root"></div>
<script>
  const questions = [
    { id: 201, question_type: 1, describe: '<p>React 里更新状态用哪个 API？</p>', answer: [{ id: 1, title: 'setState' }, { id: 2, title: 'render' }] },
    { id: 202, question_type: 1, describe: '<p>React 的 key 用来做什么？</p>', answer: [{ id: 1, title: '帮助 diff' }, { id: 2, title: '加密' }] },
  ];
  const hook = { memoizedState: { questions }, next: null };
  const fiber = { memoizedState: hook, memoizedProps: {}, child: null, sibling: null, return: null, alternate: null };
  document.getElementById('root').__reactContainer$abc = fiber;
</script></body>`;

// window 全局风格
const GLOBAL_PAGE = `<!doctype html><meta charset="utf-8"><title>全局状态答题页</title><div id="app"></div>
<script>
  window.__INITIAL_STATE__ = { exam: { paperList: [
    { subjectId: 301, subjectType: 1, subjectTitle: 'Vue 里监听数据变化用哪个？', subjectOptionVOList: [{ optionTitle: 'watch', optionOrder: 1 }, { optionTitle: 'filter', optionOrder: 2 }] },
    { subjectId: 302, subjectType: 1, subjectTitle: 'Vue 3 的组合式 API 函数名？', subjectOptionVOList: [{ optionTitle: 'setup', optionOrder: 1 }, { optionTitle: 'created', optionOrder: 2 }] },
  ] } };
</script></body>`;

const srv = http.createServer((req, res) => {
  if (req.url === '/exam.html') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(PAGE); }
  if (req.url === '/noise.html') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(NOISE); }
  if (req.url === '/react.html') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(REACT_PAGE); }
  if (req.url === '/global.html') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(GLOBAL_PAGE); }
  res.writeHead(404); res.end();
});
const webPort = await new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));

const exe = findChrome();
if (!exe) { console.log('没有 Chrome，跳过端到端部分'); console.log(`\n${pass} 通过 / ${fail} 失败`); process.exit(fail ? 1 : 0); }

const cdpPort = 9500 + Math.floor(Math.random() * 90);
const chrome = spawn(exe, [
  '--headless=new', '--disable-gpu', '--disable-extensions', '--hide-scrollbars',
  `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${tmpdir()}/oj-grab-test-${Date.now()}`,
  'about:blank',
], { detached: true, stdio: 'ignore' });
chrome.unref();
if (!(await waitPort(cdpPort, 40))) { console.log('调试端口没起来'); process.exit(1); }

const openTab = async (url) => {
  const targets = await listTargets(cdpPort);
  const blank = targets.find((x) => x.url === 'about:blank') || targets[0];
  const c = await CDP.connect(blank.webSocketDebuggerUrl);
  await c.send('Page.enable');
  await c.send('Page.navigate', { url });
  await sleep(1500);
  c.close();
};

// 先只开干扰页：内存层应明确未命中
await openTab(`http://127.0.0.1:${webPort}/noise.html`);

const logs = [];
const eng = new Engine({ port: cdpPort, quiet: true });
eng.on('log', (r) => logs.push(r.msg));

const { readPaperFromMemory } = await import('../core/memory.mjs');
const miss = await readPaperFromMemory({ port: cdpPort, onLog: () => {} });
t('干扰页不误命中', miss === null, JSON.stringify(miss && { n: miss.questions.length }));

// 开真答题页：内存层应命中 3 题
await openTab(`http://127.0.0.1:${webPort}/exam.html`);
const hit = await readPaperFromMemory({ port: cdpPort, onLog: (l, m) => logs.push(m) });
t('内存层命中答题页', !!hit, JSON.stringify(hit && hit.how));
t('内存层读出 3 题', hit && hit.questions.length === 3, String(hit?.questions.length));
t('内存层题型正确', hit && hit.questions[0].type === 1 && hit.questions[2].type === 3,
  JSON.stringify(hit?.questions.map((q) => q.type)));
t('内存层题干正确', hit && hit.questions[0].stem.includes('HTML 的全称'), hit?.questions[0]?.stem);

// React fiber 路径
await openTab(`http://127.0.0.1:${webPort}/react.html`);
const hitReact = await readPaperFromMemory({ port: cdpPort, onLog: () => {} });
t('React fiber 命中', !!hitReact, JSON.stringify(hitReact?.how));
t('React 读出 2 题', hitReact && hitReact.questions.length === 2, String(hitReact?.questions.length));
t('React 走 react-fiber 分支', hitReact && hitReact.how === 'react-fiber', String(hitReact?.how));
t('React 题干正确', hitReact && hitReact.questions[0].stem.includes('更新状态'), hitReact?.questions[0]?.stem);

// window 全局路径
await openTab(`http://127.0.0.1:${webPort}/global.html`);
const hitGlobal = await readPaperFromMemory({ port: cdpPort, onLog: () => {} });
t('全局状态命中', !!hitGlobal, JSON.stringify(hitGlobal?.how));
t('全局状态读出 2 题', hitGlobal && hitGlobal.questions.length === 2, String(hitGlobal?.questions.length));
t('全局走 __INITIAL_STATE__', hitGlobal && String(hitGlobal.how).includes('__INITIAL_STATE__'), String(hitGlobal?.how));
t('全局题干正确', hitGlobal && hitGlobal.questions[0].stem.includes('监听数据变化'), hitGlobal?.questions[0]?.stem);

// 回到 Vue 页做编排测试（此页是 grab 要用的那一份）
await openTab(`http://127.0.0.1:${webPort}/exam.html`);

// ---------- 编排：四层回退 ----------
// 接口直拉会失败（假端口没有那两个接口），内存层应接手
logs.length = 0;
const g = await eng.grab({ timeoutMs: 4000 });
t('grab 成功', g.ok === true, JSON.stringify(g.error));
t('grab 由内存层完成', g.via === '页面内存', String(g.via));
t('grab 题库 3 题', eng.paper.size === 3, String(eng.paper.size));
t('grab 返回分层记录', Array.isArray(g.layers) && g.layers.length >= 2, JSON.stringify(g.layers?.map((x) => x.layer)));
t('第一层接口直拉记为失败', g.layers[0].layer === '接口直拉' && g.layers[0].ok === false, JSON.stringify(g.layers[0]));
t('日志有四层顺序', logs.some((m) => m.includes('① 接口直拉')) && logs.some((m) => m.includes('② 页面内存')));

// 并发保护：拉取中再点一次要被挡住
eng._grabbing = true;
const dup = await eng.grab({ timeoutMs: 500 });
eng._grabbing = false;
t('拉取中重复调用被拒', dup.ok === false && dup.error === '正在拉取中', JSON.stringify(dup));

eng.stop();
try { process.kill(chrome.pid); } catch {}
srv.close();
console.log(`\n${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
