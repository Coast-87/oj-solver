// core/memory.mjs —— 页面内存取卷（零网络请求）
// 对照 SxzSolver 的 Capture.memoryProbeJS：考试页把整卷放在框架的组件状态里，
// 点过「开始答题」后就能直接读出来，不用再打任何接口。
//
// 与参考实现的差别：不只认 Vue + subjectList，还能走 React fiber 和 window 全局，
// 结构判定也不绑定字段名（stem/options 多套别名都试），换考试系统照样能命中。
import { CDP, listWebTargets, isWebUrl } from './cdp.mjs';

// 在页面主世界执行：遍历框架实例树，找出「像题目的数组」
const PROBE = String.raw`(() => {
  const MAX_ITEMS = 400;      // 单卷题量上限
  const MAX_STEPS = 12000;    // 遍历步数上限，防止挂死
  const out = { ok: false, why: 'no-hit', how: '', count: 0, list: null, nodes: 0 };

  const unwrap = (v) => {
    try { return v && typeof v === 'object' && v.__v_isRef ? v.value : v; } catch (e) { return v; }
  };

  const STEM_KEYS = ['subjectTitle','describe','questionTitle','stem','title','content','question','name'];
  const OPT_KEYS  = ['subjectOptionVOList','options','answer','answers','choices','optionList','optionVOList','optionListVO'];
  const TYPE_KEYS = ['subjectType','question_type','questionType','type','questionTypeId','subjectTypeId'];

  const firstStr = (o) => {
    for (const k of STEM_KEYS) {
      let v; try { v = unwrap(o[k]); } catch (e) { continue; }
      if (typeof v === 'string') {
        // 去掉 HTML 后还有足够长度才算题干（避免把短标题/标签当题）
        const plain = v.replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ').trim();
        if (plain.length >= 6) return v;
      }
    }
    return '';
  };
  const hasOptArray = (o) => {
    for (const k of OPT_KEYS) {
      let v; try { v = unwrap(o[k]); } catch (e) { continue; }
      if (Array.isArray(v) && v.length >= 2) return true;
    }
    return false;
  };
  const hasTypeKey = (o) => {
    for (const k of TYPE_KEYS) if (o[k] !== undefined && o[k] !== null) return true;
    return false;
  };
  const looksQ = (o) => {
    if (!o || typeof o !== 'object' || Array.isArray(o)) return false;
    if (!firstStr(o)) return false;
    // 有选项数组，或带题型字段 —— 两者有其一就认
    return hasOptArray(o) || hasTypeKey(o);
  };
  const scoreArr = (arr) => {
    if (!Array.isArray(arr)) return 0;
    if (arr.length < 2 || arr.length > MAX_ITEMS * 3) return 0;
    const n = Math.min(arr.length, 24);
    let hit = 0;
    for (let i = 0; i < n; i++) if (looksQ(arr[i])) hit++;
    // 三分之二以上像题目才算（避免把日志/选项列表当卷）
    return hit >= Math.max(2, Math.ceil(n * 0.6)) ? hit : 0;
  };

  // 在一层对象里找题目数组：已知键优先，然后对「所有」对象值递归。
  // 不能只按已知键递归 —— 整卷常被包在 examinfo / subjectData / paper 之类
  // 任意命名的中间层里，已知键只覆盖不到一半的框架。
  const KNOWN_LIST_KEYS = ['subjectList','questionList','questions','list','data','items','paperList','examList',
                           'examinfo','examininfo','examInfo','examData','paperInfo','subjectData','paper'];
  const scanObj = (o, depth) => {
    if (!o || typeof o !== 'object' || depth > 4) return null;

    // 整卷也可能直接就是个数组
    if (Array.isArray(o)) return scoreArr(o) ? o : null;

    // 第一轮：已知键
    for (const k of KNOWN_LIST_KEYS) {
      let v; try { v = unwrap(o[k]); } catch (e) { continue; }
      if (Array.isArray(v) && scoreArr(v)) return v;
    }
    for (const k of KNOWN_LIST_KEYS) {
      let v; try { v = unwrap(o[k]); } catch (e) { continue; }
      if (v && typeof v === 'object') {
        const inner = scanObj(v, depth + 1);
        if (inner) return inner;
      }
    }
    // 第二轮：任意键，数组优先，再看子对象
    let keys = [];
    try { keys = Object.keys(o); } catch (e) { return null; }
    for (const k of keys) {
      let v; try { v = unwrap(o[k]); } catch (e) { continue; }
      if (Array.isArray(v) && scoreArr(v)) return v;
    }
    for (const k of keys) {
      let v; try { v = unwrap(o[k]); } catch (e) { continue; }
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        const inner = scanObj(v, depth + 1);
        if (inner) return inner;
      }
    }
    return null;
  };

  // 组件实例的四个藏身处：data / setupState / ctx / proxy
  const hitInst = (inst) => {
    if (!inst) return null;
    const srcs = [];
    for (const k of ['data','setupState','ctx','proxy','memoizedProps','memoizedState']) {
      let v; try { v = inst[k]; } catch (e) { continue; }
      if (v && typeof v === 'object') srcs.push(v);
    }
    // React 的 hooks 链
    let hook = null;
    try { hook = inst.memoizedState; } catch (e) {}
    let guard = 0;
    while (hook && guard++ < 60) {
      for (const k of ['memoizedState','baseState']) {
        let v; try { v = hook[k]; } catch (e) { continue; }
        if (Array.isArray(v) && scoreArr(v)) return v;
        if (v && typeof v === 'object') { const r = scanObj(v, 0); if (r) return r; }
      }
      try { hook = hook.next; } catch (e) { break; }
    }
    for (const s of srcs) { const r = scanObj(s, 0); if (r) return r; }
    return null;
  };

  // ---- Vue 3：组件树 ----
  const walkVue = (rootInst, how) => {
    if (!rootInst) return false;
    const stack = [rootInst];
    let n = 0;
    while (stack.length && n++ < MAX_STEPS) {
      const inst = stack.pop();
      out.nodes++;
      const hit = hitInst(inst);
      if (hit) { out.ok = true; out.how = how; out.list = hit; return true; }
      const pushVn = (vn) => {
        if (!vn || typeof vn !== 'object') return;
        if (vn.component) stack.push(vn.component);
        if (vn.suspense && vn.suspense.activeBranch) pushVn(vn.suspense.activeBranch);
        if (vn.ssContent) pushVn(vn.ssContent);
        if (Array.isArray(vn.children)) for (const c of vn.children) pushVn(c);
      };
      try { pushVn(inst.subTree); } catch (e) {}
    }
    return false;
  };

  const rootEl = document.querySelector('#app') || document.querySelector('#root') || document.body;

  // Vue 3 根实例
  try {
    if (rootEl && rootEl._vnode && rootEl._vnode.component && walkVue(rootEl._vnode.component, 'vue3-vnode')) {
      return JSON.stringify(out);
    }
  } catch (e) {}
  try {
    const app = rootEl && (rootEl.__vue_app__ || rootEl.__vueApp);
    if (app && app._instance && walkVue(app._instance, 'vue3-app')) return JSON.stringify(out);
  } catch (e) {}

  // ---- Vue 2/3：元素实例链 ----
  const els = document.querySelectorAll('*');
  const lim = Math.min(els.length, 8000);
  for (let i = 0; i < lim; i++) {
    let roots = [];
    try { roots = [els[i].__vueParentComponent, els[i].__vue__]; } catch (e) { continue; }
    for (const r of roots) {
      let cur = r, d = 0;
      while (cur && d++ < 80) {
        out.nodes++;
        const hit = hitInst(cur);
        if (hit) { out.ok = true; out.how = 'vue-el'; out.list = hit; return JSON.stringify(out); }
        try { cur = cur.parent || cur.$parent || cur.return; } catch (e) { break; }
      }
    }
  }

  // ---- React：fiber 树 ----
  const walkFiber = (fiber, how) => {
    if (!fiber) return false;
    const stack = [fiber];
    let n = 0;
    while (stack.length && n++ < MAX_STEPS) {
      const f = stack.pop();
      out.nodes++;
      const hit = hitInst(f);
      if (hit) { out.ok = true; out.how = how; out.list = hit; return true; }
      try {
        if (f.child) stack.push(f.child);
        if (f.sibling) stack.push(f.sibling);
        if (f.alternate) stack.push(f.alternate);
      } catch (e) {}
    }
    return false;
  };
  try {
    const keys = Object.keys(rootEl || {});
    const fk = keys.find((k) => k.indexOf('__reactContainer$') === 0);
    const ik = keys.find((k) => k.indexOf('__reactFiber$') === 0);
    const rootFiber = (fk && rootEl[fk]) || (ik && rootEl[ik]);
    if (rootFiber && walkFiber(rootFiber, 'react-fiber')) return JSON.stringify(out);
  } catch (e) {}

  // ---- window 全局浅扫 ----
  const GLOBALS = ['__INITIAL_STATE__','__NUXT__','__NEXT_DATA__','__APP_STATE__','examData','examInfo','paper','store','__store__'];
  for (const g of GLOBALS) {
    try {
      const v = window[g];
      if (!v) continue;
      if (Array.isArray(v) && scoreArr(v)) { out.ok = true; out.how = 'global:' + g; out.list = v; return JSON.stringify(out); }
      if (typeof v === 'object') {
        const r = scanObj(v, 0);
        if (r) { out.ok = true; out.how = 'global:' + g; out.list = r; return JSON.stringify(out); }
      }
    } catch (e) {}
  }

  out.why = 'no-question-array';
  out.els = els.length;
  return JSON.stringify(out);
})()`;

