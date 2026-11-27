#!/usr/bin/env node
// cli.mjs —— 命令行入口（macOS / Windows 同一份）
import { Engine } from './core/engine.mjs';
import { listTargets, version, waitPort, probeTarget, rankByUrl, isWebUrl } from './core/cdp.mjs';
import { exportAll } from './core/export.mjs';
import { loadPushConfig } from './core/push.mjs';
import { loadLlmConfig, solveAll } from './core/llm.mjs';
import { launchChrome, findChrome, findBrowserByKind, chromeCandidates, stampDir, dataDir, IS_WIN, IS_MAC, OS_NAME, openBrowser } from './core/platform.mjs';
import { Paper, API as DEFAULT_API, normalizeQuestion, pullByCDP } from './core/paper.mjs';
import { loadSheet, advise, renderAdvice, matchOptions } from './core/sheet.mjs';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const flag = (n) => argv.includes(n);
const opt = (n, d = null) => {
  const i = argv.indexOf(n);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d;
};
const multi = (n) => { const v = opt(n); return v ? v.split(',').map((s) => s.trim()).filter(Boolean) : []; };

const PORT = Number(opt('--port', 9222));
const OUT = opt('--out', null);
const CFG = opt('--config', path.join(HERE, 'config.json'));
const SHEET = opt('--sheet', path.join(HERE, 'sheet', 'answers.json'));

const C = process.stdout.isTTY
  ? { g: '\x1b[32m', y: '\x1b[33m', r: '\x1b[31m', d: '\x1b[2m', b: '\x1b[1m', x: '\x1b[0m' }
  : { g: '', y: '', r: '', d: '', b: '', x: '' };

function banner() {
  console.log(`${C.b}oj-solver${C.x} ${C.d}· ${OS_NAME} · Node ${process.version}${C.x}`);
}

function resolveBrowser() {
  const explicit = opt('--chrome-bin');
  if (explicit) return explicit;
  const kind = opt('--browser', 'auto');
  const hit = findBrowserByKind(kind);
  if (!hit && kind !== 'auto') {
    console.log(`${C.y}没找到 ${kind}，可用: ${chromeCandidates().filter(existsSync).join(' | ') || '无'}${C.x}`);
  }
  return hit;
}

async function ensureChrome({ launch = false, url = process.env.EXAM_LAUNCH_URL || 'about:blank' } = {}) {
  let v = await version(PORT);
  if (v) return v;
  if (!launch) return null;
  const exe = resolveBrowser();
  if (!exe) { console.log(`${C.r}未找到 Chrome/Edge${C.x}，用 --chrome-bin 指定或手动启动带 --remote-debugging-port=${PORT}`); return null; }
  console.log(`${C.d}启动 ${exe}${C.x}`);
  launchChrome({ port: PORT, url, bin: exe });
  const ok = await waitPort(PORT, 40);
  return ok ? await version(PORT) : null;
}

// ---------------- probe ----------------
async function cmdProbe() {
  banner();
  const v = await ensureChrome({ launch: flag('--launch') });
  if (!v) {
    console.log(`${C.y}调试端口 ${PORT} 未就绪${C.x}`);
    console.log(`  1) 先跑: node cli.mjs --launch`);
    console.log(`  2) 或手动: Chrome 加 --remote-debugging-port=${PORT} 启动`);
    console.log(`  ${C.d}注意：已开着的 Chrome 加参数无效，必须新起一个实例（--launch 会用独立 profile）${C.x}`);
    return 1;
  }
  console.log(`${C.g}端口就绪${C.x} ${v.Browser}`);
  const t = await listTargets(PORT);
  if (!t.length) { console.log('没有 page target'); return 1; }
  let best = null;
  // 只列网站页面，扩展的 background_page / service_worker 与 chrome-extension:// 页不算
  for (const x of rankByUrl(t.filter((y) => y.type === 'page' && isWebUrl(y.url)))) {
    const r = await probeTarget(x);
    const ok = r.score >= 4;
    if (ok && !best) best = { x, r };
    console.log(`  ${ok ? C.g + '命中' : '    '}${C.x} 界面分${String(r.score).padStart(2)}  ${(r.info?.title || x.title || '(无标题)').slice(0, 24).padEnd(26)} ${x.url.slice(0, 54)}`);
    try { r.cdp?.close(); } catch {}
  }
  if (!best) console.log(`${C.y}没有页面像答题界面。先登录 → 进比赛页 → 点「进入考试」${C.x}`);
  return 0;
}

