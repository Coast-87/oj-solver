// core/paper.mjs —— 三层取数 + 规范化 + 指纹去重
// L1 mirror : CDP 网络镜像，只收页面自己的答题流量，零额外请求
// L2 pull   : 在页面上下文里 fetch 接口（天然带 Cookie/同源/UA），逐个 qid 拉
// L3 dom    : 读当前渲染题，兜底
import { CDP, listTargets, listWebTargets, findExamTarget, pickTarget } from './cdp.mjs';
import { sleep } from './platform.mjs';

// 接口路径。默认是这套 OJ 系统的；换系统时可通过 config 的 exam.api 覆盖
export const API = {
  paper: '/index/Exam/paper',
  start: '/index/Exam/startAndAnswerPaper', // 开考/进入某一段，body 是 JSON：{type:'objective'|'subjective'}
  card: '/index/Exam/cardPaper',
  question: '/index/Exam/questionInfo',
};
// 与考试站 /exam_jts_*/js/utils.js 里的 typeMap 对齐（program 版没有 9）
export const TYPE_NAME = { 1: '单选题', 2: '多选题', 3: '判断题', 4: '编程题', 5: '填空题', 8: '解答题', 9: '实操题' };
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
    // 实操题（type 9）题干常常只有 “1-A”，真正的内容在附件 zip 里；
    // title 是那份材料的名字，别丢
    title: String(data.title ?? ''),
    attachment: data.attachment || null,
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

  setCard(cardData, { append = false } = {}) {
    if (!Array.isArray(cardData)) return;
    this.card = append ? [...this.card, ...cardData] : cardData;
    // 一场考试可能分客观题段 / 主观题段，每段各下发一张答题卡。
    // 追加而不是覆盖，否则第二段会把第一段的顺序抹掉。
    const qids = cardData.map((c) => c.qid);
    this.order = append ? [...this.order, ...qids.filter((q) => !this.order.includes(q))] : qids;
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

// L2 主流程：paper → startAndAnswerPaper → cardPaper → 逐题 questionInfo
// segment: 'auto' 跟随试卷当前的 question_type；'objective'/'subjective' 指定一段；
//          'both' 依次把客观题段和主观题段都拉下来（编程题/实操题在主观段里）
export async function pullByCDP({ port = 9222, hostMatch = [], api = API, onLog = () => {}, onQuestion = () => {}, sleepMs = 350, limit = 0, segment = 'auto' } = {}) {
  const found = await findExamTarget({ port, hostMatch });
  if (!found.target) {
    const rows = (found.tried || found.pages.map((t) => ({ url: t.url, title: t.title, score: 0 })))
      .map((t) => `  - ${(t.title || '(无标题)').slice(0, 22).padEnd(24)} ${String(t.url || '').slice(0, 52)}  界面分 ${t.score}`);
    throw new Error(`没找到答题界面。当前浏览器里的页面：\n${rows.join('\n') || '  （一个页面都没有）'}\n先登录 → 进比赛页 → 点「进入考试」，再点「拉全卷」；或者点「镜像」让它自动等`);
  }
  const cdp = found.cdp;
  onLog('info', `考试页: ${(found.info.title || '(无标题)').slice(0, 20)} ${found.info.url.slice(0, 56)}（界面分 ${found.score}）`);
  try {
    const paper = new Paper();
    const p = await pageFetch(cdp, api.paper, {});
    if (!p || (p.code !== 200 && p.code !== 0)) {
      onLog('error', `接口 ${api.paper} 返回: ${JSON.stringify(p).slice(0, 160)}`);
      if (p && p.code === 400) {
        onLog('warn', '会话已失效 / 未开考。在这个 Chrome 里从个人中心重新登录并进入答题页');
      } else {
        onLog('warn', '这套考试系统的接口路径可能不同。改用 --mirror 走镜像（不依赖接口），或在 config.json 加 exam.api 覆盖路径');
      }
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
    if (d.status === 0) {
      onLog('warn', `试卷还没开考（status=0）。拉题前要先调 ${api.start}，开考后 ${Math.round((d.duration || 0) / 60)} 分钟倒计时会立即开始`);
    }

    // 段：objective 客观题 / subjective 主观题（编程题、实操题都在主观段）
    // cur 会随每次开考后的 paper 响应更新，不能用循环外的快照判断
    let cur = String(d.question_type || 'objective');
    const segs = segment === 'both' ? ['objective', 'subjective']
      : segment === 'auto' ? [cur]
      : [segment];

    for (const seg of segs) {
      // 1) 未开考就先开这一段；已开考但换了段也要调一次，服务端才会放行对应的卡
      if (d.status === 0 || seg !== cur) {
        const st = await pageFetch(cdp, api.start, { type: seg }, { json: true });
        if (!st || (st.code !== 200 && st.code !== 0)) {
          onLog('warn', `开考 ${seg} 返回: ${JSON.stringify(st).slice(0, 140)}`);
          if (segs.length > 1) continue; else break;
        } else {
          onLog('ok', `已进入 ${seg === 'objective' ? '客观题' : '主观题'}段`);
        }
        // 开考后 paper 里的 status/is_jump/rated_end_time/question_type 才是最新的
        const p2 = await pageFetch(cdp, api.paper, {});
        if (p2 && p2.data) { Object.assign(d, p2.data); cur = String(p2.data.question_type || seg); }
      }

      // 2) 答题卡：is_jump 跟随试卷，不写死
      const isJump = Number(d.is_jump) ? 1 : 0;
      const c = await pageFetch(cdp, api.card, { is_jump: isJump });
      const card = Array.isArray(c?.data) ? c.data : [];
      if (!card.length) {
        onLog('warn', `${seg} 答题卡为空: ${JSON.stringify(c).slice(0, 160)}`);
        continue;
      }
      paper.setCard(card, { append: segs.length > 1 && seg !== segs[0] });
      onLog('ok', `${seg === 'objective' ? '客观题' : '主观题'}答题卡: ${card.length} 题（is_jump=${isJump}）`);

      // 3) 逐题
      const total = limit > 0 ? Math.min(limit, card.length) : card.length;
      for (let i = 0; i < total; i++) {
        const qid = card[i].qid;
        const r = await pageFetch(cdp, api.question, { id: qid });
        if (!r || (r.code !== 200 && r.code !== 0) || !r.data) {
          onLog('warn', `[${i + 1}/${total}] qid=${qid} 取题失败 code=${r && r.code} ${(r && r.msg) || ''}`);
          continue;
        }
        const q = normalizeQuestion(r.data, card[i], paper.size + 1);
        const st = paper.add(q);
        onQuestion(q, i + 1, total);
        if (st.added) onLog('ok', `[${i + 1}/${total}] qid=${qid} ${q.typeName} 选项${q.options.length} ${q.stem.slice(0, 28).replace(/\n/g, ' ')}`);
        await sleep(sleepMs);
      }
    }
    return { paper, error: null };
  } finally {
    cdp.close();
  }
}

// ---------- L1：网络镜像 ----------
// 挂上浏览器里所有 page target，不认 URL，按响应体特征识别题目/答题卡/试卷。
// 这样从竞赛官网跳到考试页、页面换域名、tab 换位置都能接上。
function looksLikeQuestion(d) {
  if (!d || typeof d !== 'object' || Array.isArray(d)) return false;
  const t = Number(d.question_type);
  if (!(t >= 1 && t <= 8)) return false;
  const stem = d.describe ?? d.title;
  return typeof stem === 'string' && stem.trim().length > 0;
}
function looksLikeCard(arr) {
  return Array.isArray(arr) && arr.length > 0 && typeof arr[0] === 'object'
    && arr[0] !== null && arr[0].qid !== undefined;
}
function looksLikePaper(d) {
  if (!d || typeof d !== 'object' || Array.isArray(d)) return false;
  const hasId = d.id !== undefined && d.id !== null;
  const marker = d.rated_end_time !== undefined || d.is_carema !== undefined
    || d.carema_type !== undefined || d.show_time !== undefined;
  return hasId && marker;
}

export function mirrorByCDP({ port = 9222, onLog = () => {}, onQuestion = () => {} } = {}) {
  const state = { paper: new Paper(), timer: null, stopped: false, conns: new Map() };
  const pending = new Map(); // `${targetId}:${requestId}` → url
  const seenFp = new Set();

  const absorb = (url, bodyStr) => {
    const s = (bodyStr || '').trimStart();
    if (s[0] !== '{' && s[0] !== '[') return;      // 只处理 JSON 响应
    if (s.length < 40) return;
    let j;
    try { j = JSON.parse(bodyStr); } catch { return; }

    // 题目
    const d = j && j.data;
    if (looksLikeQuestion(d)) {
      const q = normalizeQuestion(d);
      if (!q) return;
      const st = state.paper.add(q);
      if (st.added) {
        onQuestion(q, state.paper.size, null);
        onLog('ok', `[镜像] +1 qid=${q.qid} ${q.typeName}${q.options.length ? ' 选项' + q.options.length : ''} ${q.stem.slice(0, 24).replace(/\n/g, ' ')}`);
      }
      return;
    }
    // 答题卡
    if (looksLikeCard(d)) {
      state.paper.setCard(d);
      onLog('ok', `[镜像] 答题卡 ${d.length} 题（来自 ${url.slice(0, 50)}）`);
      return;
    }
    // 试卷
    if (looksLikePaper(d)) {
      if (d.title) state.paper.meta.title = d.title;
      if (d.id != null) state.paper.meta.paperId = d.id;
      if (d.uid != null) state.paper.meta.uid = d.uid;
      state.paper.meta.source = 'cdp-mirror';
      state.paper.meta.switches = {
        is_carema: d.is_carema, carema_type: d.carema_type,
        is_screenrecording: d.is_screenrecording, is_screenshot: d.is_screenshot, is_jump: d.is_jump,
      };
      onLog('ok', `[镜像] 试卷信息 ${d.title || ''} paper_id=${d.id}`);
      return;
    }
    // 兜底：结构里带 questions 数组
    const arr = Array.isArray(j?.data) ? j.data : Array.isArray(j?.questions) ? j.questions : null;
    if (arr && arr.some((x) => x && x.question_type !== undefined)) {
      for (const it of arr) {
        const q = looksLikeQuestion(it) ? normalizeQuestion(it) : null;
        if (q && state.paper.add(q).added) {
          onQuestion(q, state.paper.size, null);
          onLog('ok', `[镜像] +1 qid=${q.qid} ${q.typeName}（整卷下发）`);
        }
      }
    }
  };

  const attachAll = async () => {
    // 只接 http/https 页面：扩展的 background_page / iframe / service_worker、
    // chrome-extension:// 页、about:blank、edge:// 一律跳过
    const pages = await listWebTargets(port);
    const live = new Set();

    for (const t of pages) {
      live.add(t.id);
      const old = state.conns.get(t.id);
      if (old && !old.cdp.closed && old.url === t.url) continue;
      try { old?.cdp.close(); } catch {}
      let cdp;
      try { cdp = await CDP.connect(t.webSocketDebuggerUrl); }
      catch (e) { continue; }

      cdp.on('Network.requestWillBeSent', (p) => {
        const u = p?.request?.url || '';
        if (u.startsWith('http')) pending.set(`${t.id}:${p.requestId}`, u);
      });
      cdp.on('Network.loadingFinished', async (p) => {
        const k = `${t.id}:${p.requestId}`;
        const u = pending.get(k);
        if (!u) return;
        pending.delete(k);
        try {
          const r = await cdp.send('Network.getResponseBody', { requestId: p.requestId });
          const body = r.base64Encoded ? Buffer.from(r.body, 'base64').toString('utf8') : r.body;
          absorb(u, body);
        } catch {}
      });
      cdp.on('__closed', () => state.conns.delete(t.id));

      try { await cdp.send('Network.enable'); } catch { cdp.close(); continue; }
      state.conns.set(t.id, { cdp, url: t.url });
      onLog('info', `[镜像] 接上 ${(t.title || '(无标题)').slice(0, 18)} ${t.url.slice(0, 46)}`);
    }

    // 关掉已经消失的 tab
    for (const [id, v] of [...state.conns]) {
      if (!live.has(id)) { try { v.cdp.close(); } catch {} state.conns.delete(id); }
    }
    return state.conns.size;
  };

  let failNotified = false;
  const loop = async () => {
    if (state.stopped) return;
    try {
      const n = await attachAll();
      if (n > 0 && failNotified) { onLog('ok', `[镜像] 已接上 ${n} 个页面`); failNotified = false; }
      if (n === 0 && !failNotified) {
        onLog('info', `[镜像] 等浏览器页面（端口 ${port}），每 2 秒重扫，不用管`);
        failNotified = true;
      }
    } catch (e) {
      if (!failNotified) {
        onLog('info', `[镜像] 等 Chrome 就绪（${String(e.message).slice(0, 40)}），每 2 秒重扫`);
        failNotified = true;
      }
    }
    state.timer = setTimeout(loop, 2000);
  };
  loop();

  return {
    paper: state.paper,
    stop() {
      state.stopped = true;
      clearTimeout(state.timer);
      for (const v of state.conns.values()) { try { v.cdp.close(); } catch {} }
      state.conns.clear();
    },
  };
}

// ---------- L3：DOM 读当前题 ----------
export async function readDomQuestion({ port = 9222, hostMatch = [] } = {}) {
  const found = await findExamTarget({ port, hostMatch });
  if (!found.target) throw new Error('没找到答题界面，先登录并进入考试页');
  const cdp = found.cdp;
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
export async function currentQuestion({ port = 9222, hostMatch = [] } = {}) {
  const found = await findExamTarget({ port, hostMatch });
  if (!found.target) throw new Error('没找到答题界面，先登录并进入考试页');
  const cdp = found.cdp;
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