// ---------- 通用题目规范化 ----------
// 兼容三类形状：
//   ① 本站 OJ：{id, question_type, describe, answer:[{id,title}]}
//   ② Sxz 类：{subjectId, subjectType, subjectTitle, subjectOptionVOList:[{optionTitle}]}
//   ③ 通用    ：{title|stem|content, options|choices}
const TYPE_CN = { 1: '单选题', 2: '多选题', 3: '判断题', 4: '编程题', 5: '填空题', 6: '单选题', 7: '多选题', 8: '图片题' };

const pick = (o, keys) => {
  for (const k of keys) {
    const v = o[k];
    if (v !== undefined && v !== null && v !== '') return v;
  }
  return undefined;
};

const firstArray = (o, keys) => {
  for (const k of keys) if (Array.isArray(o[k]) && o[k].length) return o[k];
  return [];
};

const plainText = (h) => String(h ?? '')
  .replace(/<br\s*\/?>/gi, '\n')
  .replace(/<\/(p|div|li|h[1-6])>/gi, '\n')
  .replace(/<img[^>]+src=["']([^"']+)["'][^>]*>/gi, '\n[图片] $1\n')
  .replace(/<[^>]+>/g, '')
  .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
  .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n')
  .trim();

const LETTER = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const letterOf = (i) => (i >= 0 && i < 26 ? LETTER[i] : String(i + 1));

