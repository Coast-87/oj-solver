#!/usr/bin/env node
// server.mjs —— 本地 HTTP 服务 + SSE 推事件，Web UI 双端共用
import http from 'node:http';
import { readFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Engine } from './core/engine.mjs';
import { API as DEFAULT_API } from './core/paper.mjs';
import { exportAll } from './core/export.mjs';
import { loadPushConfig, push } from './core/push.mjs';
import { loadLlmConfig, solveAll, listModels, testConnection, parseHeaders } from './core/llm.mjs';
import { publicProviders, AUTH_STYLES } from './core/providers.mjs';
import { listTargets, version, probeTarget, rankByUrl, isWebUrl } from './core/cdp.mjs';
import { launchChrome, findChrome, findBrowserByKind, chromeCandidates, stampDir, OS_NAME, IS_WIN, IS_MAC, openBrowser } from './core/platform.mjs';
import { renderAdvice } from './core/sheet.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const opt = (n, d = null) => { const i = argv.indexOf(n); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d; };
const PORT = Number(opt('--port', 9222));
const HTTP_PORT = Number(opt('--http-port', 7861));
const CFG = opt('--config', path.join(HERE, 'config.json'));
const SHEET = opt('--sheet', path.join(HERE, 'sheet', 'answers.json'));

const examCfg = (() => { try { return JSON.parse(readFileSync(CFG, 'utf8')).exam || {}; } catch { return {}; } })();
const HOST_MATCH = Array.isArray(examCfg.hostMatch) ? examCfg.hostMatch : [];
const EXAM_API = { ...DEFAULT_API, ...(examCfg.api || {}) };

const BROWSER_KIND = opt('--browser', examCfg.browser || 'auto');
const BROWSER_BIN = opt('--chrome-bin', null);
const resolveBrowser = () => BROWSER_BIN || findBrowserByKind(BROWSER_KIND);

const eng = new Engine({ port: PORT, sheetFile: SHEET, pushCfg: loadPushConfig(CFG), hostMatch: HOST_MATCH, api: EXAM_API, segment: opt('--segment', examCfg.segment || 'both') });
const llmCfg = loadLlmConfig(CFG);
eng.llmCfg = llmCfg;          // 全流程自动解题用；配置更新时会同步
const clients = new Set();

// 把前端传来的 llm 字段叠到当前配置上：空值不算覆盖，
// 这样「拉取模型 / 测试连接」能直接用还没保存的表单内容。
function mergeLlmOverrides(b = {}) {
  const base = loadLlmConfig(CFG);
  const o = b.llm && typeof b.llm === 'object' ? b.llm : b;
  const out = { ...base };
  for (const k of ['provider', 'baseUrl', 'path', 'model', 'authStyle', 'authHeaderName',
    'responsePath', 'temperature', 'maxTokens', 'timeoutMs', 'retries',
    'concurrency', 'rps', 'samples']) {
    if (o[k] !== undefined && o[k] !== '') out[k] = o[k];
  }
  if (o.jsonMode !== undefined) out.jsonMode = !!o.jsonMode;
  if (o.headers !== undefined) out.extraHeaders = parseHeaders(o.headers);
  if (o.apiKey) out.apiKey = o.apiKey;
  if (o.clearKey) out.apiKey = '';
  return out;
}

// 把底层报错翻译成能照着改的话
function friendlyLlmError(e) {
  const st = e && e.status;
  // Node fetch 把真实原因放在 cause 里，直接看 message 只有 "fetch failed"
  const cause = e && e.cause;
  const code = (cause && (cause.code || cause.errno)) || '';
  const detail = (cause && cause.message) || '';
  const m = String((e && e.message) || e || '');
  const full = detail ? `${m}${code ? ` (${code})` : ''}: ${detail}` : m;
  if (st === 401 || st === 403) return `${m} —— Key 无效或无权限`;
  if (st === 404) return `${m} —— 接口路径或模型名不对，检查「请求路径」和「模型」`;
  if (st === 400) return `${m} —— 参数不被接受（模型名、max_tokens 或 response_format）`;
  if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/.test(full)) return `${full} —— 域名解析失败，检查 Base URL`;
  if (/ECONNREFUSED/.test(full)) return `${full} —— 端口没人监听；本地模型先确认服务已启动`;
  if (/EHOSTUNREACH|ENETUNREACH/.test(full)) return `${full} —— 网络不可达`;
  if (/CERT|self.signed|SSL|TLS/i.test(full)) return `${full} —— HTTPS 证书问题`;
  if (/timeout|aborted|UND_ERR_HEADERS_TIMEOUT/i.test(full)) return `${full} —— 超时，可把超时调大或换更快的模型`;
  return full;
}

