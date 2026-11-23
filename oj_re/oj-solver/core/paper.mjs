// core/paper.mjs —— 三层取数 + 规范化 + 指纹去重
// L1 mirror : CDP 网络镜像，只收页面自己的答题流量，零额外请求
// L2 pull   : 在页面上下文里 fetch 接口（天然带 Cookie/同源/UA），逐个 qid 拉
// L3 dom    : 读当前渲染题，兜底
import { CDP, listTargets, pickTarget } from './cdp.mjs';
import { sleep } from './platform.mjs';

export const BASE = 'https://oj.52jingsai.com';
export const TYPE_NAME = { 1: '单选题', 2: '多选题', 3: '判断题', 4: '编程题', 5: '填空题', 6: '单选题', 7: '多选题', 8: '图片题' };
const LETTER = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
export const letter = (i) => (i >= 0 && i < 26 ? LETTER[i] : String(i + 1));

// ---------- 文本工具 ----------
export function htmlToText(h) {
  if (h === null || h === undefined) return '';
  let s = String(h);
  s = s.replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|li|h[1-6])>/gi, '\n');
  s = s.replace(/!\[[^\]]*\]\(([^)]+)\)/g, '\n[图片] $1\n');
  s = s.replace(/<img[^>]+src=["']([^"']+)["'][^>]*>/gi, '\n[图片] $1\n');
  s = s.replace(/<[^>]+>/g, '');
  s = s.replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
       .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
  return s.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

