// core/sheet.mjs —— 答题卡读写 + 选项文本对齐
// oj 站选项顺序不乱（api 顺序 == 屏幕顺序），但仍按文本对齐：题库可能来自别处/选项被改写
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { normText } from './paper.mjs';

export const CONF = { 高: 'high', 中: 'medium', 低: 'low', high: 'high', medium: 'medium', low: 'low' };

export function loadSheet(file) {
  if (!file || !existsSync(file)) return {};
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  // 允许两种形态：{ "1": {...} } 或 [{no, answers}]
  if (Array.isArray(raw)) {
    const o = {};
    for (const it of raw) o[String(it.no ?? it.qid)] = it;
    return o;
  }
  return raw;
}

export function saveSheet(file, sheet) {
  writeFileSync(file, JSON.stringify(sheet, null, 2), 'utf8');
}

// 单条答案 → 归一化后的候选文本数组
export function answerTexts(entry) {
  if (!entry) return [];
  const a = entry.answers ?? entry.answer;
  if (a === null || a === undefined) return [];
  if (Array.isArray(a)) return a.map((x) => String(x));
  return [String(a)];
}

function tfOf(texts, options) {
  // 判断题：对/错 映射到屏幕上的「正确/错误」「对/错」「√/×」
  if (texts.length !== 1) return null;
  const t = normText(texts[0]);
  const isTrue = ['对', '正确', '是', 'true', 't', '√', 'yes', 'a'].includes(t);
  const isFalse = ['错', '错误', '否', 'false', 'f', '×', 'x', 'no', 'b'].includes(t);
  if (!isTrue && !isFalse) return null;
  for (const o of options) {
    const ot = normText(o.text);
    if (isTrue && /^(正确|对|是|true|√)$/.test(ot)) return o.key;
    if (!isTrue && /^(错误|错|否|false|×)$/.test(ot)) return o.key;
  }
  return null;
}

// 文本 → 屏幕字母。返回 { keys:[], matched:true|false, how }
export function matchOptions(texts, options) {
  if (!texts.length || !options.length) return { keys: [], matched: false, how: 'empty' };
  const want = texts.map(normText).filter(Boolean);
  const got = options.map((o) => ({ key: o.key, n: normText(o.text), raw: o.text }));

  // 1) 精确
  const exact = want.map((w) => got.find((g) => g.n === w)).filter(Boolean);
  if (exact.length === want.length) return { keys: exact.map((e) => e.key), matched: true, how: 'exact' };

  // 2) 双向包含
  const incl = want.map((w) => got.find((g) => g.n.includes(w) || (w.length > 3 && w.includes(g.n)))).filter(Boolean);
  if (incl.length === want.length) return { keys: incl.map((e) => e.key), matched: true, how: 'contains' };

  // 3) 字符重叠率 > 0.75
  const overlap = (a, b) => {
    if (!a || !b) return 0;
    const setB = new Set(b);
    let hit = 0;
    for (const ch of new Set(a)) if (setB.has(ch)) hit++;
    return hit / Math.max(new Set(a).size, 1);
  };
  const best = want.map((w) => {
    let top = null, score = 0;
    for (const g of got) {
      const s = overlap(w, g.n);
      if (s > score) { score = s; top = g; }
    }
    return score >= 0.75 ? top : null;
  }).filter(Boolean);
  if (best.length === want.length) return { keys: best.map((e) => e.key), matched: true, how: 'overlap' };

  // 4) 保底：只匹配到一部分
  const partial = [...new Set([...exact, ...incl])].map((e) => e.key);
  if (partial.length) return { keys: partial, matched: false, how: 'partial' };
  return { keys: [], matched: false, how: 'miss' };
}

// 主入口：给定题号 + 选项列表 + 答题卡 → 建议
// 答题卡键的优先级：qid 才是跨用户稳定的，题号会随试卷顺序变
//   "qid:12345"  推荐写法，绝不歧义
//   "12345"      纯 qid，兼容
//   "5"          题号，旧文件兜底
export function lookupEntry(sheet, no, q) {
  const tries = [`qid:${q.qid}`, String(q.qid), String(no)];
  for (const k of tries) if (sheet[k]) return { entry: sheet[k], via: k };
  return { entry: null, via: null };
}

export function advise(sheet, no, q) {
  const { entry, via } = lookupEntry(sheet, no, q);
  if (!entry) return { hit: false, via: null, reason: `答题卡里没有这一题（qid=${q.qid}，题号=${no}）` };

  // 题干核对：答题卡里若记了 stem，和当前题比一下。不同就说明题号对不上，但 qid 是对的
  let warn = null;
  if (entry.stem && via && !via.startsWith('qid:') && via !== String(q.qid)) {
    const a = normText(entry.stem).slice(0, 24);
    const b = normText(q.stem).slice(0, 24);
    if (a && b && a !== b) warn = '答题卡记的题干与本题不符——按题号对上的，可能顺序不同，建议改用 qid 键';
  }

  const texts = answerTexts(entry);
  if (!texts.length) return { hit: false, via, warn, reason: '答案为空' };
  const tf = tfOf(texts, q.options);
  if (tf) return { hit: true, keys: [tf], how: 'truefalse', entry, via, warn, confidence: entry.confidence || '高' };
  const m = matchOptions(texts, q.options);
  return {
    hit: m.matched,
    keys: m.keys,
    how: m.how,
    entry,
    via,
    warn,
    confidence: entry.confidence || (m.matched ? '高' : '低'),
    reason: m.matched ? null : `未能对齐（${m.how}）: ${texts.join(' | ').slice(0, 80)}`,
  };
}

// 渲染成一句话：第 17 题 → C
export function renderAdvice(no, q, adv) {
  const keyStr = adv.keys.length ? adv.keys.join('') : '-';
  const picked = adv.keys.map((k) => {
    const o = q.options.find((x) => x.key === k);
    return o ? `${k}. ${o.text.slice(0, 60)}` : k;
  });
  return {
    title: `第${no}题 → ${keyStr}`,
    lines: [
      q.typeName + (q.score ? ` · ${q.score}分` : ''),
      ...picked,
      `置信 ${adv.confidence || '-'}${adv.hit ? '' : '（未对齐，需人工核对）'}${adv.warn ? ' · ' + adv.warn : ''}`,
      q.stem.slice(0, 120).replace(/\n/g, ' '),
    ],
  };
}