const readCfg = () => { try { return JSON.parse(readFileSync(CFG, 'utf8')); } catch { return {}; } };
const writeCfg = (o) => writeFileSync(CFG, JSON.stringify(o, null, 2), 'utf8');
const maskCfg = (c) => {
  const eff = loadLlmConfig(CFG);   // 合并服务商预设后的实际取值
  return {
    llm: {
      provider: eff.provider,
      baseUrl: eff.baseUrl,
      path: eff.path,
      model: eff.model,
      authStyle: eff.authStyle,
      authHeaderName: eff.authHeaderName,
      responsePath: eff.responsePath,
      temperature: eff.temperature,
      maxTokens: eff.maxTokens,
      jsonMode: eff.jsonMode,
      timeoutMs: eff.timeoutMs,
      retries: eff.retries,
      concurrency: eff.concurrency,
      rps: eff.rps,
      samples: eff.samples,
      headers: eff.extraHeaders && Object.keys(eff.extraHeaders).length
        ? Object.entries(eff.extraHeaders).map(([k, v]) => `${k}: ${v}`).join('\n') : '',
      hasKey: !!eff.apiKey,
      ready: !!eff.apiKey || eff.authStyle === 'none',
      key: c.llm?.apiKey ? '****' + String(c.llm.apiKey).slice(-4) : '',
    },
    bark: { server: c.bark?.server || 'https://api.day.app', key: c.bark?.key ? '****' + String(c.bark.key).slice(-4) : '', hasKey: !!c.bark?.key },
    wecom: c.wecom ? '已配置' : '', feishu: c.feishu ? '已配置' : '', webhook: c.webhook ? '已配置' : '',
    relay: { url: c.relay?.url || '', hasToken: !!c.relay?.token },
    group: c.group || 'OJ', sound: c.sound === undefined ? 'minuet' : c.sound,
  };
};

function sse(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}
function broadcast(event, data) {
  for (const c of clients) { try { sse(c, event, data); } catch {} }
}
eng.on('log', (r) => broadcast('log', r));
eng.on('state', (s) => broadcast('state', s));
eng.on('paper', (p) => broadcast('paper', snapshotPaper(p)));
eng.on('advice', (a) => broadcast('advice', snapshotAdvice(a)));
eng.on('solved', () => broadcast('flow', snapshotFlow(eng)));

function snapshotPaper(p) {
  return {
    meta: p.meta,
    count: p.size,
    totalScore: p.totalScore(),
    questions: p.list().map((q) => ({
      no: q.no, qid: q.qid, type: q.type, typeName: q.typeName, score: q.score,
      stem: q.stem, options: q.options, blanks: q.blanks, programming: q.programming,
      answer: q.answer, confidence: q.confidence, analysis: q.analysis,
    })),
  };
}
function snapshotAdvice(a) {
  if (!a) return null;
  const r = renderAdvice(a.q.no, a.q, a.adv);
  return { no: a.q.no, qid: a.q.qid, keys: a.adv.keys, hit: a.adv.hit, how: a.adv.how, title: r.title, lines: r.lines, stem: a.q.stem, options: a.q.options, typeName: a.q.typeName, score: a.q.score };
}
function snapshotFlow(eng) {
  const f = eng.flow || {};
  return {
    on: !!f.on,
    autoSolve: !!f.autoSolve,
    autoPush: !!f.autoPush,
    interval: f.interval || 1200,
    solved: f.solved || 0,
    pushed: f.pushed || 0,
    failed: f.failed || 0,
    solving: f.solving ? f.solving.size : 0,
    startedAt: f.startedAt || null,
    currentQid: eng.currentQid || null,
    lastAdvice: eng.lastAdvice ? snapshotAdvice(eng.lastAdvice) : null,
  };
}

const readBody = (req) => new Promise((resolve) => {
  let b = '';
  req.on('data', (c) => { b += c; if (b.length > 5e6) req.destroy(); });
  req.on('end', () => { try { resolve(b ? JSON.parse(b) : {}); } catch { resolve({}); } });
});