export const normText = (t) => String(t || '')
  .replace(/[\s\u3000，。、；：？！“”‘’（）()【】\[\]<>《》·—\-_,;:?!"'`~]/g, '')
  .toLowerCase();

export function hashStr(s) {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

// ---------- 规范化：questionInfo 的 res.data → 统一题库结构 ----------
export function normalizeQuestion(data, cardItem = {}, no = 0) {
  if (!data || typeof data !== 'object') return null;
  const qid = data.id ?? cardItem.qid;
  const type = Number(data.question_type ?? cardItem.question_type ?? 0) || 0;
  const rawOpts = Array.isArray(data.answer) ? data.answer : Array.isArray(data.options) ? data.options : [];
  const options = rawOpts.map((o, i) => ({
    key: letter(i),
    value: o && o.id !== undefined ? o.id : i,
    text: htmlToText((o && (o.title ?? o.text ?? o.content)) ?? ''),
    img: (() => {
      const t = String((o && (o.title ?? o.text)) || '');
      const m = t.match(/!\[[^\]]*\]\(([^)]+)\)/);
      return m ? m[1] : null;
    })(),
  }));
  const prog = data.programming && typeof data.programming === 'object' ? {
    oj_id: data.oj_id ?? null,
    input_format: htmlToText(data.programming.input_format),
    output_format: htmlToText(data.programming.output_format),
    sample_1: htmlToText(data.programming.sample_1),
    sample_2: htmlToText(data.programming.sample_2),
    prompt: htmlToText(data.programming.prompt),
    time_limit: data.programming.single_time ?? null,
    memory_limit: data.programming.single_memory ?? null,
  } : null;

  const q = {
    no,
    qid,
    type,
    typeName: TYPE_NAME[type] || `未知(${type})`,
    score: Number(cardItem.score ?? data.score ?? 0) || 0,
    stemHtml: String(data.describe ?? data.title ?? ''),
    stem: htmlToText(data.describe ?? data.title ?? ''),
    options,
    blanks: Array.isArray(data.blanks) ? data.blanks.map((b) => htmlToText(b?.title ?? b)) : [],
    programming: prog,
    answer: null,      // 考生端不下发答案，留位给答题卡/模型
    confidence: null,
    analysis: null,
    source: 'api',
  };
  q.fp = hashStr(`${q.qid}|${normText(q.stem)}|${options.map((o) => normText(o.text)).sort().join('~')}`);
  return q;
}

// ---------- 会话内题库（去重合并） ----------
export class Paper {
  constructor(meta = {}) {
    this.meta = { title: '', paperId: null, uid: null, source: 'unknown', exportedAt: null, ...meta };
    this.map = new Map(); // qid → question
    this.order = [];      // qid 顺序（按 cardPaper）
    this.card = [];       // 原始答题卡
  }

  get size() { return this.map.size; }

  setCard(cardData) {
    if (!Array.isArray(cardData)) return;
    this.card = cardData;
    this.order = cardData.map((c) => c.qid);
    // 把分值/题型回填到已有题目
    for (const c of cardData) {
      const q = this.map.get(c.qid);
      if (q) {
        if (!q.score && c.score) q.score = Number(c.score) || 0;
        if (!q.type && c.question_type) {
          q.type = Number(c.question_type);
          q.typeName = TYPE_NAME[q.type] || q.typeName;
        }
        if (c.status !== undefined) q.status = c.status;
        if (c.anwer) q.mine = c.anwer;
      }
    }
  }

  add(q) {
    if (!q || q.qid === undefined || q.qid === null) return { added: false };
    const old = this.map.get(q.qid);
    if (!old) {
      this.map.set(q.qid, q);
      if (!this.order.includes(q.qid)) this.order.push(q.qid);
      return { added: true, updated: false };
    }
    // 同 qid：字段级合并，新值非空就覆盖
    let changed = false;
    for (const k of Object.keys(q)) {
      const nv = q[k];
      const empty = nv === null || nv === undefined || nv === '' || (Array.isArray(nv) && !nv.length);
      if (!empty && JSON.stringify(old[k]) !== JSON.stringify(nv)) { old[k] = nv; changed = true; }
    }
    return { added: false, updated: changed };
  }

  list() {
    const idx = new Map(this.order.map((qid, i) => [qid, i]));
    const arr = [...this.map.values()];
    arr.sort((a, b) => {
      const ia = idx.has(a.qid) ? idx.get(a.qid) : 1e6 + a.no;
      const ib = idx.has(b.qid) ? idx.get(b.qid) : 1e6 + b.no;
      return ia - ib;
    });
    return arr.map((q, i) => ({ ...q, no: i + 1 }));
  }

  totalScore() {
    return this.list().reduce((s, q) => s + (q.score || 0), 0);
  }

  typed() {
    const g = {};
    for (const q of this.list()) (g[q.typeName] ||= []).push(q);
    return g;
  }

  toJSON() {
    return {
      meta: { ...this.meta, count: this.size, totalScore: this.totalScore(), exportedAt: this.meta.exportedAt || new Date().toISOString() },
      questions: this.list(),
    };
  }
}

// ---------- L2：在页面上下文里打接口 ----------
async function pageFetch(cdp, path, body, { json = false } = {}) {
  const expr = `(async () => {
    try {
      const r = await fetch(${JSON.stringify(path)}, {
        method: 'POST',
        headers: ${json ? `{'Content-Type':'application/json;charset=utf-8','X-Requested-With':'XMLHttpRequest'}` : `{'Content-Type':'application/x-www-form-urlencoded; charset=UTF-8','X-Requested-With':'XMLHttpRequest'}`},
        body: ${JSON.stringify(json ? JSON.stringify(body || {}) : new URLSearchParams(body || {}).toString())},
        credentials: 'include'
      });
      const t = await r.text();
      return { status: r.status, body: t };
    } catch (e) { return { status: -1, body: String(e) }; }
  })()`;
  const r = await cdp.eval(expr);
  if (!r) return null;
  if (r.status === -1) return { code: -1, msg: r.body };
  try { return JSON.parse(r.body); } catch { return { _raw: String(r.body).slice(0, 400) }; }
}

// L2 主流程：paper → cardPaper → 逐题 questionInfo
export async function pullByCDP({ port = 9222, onLog = () => {}, onQuestion = () => {}, sleepMs = 350, limit = 0 } = {}) {
  const targets = await listTargets(port);
  const hit = pickTarget(targets);
  if (!hit.length) throw new Error('没找到 oj 页面。先在这个 Chrome 里打开答题页（题目需已开考）');
  const t = hit[0];
  onLog('info', `挂上页面: ${t.title || '(无标题)'} ${t.url}`);
  const cdp = await CDP.connect(t.webSocketDebuggerUrl);
  try {
    const paper = new Paper();
    const p = await pageFetch(cdp, '/index/Exam/paper', {});
    if (!p || (p.code !== 200 && p.code !== 0)) {
      onLog('error', `paper 失败: ${JSON.stringify(p).slice(0, 200)}`);
      if (p && p.code === 400) onLog('warn', '会话已失效 / 未开考。在这个 Chrome 里从个人中心重新登录并进入答题页');
      return { paper, error: p };
    }
    const d = p.data || {};
    paper.meta.title = d.title || '';
    paper.meta.paperId = d.id ?? null;
    paper.meta.uid = d.uid ?? null;
    paper.meta.source = 'cdp-pull';
    paper.meta.switches = {
      is_carema: d.is_carema, carema_type: d.carema_type,
      is_screenrecording: d.is_screenrecording, is_screenshot: d.is_screenshot, is_jump: d.is_jump,
    };
    onLog('ok', `试卷: ${d.title} | paper_id=${d.id} | 剩余 ${(d.rated_end_time || 0) - (d.now_time || 0)}s`);

    const c = await pageFetch(cdp, '/index/Exam/cardPaper', { is_jump: 0 });
    const card = Array.isArray(c?.data) ? c.data : [];
    if (card.length) {
      paper.setCard(card);
      onLog('ok', `答题卡: ${card.length} 题`);
    } else {
      onLog('warn', `答题卡为空: ${JSON.stringify(c).slice(0, 160)}`);
    }

    const qids = card.length ? card.map((x) => x.qid) : [];
    const total = limit > 0 ? Math.min(limit, qids.length) : qids.length;
    for (let i = 0; i < total; i++) {
      const qid = qids[i];
      const r = await pageFetch(cdp, '/index/Exam/questionInfo', { id: qid });
      if (!r || (r.code !== 200 && r.code !== 0) || !r.data) {
        onLog('warn', `[${i + 1}/${total}] qid=${qid} 取题失败 code=${r && r.code} ${(r && r.msg) || ''}`);
        continue;
      }
      const q = normalizeQuestion(r.data, card[i], i + 1);
      const st = paper.add(q);
      onQuestion(q, i + 1, total);
      if (st.added) onLog('ok', `[${i + 1}/${total}] qid=${qid} ${q.typeName} 选项${q.options.length} ${q.stem.slice(0, 28).replace(/\n/g, ' ')}`);
      await sleep(sleepMs);
    }
    return { paper, error: null };
  } finally {
    cdp.close();
  }
}

// ---------- L1：网络镜像 ----------
// 只挂 Network.enable，把页面自己发出的 questionInfo / cardPaper 响应收下来
export function mirrorByCDP({ port = 9222, onLog = () => {}, onQuestion = () => {} } = {}) {
  const state = { cdp: null, paper: new Paper(), timer: null, stopped: false };
  const pending = new Map(); // requestId → {url}

  const absorb = (url, bodyStr) => {
    let json;
    try { json = JSON.parse(bodyStr); } catch { return; }
    if (url.includes('/index/Exam/cardPaper')) {
      const card = Array.isArray(json?.data) ? json.data : [];
      if (card.length) {
        state.paper.setCard(card);
        onLog('ok', `[镜像] 答题卡 ${card.length} 题`);
      }
      return;
    }
    if (url.includes('/index/Exam/questionInfo')) {
      const q = normalizeQuestion(json?.data);
      if (!q) return;
      const st = state.paper.add(q);
      if (st.added) {
        onQuestion(q, state.paper.size, null);
        onLog('ok', `[镜像] +1 qid=${q.qid} ${q.typeName}`);
      }
      return;
    }
    if (url.includes('/index/Exam/paper')) {
      const d = json?.data || {};
      if (d.title) state.paper.meta.title = d.title;
      if (d.id != null) state.paper.meta.paperId = d.id;
      if (d.uid != null) state.paper.meta.uid = d.uid;
      state.paper.meta.source = 'cdp-mirror';
      onLog('ok', `[镜像] 试卷信息 ${d.title || ''}`);
    }
  };

  const attach = async () => {
    const targets = await listTargets(port);
    const hit = pickTarget(targets);
    if (!hit.length) return false;
    const t = hit[0];
    if (state.cdp && !state.cdp.closed && state.attachedUrl === t.url) return true;
    try { state.cdp?.close(); } catch {}
    const cdp = await CDP.connect(t.webSocketDebuggerUrl);
    state.cdp = cdp;
    state.attachedUrl = t.url;
    cdp.on('Network.requestWillBeSent', (p) => {
      const u = p?.request?.url || '';
      if (u.includes('/index/Exam/')) pending.set(p.requestId, { url: u });
    });
    cdp.on('Network.loadingFinished', async (p) => {
      const rec = pending.get(p.requestId);
      if (!rec) return;
      pending.delete(p.requestId);
      try {
        const r = await cdp.send('Network.getResponseBody', { requestId: p.requestId });
        const body = r.base64Encoded ? Buffer.from(r.body, 'base64').toString('utf8') : r.body;
        absorb(rec.url, body);
      } catch {}
    });
    await cdp.send('Network.enable');
    onLog('ok', `[镜像] 已挂上 ${t.url}`);
    return true;
  };

  const loop = async () => {
    if (state.stopped) return;
    try { await attach(); } catch (e) { onLog('warn', `[镜像] attach 失败: ${e.message}`); }
    state.timer = setTimeout(loop, 2000);
  };

  loop();

  return {
    paper: state.paper,
    stop() {
      state.stopped = true;
      clearTimeout(state.timer);
      try { state.cdp?.close(); } catch {}
    },
  };
}

// ---------- L3：DOM 读当前题 ----------
export async function readDomQuestion({ port = 9222 } = {}) {
  const targets = await listTargets(port);
  const hit = pickTarget(targets);
  if (!hit.length) throw new Error('没找到 oj 答题页 target');
  const cdp = await CDP.connect(hit[0].webSocketDebuggerUrl);
  try {
    const r = await cdp.eval(`(() => {
      const qidEl = document.querySelector('#id');
      const qBox = document.querySelector('.question, .question_keguan, .sc_question');
      if (!qBox) return null;
      const stemEl = qBox.querySelector('.describe, .question-describe, .sc_describe');
      const opts = [...qBox.querySelectorAll('.answer_item p, .answer_choice p')].map(p => p.innerText.trim());
      const titleEl = qBox.querySelector('h3');
      return {
        qid: qidEl ? qidEl.value : null,
        head: titleEl ? titleEl.innerText.trim() : '',
        stem: stemEl ? stemEl.innerText.trim() : (qBox.innerText || '').slice(0, 2000),
        options: opts,
        code: (document.querySelector('#codeSelection') || {}).value || null,
      };
    })()`);
    return r;
  } finally {
    cdp.close();
  }
}

// ---------- 当前焦点题 ----------
export async function currentQuestion({ port = 9222 } = {}) {
  const targets = await listTargets(port);
  const hit = pickTarget(targets);
  if (!hit.length) throw new Error('没找到 oj 答题页 target');
  const cdp = await CDP.connect(hit[0].webSocketDebuggerUrl);
  try {
    const r = await cdp.eval(`(() => {
      const v = (document.querySelector('#id') || {}).value || null;
      const t = document.title || '';
      const h = (document.querySelector('.sc_id') || {}).innerText || '';
      return { qid: v, title: t, head: h.trim() };
    })()`);
    return r;
  } finally {
    cdp.close();
  }
}