// 题型推断：数值编码各系统不一致，先看选项内容，再看编码
function inferType(rawType, options) {
  const texts = options.map((o) => o.text.trim());
  if (texts.length === 2) {
    const set = texts.map((t) => t.replace(/[。.]$/, ''));
    const yes = ['对', '正确', '是', 'true', 'T'];
    const no = ['错', '错误', '否', 'false', 'F'];
    if (yes.includes(set[0]) && no.includes(set[1])) return 3;   // 判断题
    if (yes.includes(set[1]) && no.includes(set[0])) return 3;
  }
  const n = Number(rawType);
  if (Number.isFinite(n) && n >= 1 && n <= 8) return n;
  if (!options.length) return 5;   // 无选项 → 填空
  return 1;                        // 其余按单选
}

export function normalizeGeneric(item, no = 0) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null;

  const stemRaw = pick(item, ['describe', 'subjectTitle', 'questionTitle', 'stem', 'title', 'content', 'question', 'name']);
  if (stemRaw === undefined) return null;
  const stem = plainText(stemRaw);
  if (!stem) return null;

  const rawOpts = firstArray(item, ['answer', 'subjectOptionVOList', 'options', 'answers', 'choices', 'optionList', 'optionVOList']);
  const options = rawOpts.map((o, i) => {
    if (typeof o === 'string') return { key: letterOf(i), value: i, text: plainText(o), img: null };
    const t = pick(o || {}, ['optionTitle', 'title', 'text', 'content', 'label', 'optionContent', 'name']);
    const txt = plainText(t ?? '');
    const m = String(t ?? '').match(/!\[[^\]]*\]\(([^)]+)\)|<img[^>]+src=["']([^"']+)["']/);
    return { key: letterOf(i), value: o && o.id !== undefined ? o.id : i, text: txt, img: m ? (m[1] || m[2]) : null };
  });

  // 选项排序：Sxz 类带 optionOrder
  if (rawOpts.length && rawOpts[0] && typeof rawOpts[0] === 'object'
    && rawOpts.some((o) => o && o.optionOrder !== undefined)) {
    const head = options.slice();
    rawOpts
      .map((o, i) => ({ o, i, ord: Number(o?.optionOrder ?? 0) }))
      .sort((a, b) => a.ord - b.ord)
      .forEach((x, k) => { options[k] = head[x.i]; });
  }

  const qid = pick(item, ['id', 'qid', 'subjectId', 'questionId', 'subject_id', 'question_id']);
  const rawType = pick(item, ['question_type', 'subjectType', 'questionType', 'type', 'questionTypeId']);
  const type = inferType(rawType, options);
  const score = Number(pick(item, ['score', 'subjectScore', 'questionScore']) ?? 0) || 0;

  const q = {
    no,
    qid: qid !== undefined ? qid : `g${no}`,
    type,
    typeName: TYPE_CN[type] || `未知(${type})`,
    score,
    stemHtml: String(stemRaw),
    stem,
    options,
    blanks: [],
    programming: null,
    answer: null,
    confidence: null,
    analysis: null,
    source: 'memory',
  };
  q.fp = `${q.qid}|${stem.slice(0, 60)}|${options.map((o) => o.text).sort().join('~').slice(0, 120)}`;
  return q;
}