// ---------------- 主流程 ----------------
async function main() {
  if (flag('--help') || argv.length === 0) return usage();

  if (flag('--probe')) return cmdProbe();
  if (flag('--self-test')) return selfTest();

  banner();
  const pushCfg = loadPushConfig(CFG);
  const llmCfg = loadLlmConfig(CFG);

  if (flag('--push-test')) {
    const on = {
      bark: !!pushCfg.bark?.key, wecom: !!pushCfg.wecom, feishu: !!pushCfg.feishu,
      webhook: !!pushCfg.webhook, relay: !!pushCfg.relay?.url,
    };
    for (const [ch, v] of Object.entries(on)) console.log(`  ${ch}: ${v ? '已配置' : '未配置'}`);
    const r = await (await import('./core/push.mjs')).push(pushCfg, { title: 'oj-solver 推送测试', body: `${OS_NAME} · ${new Date().toLocaleString()}` });
    if (!r.length) console.log(`${C.y}没有任何推送渠道可用${C.x}`);
    r.forEach((x) => console.log(`  ${x.ok ? C.g + 'ok' : C.r + 'fail'}${C.x} ${x.ch} ${x.reason || x.status || ''}`));
    return r.some((x) => x.ok) ? 0 : 1;
  }

  const v = await ensureChrome({ launch: flag('--launch') });
  if (!v) {
    console.log(`${C.r}调试端口 ${PORT} 未就绪${C.x}。先跑 ${C.b}node cli.mjs --launch --probe${C.x}，或手动带 --remote-debugging-port 启动 Chrome`);
    return 1;
  }

  const examCfg = (() => { try { return JSON.parse(readFileSync(CFG, 'utf8')).exam || {}; } catch { return {}; } })();
  const hostMatch = multi('--host-match').length ? multi('--host-match')
    : (Array.isArray(examCfg.hostMatch) ? examCfg.hostMatch : []);
  const examApi = { ...DEFAULT_API, ...(examCfg.api || {}) };
  const eng = new Engine({ port: PORT, sheetFile: SHEET, pushCfg, quiet: flag('--quiet'), hostMatch, api: examApi, segment: opt('--segment', examCfg.segment || 'both') });
  eng.loadSheetFile();

  // 取数
  let paper = null;
  if (flag('--dom')) {
    eng.setState('running');
    await eng.domOnce();
    paper = eng.paper;
  } else if (flag('--mirror')) {
    eng.mirror();
    const secs = Number(opt('--timeout', 0));
    if (secs > 0) {
      console.log(`${C.d}镜像 ${secs}s，期间请把题翻一遍${C.x}`);
      const until = Date.now() + secs * 1000;
      while (Date.now() < until) { await new Promise((s) => setTimeout(s, 500)); }
      eng.stop();
    } else {
      console.log(`${C.d}镜像挂在后台，Ctrl+C 结束并落盘${C.x}`);
      await new Promise((resolve) => {
        const bye = async () => resolve();
        process.on('SIGINT', bye);
        process.on('SIGTERM', bye);
      });
    }
    paper = eng.paper;
  } else if (flag('--flow')) {
    // 一键全流程：拉题 → 常驻读屏 → 自动解题 → 自动推送
    const secs = Number(opt('--timeout', 20));
    const g = await eng.grab({ timeoutMs: Math.max(3000, secs * 1000) });
    for (const l of g.layers || []) {
      console.log(`  ${l.ok ? C.g + '✓' : C.d + '×'}${C.x} ${l.layer.padEnd(6)} ${l.ok ? l.count + ' 题' : '未命中'} ${l.ms}ms${l.how ? ' · ' + l.how : ''}`);
    }
    if (!g.ok) console.log(`${C.y}拉题未成功，全流程仍会尝试边进边补${C.x}`);
    else console.log(`${C.g}整卷到手${C.x} ${eng.paper.size} 题 · 来源 ${g.via}`);
    eng.llmCfg = llmCfg;
    eng.autoFlow({ interval: Number(opt('--interval', 1200)), autoSolve: true, autoPush: !flag('--no-push') });
    // 守护默认开：浏览器挂了/端口断了/答题页跳走，自动恢复并补拉题
    if (!flag('--no-watchdog')) eng.startWatchdog({ intervalMs: Number(opt('--wd-interval', 15000)) });
    console.log(`${C.d}全流程运行中：翻到哪题就解哪题并推送。Ctrl+C 结束${C.x}`);
    await new Promise((resolve) => {
      const bye = () => resolve();
      process.on('SIGINT', bye);
      process.on('SIGTERM', bye);
    });
    eng.stop();
    paper = eng.paper;
  } else if (flag('--grab')) {
    // 一键拉题：接口直拉 → 页面内存 → 镜像流量 → DOM 读屏
    const secs = Number(opt('--timeout', 20));
    const r = await eng.grab({ timeoutMs: Math.max(3000, secs * 1000) });
    for (const l of r.layers || []) {
      console.log(`  ${l.ok ? C.g + '✓' : C.d + '×'}${C.x} ${l.layer.padEnd(6)} ${l.ok ? l.count + ' 题' : '未命中'} ${l.ms}ms${l.how ? ' · ' + l.how : ''}`);
    }
    if (!r.ok) { console.log(`${C.r}一键拉题失败${C.x} ${r.error || ''}`); return 2; }
    paper = eng.paper;
    console.log(`${C.g}整卷到手${C.x} ${paper.size} 题 · 来源 ${r.via}`);
  } else {
    const r = await eng.pull();
    if (!r.ok) return 2;
    paper = r.paper;
  }

  // 模型作答（--flow 已在主循环里逐题解，这里只处理 --ask 的批量模式）
  if (flag('--ask') && paper.size && !flag('--flow')) {
    if (!llmCfg.apiKey && llmCfg.authStyle !== 'none') {
      console.log(`${C.y}未配置模型 apiKey，跳过作答${C.x}（config.json 里填 llm.apiKey，或设 LLM_API_KEY）`);
    } else {
      console.log(`${C.d}模型 ${llmCfg.model}，并发 ${llmCfg.concurrency}${C.x}`);
      const res = await solveAll(llmCfg, paper.list(), {
        onLog: (l, m) => console.log(`  ${l === 'ok' ? C.g : C.y}${m}${C.x}`),
        onEach: (q, a) => {
          const t = paper.map.get(q.qid);
          if (t) { t.answer = a.keys.join(''); t.confidence = a.confidence; t.analysis = a.analysis; }
          eng.sheet[`qid:${q.qid}`] = {
            answers: a.keys.map((k) => (q.options.find((o) => o.key === k) || {}).text || k),
            confidence: a.confidence,
            stem: q.stem.slice(0, 60),
            was_no: q.no,
          };
        },
      });
      console.log(`${C.g}作答完成 ${res.size}/${paper.size}${C.x}`);
      try {
        mkdirSync(path.dirname(SHEET), { recursive: true });
        writeFileSync(SHEET, JSON.stringify(eng.sheet, null, 2), 'utf8');
        console.log(`${C.d}答题卡已写 ${SHEET}${C.x}`);
      } catch {}
    }
  }

  // 落盘
  if (paper.size) {
    const dir = OUT || stampDir('paper');
    const fmts = multi('--export').length ? multi('--export') : ['json', 'md', 'csv'];
    const done = exportAll(paper, dir, fmts);
    for (const d of done) {
      if (d.ok) console.log(`${C.g}写出${C.x} ${d.file}`);
      else console.log(`${C.r}失败${C.x} ${d.fmt}: ${d.reason}`);
    }
    const jp = path.join(dir, '题库.json');
    if (existsSync(jp) && flag('--sheet-out')) {
      // 顺手生成答题卡模板
      const tpl = {};
      for (const q of paper.list()) {
        tpl[String(q.no)] = { answers: [], confidence: '高', stem: q.stem.slice(0, 60) };
      }
      writeFileSync(path.join(dir, 'answers.template.json'), JSON.stringify(tpl, null, 2), 'utf8');
      console.log(`${C.d}答题卡模板 answers.template.json${C.x}`);
    }
  } else {
    console.log(`${C.y}题库为空${C.x}`);
  }

  // 跟随
  if (flag('--watch')) {
    eng.watch({ interval: Number(opt('--interval', 1200)), autoPush: !flag('--no-push') });
    console.log(`${C.d}跟随中，Ctrl+C 结束${C.x}`);
    await new Promise((resolve) => {
      process.on('SIGINT', () => { eng.stop(); resolve(); });
      process.on('SIGTERM', () => { eng.stop(); resolve(); });
    });
  }

  // 单题查询：--ask-one <no>
  return 0;
}

