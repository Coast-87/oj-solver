// core/llm.mjs —— 模型作答（OpenAI 兼容接口）+ 并发调度 + 重试 + 熔断
// 配置项对照 SxzSolver 的 LLMConfig：服务商预设、鉴权方式、请求/响应路径、温度、
// 并发、速率、重复采样。全部可选，缺省走 DeepSeek。
import { readFileSync, existsSync } from 'node:fs';
import { findProvider, guessProvider, DEFAULT_PROVIDER_ID } from './providers.mjs';

const DEFAULT_RESPONSE_PATH = 'choices[0].message.content';

export function loadLlmConfig(file) {
  let cfg = {};
  if (file && existsSync(file)) {
    try { cfg = JSON.parse(readFileSync(file, 'utf8')).llm || {}; } catch {}
  }

  const baseUrl = cfg.baseUrl || process.env.LLM_BASE_URL || '';
  // 服务商：显式配置优先，否则按 baseUrl 反推，再否则默认
  const provider = (cfg.provider && findProvider(cfg.provider))
    || guessProvider(baseUrl)
    || findProvider(DEFAULT_PROVIDER_ID);
  const preset = provider || {};

  return {
    provider: preset.id || 'custom',
    baseUrl: baseUrl || preset.baseUrl || 'https://api.deepseek.com/v1',
    path: cfg.path || process.env.LLM_PATH || preset.path || '/chat/completions',
    apiKey: cfg.apiKey || process.env.LLM_API_KEY || '',
    authStyle: cfg.authStyle || process.env.LLM_AUTH_STYLE || preset.authStyle || 'bearer',
    authHeaderName: cfg.authHeaderName || process.env.LLM_AUTH_HEADER || 'x-api-key',
    extraHeaders: parseHeaders(cfg.headers),
    model: cfg.model || process.env.LLM_MODEL || (preset.models && preset.models[0]) || 'deepseek-v4-flash',
    temperature: cfg.temperature ?? 0.1,
    maxTokens: cfg.maxTokens ?? 2048,
    jsonMode: cfg.jsonMode !== false,
    responsePath: cfg.responsePath || DEFAULT_RESPONSE_PATH,
    timeoutMs: cfg.timeoutMs ?? 60000,
    retries: cfg.retries ?? 2,
    concurrency: cfg.concurrency ?? 3,
    rps: cfg.rps ?? 3,
    samples: cfg.samples ?? 1,
  };
}

// "X-Trace-Id: sxz" 每行一条 → 对象
export function parseHeaders(v) {
  if (!v) return {};
  if (typeof v === 'object') return { ...v };
  const out = {};
  for (const line of String(v).split('\n')) {
    const i = line.indexOf(':');
    if (i <= 0) continue;
    const k = line.slice(0, i).trim();
    const val = line.slice(i + 1).trim();
    if (k) out[k] = val;
  }
  return out;
}

function joinUrl(base, p) {
  const b = String(base || '').replace(/\/+$/, '');
  const q = String(p || '/chat/completions');
  return b + (q.startsWith('/') ? q : '/' + q);
}

const SYS = `你是考试作答助手。给你一道中文试题和选项，直接给出正确答案。
只输出一行 JSON，不要 markdown 代码块，不要解释：
{"answer":["A"],"confidence":"high","analysis":"不超过60字的依据"}
规则：
- 单选/判断题 answer 只有一个字母
- 多选题 answer 给全部正确字母，如 ["A","C"]
- 填空题 answer 给每个空的内容，按顺序
- 无法确定时 confidence 填 low，仍必须给出最可能的答案`;

function buildUser(q) {
  const L = [`题型：${q.typeName}`, `题干：\n${q.stem}`];
  if (q.options.length) L.push('选项：\n' + q.options.map((o) => `${o.key}. ${o.text}`).join('\n'));
  if (q.blanks.length) L.push(`空位数：${q.blanks.length}`);
  if (q.programming) {
    const p = q.programming;
    L.push(`这是编程题，oj_id=${p.oj_id}，时限 ${p.time_limit}，内存 ${p.memory_limit}`);
    if (p.input_format) L.push(`输入格式：${p.input_format}`);
    if (p.output_format) L.push(`输出格式：${p.output_format}`);
    L.push('只需给出解题思路（answer 填算法要点，不要写完整代码）');
  }
  return L.join('\n\n');
}