const json = (res, code, obj) => {
  const s = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(s) });
  res.end(s);
};

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, `http://127.0.0.1:${HTTP_PORT}`);
  const p = u.pathname;

  try {
    if (p === '/' || p === '/index.html') {
      const html = readFileSync(path.join(HERE, 'ui', 'index.html'));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(html);
    }

    if (p === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write(': connected\n\n');
      clients.add(res);
      sse(res, 'hello', { os: OS_NAME, state: eng.state, paper: snapshotPaper(eng.paper), logs: eng.logs.slice(-200), advice: snapshotAdvice(eng.lastAdvice), flow: snapshotFlow(eng) });
      const ka = setInterval(() => { try { res.write(': ka\n\n'); } catch {} }, 15000);
      req.on('close', () => { clearInterval(ka); clients.delete(res); });
      return;
    }

    if (p === '/api/state') {
      return json(res, 200, { os: OS_NAME, port: PORT, state: eng.state, paper: snapshotPaper(eng.paper), logs: eng.logs.slice(-200), advice: snapshotAdvice(eng.lastAdvice), flow: snapshotFlow(eng), llm: { model: llmCfg.model, ready: !!(llmCfg.apiKey || llmCfg.authStyle === 'none') }, push: { bark: !!eng.pushCfg?.bark?.key, wecom: !!eng.pushCfg?.wecom, feishu: !!eng.pushCfg?.feishu, webhook: !!eng.pushCfg?.webhook, relay: !!eng.pushCfg?.relay?.url } });
    }

    if (p === '/api/targets') {
      try {
        const t = await listTargets(PORT);
        // 只要网站页面：扩展的 background_page / service_worker / iframe、
        // chrome-extension:// 页、about:blank、edge:// 全部不进列表
        const pages = rankByUrl(t.filter((x) => x.type === 'page' && isWebUrl(x.url)));
        const out = [];
        for (const x of pages) {
          const r = await probeTarget(x);
          out.push({ title: x.title, url: x.url, hit: r.score >= 4, score: r.score, title2: r.info?.title });
          try { r.cdp?.close(); } catch {}
        }
        return json(res, 200, { ok: true, targets: out });
      } catch {
        return json(res, 200, { ok: false, error: `调试端口 ${PORT} 未就绪，先点「起 Chrome」`, targets: [] });
      }
    }

    if (p === '/api/launch' && req.method === 'POST') {
      const exe = resolveBrowser();
      if (!exe) {
        const have = chromeCandidates().filter((x) => existsSync(x));
        return json(res, 200, { ok: false, error: `未找到 ${BROWSER_KIND === 'auto' ? 'Chrome / Edge' : BROWSER_KIND}。已装的: ${have.join(' | ') || '无'}` });
      }
      const brand = /edge/i.test(exe) ? 'Edge' : /chromium/i.test(exe) ? 'Chromium' : 'Chrome';
      launchChrome({ port: PORT, url: examCfg.launchUrl || process.env.EXAM_LAUNCH_URL || 'about:blank', bin: exe });
      eng.log('info', `已启动 ${brand}：${exe}`);
      return json(res, 200, { ok: true, exe, brand });
    }

    // 一键拉题：接口直拉 → 页面内存 → 镜像流量 → DOM 读屏
    if (p === '/api/grab' && req.method === 'POST') {
      const b = await readBody(req);
      const timeoutMs = Math.max(3000, Math.min(180000, Number(b.timeoutMs || 20000)));
      const r = await eng.grab({ timeoutMs });
      if (r.ok && eng.paper.size) {
        const p2 = eng.paper;
        const has = eng.pushCfg && (eng.pushCfg.bark || eng.pushCfg.wecom || eng.pushCfg.feishu || eng.pushCfg.webhook);
        if (has) {
          const res2 = await push(eng.pushCfg, {
            title: `整卷到手 · ${p2.size} 题`,
            body: `${p2.meta.title || ''}\n题量 ${p2.size} ｜ 合计 ${p2.totalScore()} 分\n来源 ${r.via || ''}\n${new Date().toLocaleTimeString()}`,
          });
          for (const x of res2) eng.log(x.ok ? 'ok' : 'warn', `推送整卷摘要 → ${x.ch}: ${x.ok ? '成功' : (x.reason || x.status)}`);
        }
      }
      return json(res, 200, { ok: r.ok, via: r.via || null, count: r.count || 0, partial: !!r.partial, layers: r.layers || [], error: r.error || null, paper: snapshotPaper(eng.paper) });
    }

    if (p === '/api/pull' && req.method === 'POST') {
      const r = await eng.pull();
      if (r.ok && eng.paper.size) {
        const p2 = eng.paper;
        const has = eng.pushCfg && (eng.pushCfg.bark || eng.pushCfg.wecom || eng.pushCfg.feishu || eng.pushCfg.webhook);
        if (has) {
          const res2 = await push(eng.pushCfg, {
            title: `整卷到手 · ${p2.size} 题`,
            body: `${p2.meta.title || ''}\n题量 ${p2.size} ｜ 合计 ${p2.totalScore()} 分\n${new Date().toLocaleTimeString()}`,
          });
          for (const x of res2) eng.log(x.ok ? 'ok' : 'warn', `推送整卷摘要 → ${x.ch}: ${x.ok ? '成功' : (x.reason || x.status)}`);
        }
      }
      return json(res, 200, { ok: r.ok, error: r.error || null, paper: snapshotPaper(eng.paper) });
    }

    if (p === '/api/mirror' && req.method === 'POST') {
      eng.mirror();
      return json(res, 200, { ok: true });
    }

    if (p === '/api/providers') {
      return json(res, 200, { ok: true, providers: publicProviders(), authStyles: AUTH_STYLES });
    }

    // 拉模型列表：用前端传来的（可能未保存的）参数，避免必须先从 UI 存一遍
    if (p === '/api/models' && req.method === 'POST') {
      const b = await readBody(req);
      const cfg = mergeLlmOverrides(b);
      try {
        const models = await listModels(cfg);
        return json(res, 200, { ok: true, models, count: models.length });
      } catch (e) {
        return json(res, 200, { ok: false, error: friendlyLlmError(e) });
      }
    }

    if (p === '/api/llm/test' && req.method === 'POST') {
      const b = await readBody(req);
      const cfg = mergeLlmOverrides(b);
      try {
        const r = await testConnection(cfg);
        return json(res, 200, { ok: true, ...r });
      } catch (e) {
        return json(res, 200, { ok: false, error: friendlyLlmError(e) });
      }
    }

    if (p === '/api/stop' && req.method === 'POST') {
      eng.stop();
      return json(res, 200, { ok: true });
    }

    // 一键全流程：常驻读屏 → 自动解题 → 自动推送
    if (p === '/api/flow' && req.method === 'POST') {
      const b = await readBody(req);
      if (b.on === false) {
        eng.stopFlow();
        return json(res, 200, { ok: true, on: false, flow: snapshotFlow(eng) });
      }
      eng.loadSheetFile();
      eng.llmCfg = llmCfg;
      eng.autoFlow({
        interval: Number(b.interval || 1200),
        autoSolve: b.solve !== false,
        autoPush: b.push !== false,
      });
      eng.startWatchdog({ intervalMs: Number(b.wdInterval || 15000) });
      return json(res, 200, { ok: true, on: true, flow: snapshotFlow(eng) });
    }

    if (p === '/api/watch' && req.method === 'POST') {
      const b = await readBody(req);
      if (b.on === false) { eng.stopFlow(); return json(res, 200, { ok: true }); }
      eng.loadSheetFile();
      eng.watch({ interval: Number(b.interval || 1200), autoPush: b.push !== false });
      return json(res, 200, { ok: true });
    }

    if (p === '/api/ask' && req.method === 'POST') {
      if (!llmCfg.apiKey) return json(res, 200, { ok: false, error: '未配置 llm.apiKey（config.json 或 LLM_API_KEY）' });
      const list = eng.paper.list();
      if (!list.length) return json(res, 200, { ok: false, error: '题库为空，先拉取' });
      let n = 0;
      const r = await solveAll(llmCfg, list, {
        onLog: (l, m) => eng.log(l, m),
        onEach: (q, a) => {
          const t = eng.paper.map.get(q.qid);
          if (t) { t.answer = a.keys.join(''); t.confidence = a.confidence; t.analysis = a.analysis; }
          eng.sheet[`qid:${q.qid}`] = {
            answers: a.keys.map((k) => (q.options.find((o) => o.key === k) || {}).text || k),
            confidence: a.confidence,
            stem: q.stem.slice(0, 60),
            was_no: q.no,
          };
          n++;
        },
      });
      try { mkdirSync(path.dirname(SHEET), { recursive: true }); writeFileSync(SHEET, JSON.stringify(eng.sheet, null, 2), 'utf8'); } catch {}
      broadcast('paper', snapshotPaper(eng.paper));
      return json(res, 200, { ok: true, done: r.size, total: list.length });
    }

    if (p === '/api/export' && req.method === 'POST') {
      const b = await readBody(req);
      const fmts = Array.isArray(b.formats) && b.formats.length ? b.formats : ['json', 'md', 'csv'];
      const dir = b.dir || stampDir('paper');
      const done = exportAll(eng.paper, dir, fmts);
      return json(res, 200, { ok: done.every((d) => d.ok), dir, done });
    }

    if (p === '/api/push' && req.method === 'POST') {
      const b = await readBody(req);
      const r = await push(eng.pushCfg, { title: b.title || 'oj-solver', body: b.body || '' });
      return json(res, 200, { ok: r.some((x) => x.ok), results: r });
    }

    if (p === '/api/config' && req.method === 'GET') {
      return json(res, 200, { ok: true, config: maskCfg(readCfg()), file: CFG });
    }

    if (p === '/api/config' && req.method === 'POST') {
      const b = await readBody(req);
      const cur = readCfg();
      const next = { ...cur };
      if (b.bark && typeof b.bark === 'object') {
        const key = b.bark.key === undefined || b.bark.key === null || b.bark.key === '' ? cur.bark?.key || '' : b.bark.key;
        next.bark = { server: b.bark.server || cur.bark?.server || 'https://api.day.app', key };
      }
      for (const k of ['wecom', 'feishu', 'webhook', 'group']) {
        if (b[k] !== undefined) next[k] = b[k];
      }
      if (b.relay && typeof b.relay === 'object') {
        const url = b.relay.url !== undefined ? b.relay.url : (cur.relay?.url || '');
        const token = b.relay.token ? b.relay.token : (cur.relay?.token || '');
        next.relay = { url, token };
      }
      if (b.llm && typeof b.llm === 'object') {
        next.llm = { ...(cur.llm || {}) };
        // 字符串/数字字段：非空才覆盖，留空表示保留原值
        for (const k of ['provider', 'baseUrl', 'path', 'model', 'authStyle', 'authHeaderName',
          'responsePath', 'temperature', 'maxTokens', 'timeoutMs', 'retries',
          'concurrency', 'rps', 'samples']) {
          if (b.llm[k] !== undefined && b.llm[k] !== '') next.llm[k] = b.llm[k];
        }
        if (b.llm.jsonMode !== undefined) next.llm.jsonMode = !!b.llm.jsonMode;
        if (b.llm.headers !== undefined) next.llm.headers = String(b.llm.headers || '');
        if (b.llm.apiKey) next.llm.apiKey = b.llm.apiKey;
        // 「不鉴权也能用」的服务商，允许显式清空 key
        if (b.llm.clearKey) { delete next.llm.apiKey; }
      }
      writeCfg(next);
      eng.pushCfg = loadPushConfig(CFG);
      Object.assign(llmCfg, loadLlmConfig(CFG));
      eng.llmCfg = llmCfg;      // 全流程立即用上新配置
      eng.log('ok', `配置已保存 → ${CFG}`);
      return json(res, 200, { ok: true, config: maskCfg(next) });
    }

    if (p === '/api/sheet' && req.method === 'GET') {
      return json(res, 200, { ok: true, sheet: eng.sheet });
    }

    if (p === '/api/sheet' && req.method === 'POST') {
      const b = await readBody(req);
      if (b.sheet && typeof b.sheet === 'object') {
        eng.sheet = { ...eng.sheet, ...b.sheet };
        mkdirSync(path.dirname(SHEET), { recursive: true });
        writeFileSync(SHEET, JSON.stringify(eng.sheet, null, 2), 'utf8');
        return json(res, 200, { ok: true, file: SHEET });
      }
      return json(res, 400, { ok: false, error: 'body 需要 {sheet:{}}' });
    }

    json(res, 404, { ok: false, error: 'not found' });
  } catch (e) {
    json(res, 500, { ok: false, error: e.message });
  }
});

server.listen(HTTP_PORT, '127.0.0.1', () => {
  const url = `http://127.0.0.1:${HTTP_PORT}/`;
  console.log(`oj-solver UI · ${OS_NAME} · ${url}`);
  console.log(`调试端口 ${PORT}｜答题卡 ${SHEET}`);
  if (argv.includes('--open')) openBrowser(url);
});

process.on('SIGINT', () => { eng.stop(); process.exit(0); });