// ---------------- 自测（不需要 Chrome / 不需要会话） ----------------
function selfTest() {
  banner();
  let pass = 0, fail = 0;
  const t = (name, cond, extra = '') => {
    if (cond) { pass++; console.log(`  ${C.g}ok${C.x}   ${name}`); }
    else { fail++; console.log(`  ${C.r}FAIL${C.x} ${name} ${extra}`); }
  };

  // 1. 规范化：单选
  const q1 = normalizeQuestion({
    id: 101, question_type: 1,
    describe: '<p>以下哪个是HTTP状态码404的含义？</p>',
    answer: [{ id: 3, title: '资源不存在' }, { id: 4, title: '服务器错误' }],
  }, { qid: 101, score: 5 }, 1);
  t('规范化 qid', q1.qid === 101);
  t('规范化题型', q1.typeName === '单选题');
  t('题干去 HTML', q1.stem === '以下哪个是HTTP状态码404的含义？', JSON.stringify(q1.stem));
  t('选项字母', q1.options[0].key === 'A' && q1.options[1].key === 'B');
  t('选项保留提交值', q1.options[0].value === 3);
  t('分值来自答题卡', q1.score === 5);

  // 2. 规范化：编程题
  const q2 = normalizeQuestion({
    id: 202, question_type: 4, describe: '求和', oj_id: 7788,
    programming: { input_format: 'n', output_format: 'sum', sample_1: '1 2\n3', single_time: 1000, single_memory: 256 },
  }, { qid: 202, score: 20 }, 2);
  t('编程题 oj_id', q2.programming.oj_id === 7788);
  t('编程题样例', q2.programming.sample_1 === '1 2\n3');
  t('编程题时限', q2.programming.time_limit === 1000);

  // 3. Paper 去重合并
  const p = new Paper({ title: 'T' });
  p.setCard([{ qid: 101, score: 5 }, { qid: 202, score: 20 }]);
  p.add(q1);
  const st2 = p.add({ ...q1, stem: '<p>改过的题干</p>', stem_text: '' });
  t('同 qid 不重复入库', p.size === 1);
  t('同 qid 合并变更', st2.updated === true);
  p.add(q2);
  t('题序按答题卡', p.list().map((x) => x.qid).join(',') === '101,202', p.list().map((x) => x.qid).join(','));
  t('总分', p.totalScore() === 25, String(p.totalScore()));

  // 4. 对齐：精确 / 包含 / 重叠 / 判断题
  const opts = [{ key: 'A', text: '403 禁止访问' }, { key: 'B', text: '资源不存在' }, { key: 'C', text: '服务器内部错误' }];
  t('精确匹配', matchOptions(['资源不存在'], opts).keys.join('') === 'B');
  t('包含匹配', matchOptions(['服务器内部错误（500）'], opts).matched === true);
  t('多选匹配', matchOptions(['403 禁止访问', '服务器内部错误'], opts).keys.join('') === 'AC');
  const tfOpts = [{ key: 'A', text: '正确' }, { key: 'B', text: '错误' }];
  const a1 = advise({ 1: { answers: ['对'], confidence: '高' } }, 1, { qid: 9, options: tfOpts, stem: 'x', typeName: '判断题' });
  t('判断题 对→A', a1.hit && a1.keys[0] === 'A', JSON.stringify(a1));
  const a2 = advise({ 2: { answers: ['错'] } }, 2, { qid: 9, options: tfOpts, stem: 'x', typeName: '判断题' });
  t('判断题 错→B', a2.hit && a2.keys[0] === 'B');

  // 5. 导出三种格式
  try {
    const dir = path.join(dataDir(), 'self-test');
    const r = exportAll(p, dir, ['json', 'md', 'csv']);
    t('导出 json/md/csv', r.every((x) => x.ok), JSON.stringify(r.filter((x) => !x.ok)));
    const csv = readFileSync(path.join(dir, '题库.csv'), 'utf8');
    t('csv 带 BOM', csv.charCodeAt(0) === 0xfeff);
    t('csv 列头对齐', csv.split('\n')[0].includes('序号,题型,分值,题干,选项A'));
  } catch (e) {
    t('导出', false, e.message);
  }

  // 6. 指纹去重
  const h1 = normalizeQuestion({ id: 1, describe: 'A', answer: [] }, {}, 1).fp;
  const h2 = normalizeQuestion({ id: 1, describe: ' A ', answer: [] }, {}, 1).fp;
  t('指纹忽略空白差异', h1 === h2);

  console.log(`\n${pass} 通过 / ${fail} 失败`);
  return fail === 0 ? 0 : 1;
}