export function parseJsonLoose(t) {
  if (!t) return null;
  let s = String(t).trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  const i = s.indexOf('{'), j = s.lastIndexOf('}');
  if (i >= 0 && j > i) s = s.slice(i, j + 1);
  try { return JSON.parse(s); } catch { return null; }
}

// 支持 "choices[0].message.content" / "data.result.text" / "choices.0.message.content"
export function extractPath(obj, pathStr) {
  if (!obj || !pathStr) return null;
  let cur = obj;
  for (const rawPart of String(pathStr).split('.')) {
    let part = rawPart;
    const indices = [];
    let lb = part.indexOf('[');
    while (lb >= 0) {
      const rb = part.indexOf(']', lb);
      if (rb < 0) break;
      const n = Number(part.slice(lb + 1, rb));
      if (Number.isInteger(n)) indices.push(n);
      part = part.slice(0, lb) + part.slice(rb + 1);
      lb = part.indexOf('[');
    }
    if (part) {
      if (/^\d+$/.test(part)) {
        if (!Array.isArray(cur)) return null;
        cur = cur[Number(part)];
      } else {
        if (!cur || typeof cur !== 'object') return null;
        cur = cur[part];
      }
      if (cur === undefined) return null;
    }
    for (const i of indices) {
      if (!Array.isArray(cur)) return null;
      cur = cur[i];
      if (cur === undefined) return null;
    }
  }
  if (typeof cur === 'string') return cur;
  return cur == null ? null : String(cur);
}

// 按鉴权方式把 key 放进去
export function applyAuth(headers, url, cfg) {
  const key = cfg.apiKey || '';
  let outUrl = url;
  const h = { ...(cfg.extraHeaders || {}), ...headers };
  switch (cfg.authStyle) {
    case 'bearer':
      if (key) h.Authorization = `Bearer ${key}`;
      break;
    case 'header':
      if (key) h[cfg.authHeaderName || 'x-api-key'] = key;
      break;
    case 'query':
      if (key) outUrl += (outUrl.includes('?') ? '&' : '?') + 'key=' + encodeURIComponent(key);
      break;
    case 'none':
    default:
      break;
  }
  return { url: outUrl, headers: h };
}

// GET {base}/models —— 拉模型列表，失败不致命
export async function listModels(cfg, { timeout = 15000 } = {}) {
  const base = String(cfg.baseUrl || '').replace(/\/+$/, '');
  if (!base) throw new Error('未填 Base URL');
  const { url, headers } = applyAuth({}, base + '/models', cfg);
  const r = await fetch(url, { headers, signal: AbortSignal.timeout(timeout) });
  const text = await r.text();
  if (!r.ok) throw new Error(`HTTP ${r.status}: ${text.slice(0, 160)}`);
  let j;
  try { j = JSON.parse(text); } catch { throw new Error('返回不是 JSON: ' + text.slice(0, 120)); }
  const arr = Array.isArray(j?.data) ? j.data : Array.isArray(j?.models) ? j.models : null;
  if (!arr) throw new Error('返回里没有 data 数组');
  return arr.map((x) => (typeof x === 'string' ? x : x?.id || x?.name)).filter(Boolean).sort();
}

// 单次请求：返回模型原始文本
export async function complete(cfg, system, user, { timeout } = {}) {
  const url = joinUrl(cfg.baseUrl, cfg.path || '/chat/completions');
  const { url: finalUrl, headers } = applyAuth({ 'Content-Type': 'application/json' }, url, cfg);

  const body = {
    model: cfg.model,
    temperature: cfg.temperature,
    max_tokens: cfg.maxTokens,
    stream: false,
    messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
  };
  if (cfg.jsonMode) body.response_format = { type: 'json_object' };

  const r = await fetch(finalUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeout ?? cfg.timeoutMs ?? 60000),
  });
  const text = await r.text();
  if (!r.ok) {
    const err = new Error(`HTTP ${r.status}: ${text.slice(0, 180)}`);
    err.status = r.status;
    err.body = text;
    throw err;
  }
  let j;
  try { j = JSON.parse(text); } catch { return text; }
  const picked = extractPath(j, cfg.responsePath || DEFAULT_RESPONSE_PATH);
  return picked != null ? String(picked) : text;
}

