// core/llm.mjs —— 模型作答（OpenAI 兼容接口）+ 并发调度 + 重试 + 熔断
import { loadPushConfig } from './push.mjs';
import { readFileSync, existsSync } from 'node:fs';

export function loadLlmConfig(file) {
  let cfg = {};
  if (file && existsSync(file)) {
    try { cfg = JSON.parse(readFileSync(file, 'utf8')).llm || {}; } catch {}
  }
  return {
    baseUrl: cfg.baseUrl || process.env.LLM_BASE_URL || 'https://api.openai.com/v1',
    apiKey: cfg.apiKey || process.env.LLM_API_KEY || '',
    model: cfg.model || process.env.LLM_MODEL || 'gpt-4o-mini',
    temperature: cfg.temperature ?? 0.1,
    concurrency: cfg.concurrency ?? 3,
  };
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

function parseJsonLoose(t) {
  if (!t) return null;
  let s = String(t).trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  const i = s.indexOf('{'), j = s.lastIndexOf('}');
  if (i >= 0 && j > i) s = s.slice(i, j + 1);
  try { return JSON.parse(s); } catch { return null; }
}

export async function askOne(cfg, q, { timeout = 60000, retries = 2 } = {}) {
  if (!cfg.apiKey) throw new Error('缺少 LLM apiKey（配置文件或 LLM_API_KEY）');
  const url = cfg.baseUrl.replace(/\/$/, '') + '/chat/completions';
  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const r = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}` },
        body: JSON.stringify({
          model: cfg.model,
          temperature: cfg.temperature,
          messages: [{ role: 'system', content: SYS }, { role: 'user', content: buildUser(q) }],
        }),
        signal: AbortSignal.timeout(timeout),
      });
      if (!r.ok) {
        const t = await r.text();
        if (r.status === 429 || r.status >= 500) { lastErr = new Error(`HTTP ${r.status}`); await new Promise((s) => setTimeout(s, 800 * (attempt + 1))); continue; }
        throw new Error(`HTTP ${r.status}: ${t.slice(0, 160)}`);
      }
      const j = await r.json();
      const text = j?.choices?.[0]?.message?.content || '';
      const o = parseJsonLoose(text);
      if (!o || !o.answer) { lastErr = new Error('返回无法解析: ' + text.slice(0, 120)); continue; }
      const keys = (Array.isArray(o.answer) ? o.answer : [o.answer]).map((x) => String(x).trim().toUpperCase());
      return {
        keys,
        confidence: o.confidence || 'medium',
        analysis: o.analysis || '',
        raw: text.slice(0, 400),
      };
    } catch (e) {
      lastErr = e;
      await new Promise((s) => setTimeout(s, 600 * (attempt + 1)));
    }
  }
  throw lastErr || new Error('未知错误');
}

// 批量：并发 + 单题失败不拖垮整批
export async function solveAll(cfg, questions, { onEach = () => {}, onLog = () => {} } = {}) {
  const queue = [...questions];
  const results = new Map();
  let dead = 0;
  const worker = async () => {
    while (queue.length) {
      const q = queue.shift();
      if (dead >= 3) { onLog('warn', '连续失败 3 次，熔断：后续题不再请求模型'); return; }
      try {
        const a = await askOne(cfg, q);
        results.set(q.qid, a);
        dead = 0;
        onEach(q, a);
        onLog('ok', `模型作答 #${q.no} → ${a.keys.join('')} (${a.confidence})`);
      } catch (e) {
        dead++;
        onLog('error', `#${q.no} 失败: ${e.message.slice(0, 120)}`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, cfg.concurrency) }, worker));
  return results;
}

export { loadPushConfig };