function usage() {
  banner();
  console.log(`
用法（macOS / Windows 相同）:
  node cli.mjs --launch --probe          起独立 Chrome 并挂上答题页
  node cli.mjs --flow                    一键全流程：拉题 + 自动解题 + 自动推送
  node cli.mjs --grab --export json,md,csv,docx
                                         只拉题（四层兜底）
  node cli.mjs --pull --export json,md,csv,docx
                                         只走接口直拉，一次性拉全卷并导出
  node cli.mjs --mirror --timeout 300    只收页面自己的流量（零额外请求）
  node cli.mjs --sheet sheet/answers.json --watch
                                         跟当前题，对齐答题卡并推送（不解题）
  node cli.mjs --dom                     读当前渲染题（兜底）
  node cli.mjs --ask                     整卷批量交给模型作答
  node cli.mjs --push-test               测推送通道
  node cli.mjs --self-test               离线自测，不需要 Chrome

一键全流程（--flow，点一次常驻）:
  每 1.2 秒读当前题 → 题库里找对应题 → 没答案就交给模型
  → 对齐成字母 → 推送到手机。翻回旧题不重复推。Ctrl+C 结束。

一键拉题的四个通道（依次尝试，前一层拿到就停）:
  ① 接口直拉    题量 + 2 个请求，最完整
  ② 页面内存    零请求，整卷已在框架组件状态里（Vue / React / window 全局都认）
  ③ 镜像流量    零额外请求，靠页面自己已经发出的答题请求
  ④ DOM 读屏    0 请求，只有当前一题

参数:
  --port 9222          调试端口
  --segment both       取哪一段：both（默认，两段都拉）/ auto（跟随试卷）/ objective / subjective
  --out <dir>          导出目录
  --export a,b,c       json,md,csv,docx
  --chrome-bin <path>  指定浏览器可执行文件
  --quiet              不打日志
`);
  return 0;
}

main().then((c) => process.exit(c || 0)).catch((e) => {
  console.error(`${C.r}${e.message}${C.x}`);
  if (process.env.DEBUG) console.error(e);
  process.exit(1);
});