export async function askOne(cfg, q, { timeout = cfg.timeoutMs || 60000 } = {}) {
  if (!cfg.apiKey && cfg.authStyle !== 'none') throw new Error('缺少 LLM apiKey（配置文件或 LLM_API_KEY）');
  const retries = cfg.retries ?? 2;
  let lastErr = null;

  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const text = await complete(cfg, SYS, buildUser(q), { timeout });
      const o = parseJsonLoose(text);
      if (!o || !o.answer) { lastErr = new Error('返回无法解析: ' + String(text).slice(0, 120)); continue; }
      const keys = (Array.isArray(o.answer) ? o.answer : [o.answer]).map((x) => String(x).trim().toUpperCase());
      return {
        keys,
        confidence: o.confidence || 'medium',
        analysis: o.analysis || '',
        raw: String(text).slice(0, 400),
      };
    } catch (e) {
      lastErr = e;
      const st = e.status;
      // 鉴权/参数错误重试没用
      if (st === 401 || st === 403 || st === 400 || st === 404) break;
      await new Promise((s) => setTimeout(s, (st === 429 || st >= 500 ? 800 : 600) * (attempt + 1)));
    }
  }
  throw lastErr || new Error('未知错误');
}

// 测试连接：发一道最小题，走完整解析
export async function testConnection(cfg) {
  const url = joinUrl(cfg.baseUrl, cfg.path || '/chat/completions');
  const { url: finalUrl, headers } = applyAuth({ 'Content-Type': 'application/json' }, url, cfg);
  const body = {
    model: cfg.model,
    temperature: 0,
    max_tokens: 64,
    stream: false,
    messages: [
      { role: 'system', content: '只输出 JSON：{"answer":["A"],"confidence":"high","analysis":"ok"}' },
      { role: 'user', content: '测试：1+1 等于几？选项 A.2 B.3。这是单选题。' },
    ],
  };
  if (cfg.jsonMode) body.response_format = { type: 'json_object' };
  const started = Date.now();
  const r = await fetch(finalUrl, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(30000) });
  const text = await r.text();
  const ms = Date.now() - started;
  if (!r.ok) {
    const err = new Error(`HTTP ${r.status}: ${text.slice(0, 200)}`);
    err.status = r.status;
    err.body = text;
    throw err;
  }
  let picked = text;
  try { const j = JSON.parse(text); picked = extractPath(j, cfg.responsePath || DEFAULT_RESPONSE_PATH) ?? text; } catch {}
  const o = parseJsonLoose(picked);
  return {
    ok: true,
    latencyMs: ms,
    model: cfg.model,
    endpoint: finalUrl,
    reply: String(picked).slice(0, 200),
    parsed: !!o && !!o.answer,
  };
}

// 批量：并发 + 速率 + 单题失败不拖垮整批
export async function solveAll(cfg, questions, { onEach = () => {}, onLog = () => {} } = {}) {
  const queue = [...questions];
  const results = new Map();
  let dead = 0;
  let lastAt = 0;
  const minGap = cfg.rps > 0 ? 1000 / cfg.rps : 0;

  const worker = async () => {
    while (queue.length) {
      const q = queue.shift();
      if (dead >= 3) { onLog('warn', '连续失败 3 次，熔断：后续题不再请求模型'); return; }
      if (minGap) {
        const wait = lastAt + minGap - Date.now();
        if (wait > 0) await new Promise((s) => setTimeout(s, wait));
        lastAt = Date.now();
      }
      try {
        const a = await askOne(cfg, q);
        results.set(q.qid, a);
        dead = 0;
        onEach(q, a);
        onLog('ok', `模型作答 #${q.no} → ${a.keys.join('')} (${a.confidence})`);
      } catch (e) {
        dead++;
        onLog('error', `#${q.no} 失败: ${String(e.message).slice(0, 120)}`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, cfg.concurrency) }, worker));
  return results;
}