// 读一页的页面内存
async function probePage(target, timeout = 12000) {
  let cdp = null;
  try {
    cdp = await CDP.connect(target.webSocketDebuggerUrl, timeout);
    const raw = await cdp.eval(PROBE);
    if (!raw) return { ok: false, why: '空返回' };
    let o;
    try { o = JSON.parse(raw); } catch { return { ok: false, why: '返回不是 JSON' }; }
    if (!o.ok || !Array.isArray(o.list)) return { ok: false, why: o.why || '未命中', how: o.how, nodes: o.nodes };
    return { ok: true, how: o.how, list: o.list, nodes: o.nodes };
  } catch (e) {
    return { ok: false, why: `探测异常: ${String(e.message || e).slice(0, 80)}` };
  } finally {
    try { cdp?.close(); } catch {}
  }
}

/**
 * 从浏览器页面内存里取整卷。零网络请求。
 * 按 hostMatch 优先、其余页面依次探测，命中即返回。
 */
export async function readPaperFromMemory({ port = 9222, hostMatch = [], onLog = () => {}, maxPages = 8 } = {}) {
  let pages = [];
  try { pages = (await listWebTargets(port)).filter((t) => isWebUrl(t.url)); } catch (e) {
    onLog('warn', `内存探测：拿不到页面列表（${String(e.message).slice(0, 60)}）`);
    return null;
  }
  if (!pages.length) return null;

  const pref = hostMatch.length
    ? pages.filter((t) => hostMatch.some((h) => (t.url || '').toLowerCase().includes(String(h).toLowerCase())))
    : [];
  const rest = pages.filter((t) => !pref.includes(t));
  const order = [...pref, ...rest].slice(0, maxPages);

  for (const t of order) {
    const r = await probePage(t);
    if (r.ok) {
      const items = r.list.slice(0, 400);
      const qs = items.map((it, i) => normalizeGeneric(it, i + 1)).filter(Boolean);
      if (!qs.length) { onLog('info', `内存命中但解析不出题（${r.how}）`); continue; }
      onLog('ok', `内存命中 · ${r.how} · ${qs.length} 题 · ${(t.url || '').slice(0, 40)}`);
      return { questions: qs, how: r.how, url: t.url, nodes: r.nodes };
    }
    if (r.why && r.why !== 'no-question-array' && r.why !== 'no-hit') {
      onLog('info', `内存探测 ${(t.url || '').slice(0, 34)}：${r.why}`);
    }
  }
  return null;
}
