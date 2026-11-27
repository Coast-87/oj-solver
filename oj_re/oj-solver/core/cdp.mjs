// core/cdp.mjs —— Chromium DevTools Protocol 客户端（零依赖，靠 Node 22 全局 WebSocket）
// macOS / Windows 同构：只走 127.0.0.1 的 HTTP + WS，不碰任何平台 API

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class CDP {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.seq = 0;
    this.pending = new Map();
    this.listeners = new Map();
    this.closed = false;
    this.lastSeen = Date.now();     // 最后一次收到任何消息的时间（心跳判活用）
    this.heartbeatTimer = null;
    this.onDisconnect = null;       // 断线回调，由使用方注入
  }

  static async connect(wsUrl, timeout = 8000) {
    const c = new CDP(wsUrl);
    await c._open(timeout);
    return c;
  }

  _open(timeout) {
    return new Promise((res, rej) => {
      this.ws = new WebSocket(this.wsUrl);
      const to = setTimeout(() => { try { this.ws.close(); } catch {} rej(new Error('ws connect timeout: ' + this.wsUrl)); }, timeout);
      this.ws.onopen = () => { clearTimeout(to); this.lastSeen = Date.now(); res(); };
      this.ws.onerror = () => { clearTimeout(to); rej(new Error('ws error: ' + this.wsUrl)); };
      this.ws.onmessage = (e) => { this.lastSeen = Date.now(); this._onMessage(e); };
      this.ws.onclose = () => {
        const wasClosed = this.closed;
        this.closed = true;
        this._clearHeartbeat();
        this._emit('__closed', {});
        // 非主动 close() 的断开（网络抖动、浏览器回收 target、代理断流）
        // 也要通知上层，否则使用方只会看到后续 send 全部报 "cdp closed"
        if (!wasClosed && !this._intentionalClose) {
          try { this.onDisconnect?.(); } catch {}
        }
      };
    });
  }

  // ---------- 心跳 ----------
  // Chromium 的 CDP 空闲时不主动发消息，所以「多久没消息」不能当判活依据。
  // 用 Browser.getVersion 主动探活：20 秒一次，连续 2 次超时（或 ws.readyState 已非 OPEN）
  // 就认定断了，回调通知上层重连。
  startHeartbeat({ intervalMs = 20000, timeoutMs = 5000, onDead = null } = {}) {
    this._clearHeartbeat();
    let fails = 0;
    this.heartbeatTimer = setInterval(async () => {
      if (this.closed || this.ws?.readyState !== 1) {
        fails = 2;
      } else {
        try {
          await this.send('Browser.getVersion', {}, timeoutMs);
          fails = 0;
        } catch {
          fails += 1;
        }
      }
      if (fails >= 2) {
        this._clearHeartbeat();
        if (!this.closed) {
          this.closed = true;
          try { this.ws?.close(); } catch {}
        }
        try { onDead?.(this); } catch {}
      }
    }, intervalMs);
    // 不阻止进程退出
    this.heartbeatTimer.unref?.();
    return this;
  }

  _clearHeartbeat() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  isAlive() {
    return !this.closed && this.ws?.readyState === 1;
  }

  _onMessage(e) {
    let m;
    try { m = JSON.parse(typeof e.data === 'string' ? e.data : e.data.toString()); } catch { return; }
    if (m.id && this.pending.has(m.id)) {
      const { res, rej, timer } = this.pending.get(m.id);
      clearTimeout(timer);
      this.pending.delete(m.id);
      m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result);
      return;
    }
    if (m.method) this._emit(m.method, m.params);
  }

  _emit(method, params) {
    for (const cb of this.listeners.get(method) || []) {
      try { cb(params); } catch {}
    }
  }

  on(method, cb) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(cb);
    return this;
  }

  send(method, params = {}, timeout = 20000) {
    if (this.closed) return Promise.reject(new Error('cdp closed'));
    const id = ++this.seq;
    return new Promise((res, rej) => {
      const timer = setTimeout(() => { this.pending.delete(id); rej(new Error('timeout ' + method)); }, timeout);
      this.pending.set(id, { res, rej, timer });
      try { this.ws.send(JSON.stringify({ id, method, params })); }
      catch (e) { clearTimeout(timer); this.pending.delete(id); rej(e); }
    });
  }

  async eval(expression) {
    const r = await this.send('Runtime.evaluate', {
      expression, returnByValue: true, awaitPromise: true, userGesture: true,
    });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || 'eval exception');
    return r.result ? r.result.value : undefined;
  }

  close() {
    this._intentionalClose = true;   // 标记主动关闭，onclose 里不触发重连回调
    this._clearHeartbeat();
    try { this.ws.close(); } catch {}
    this.closed = true;
  }
}

// ---------- 目标发现 ----------
// 只认真正的网站页面。扩展的 background_page / iframe / service_worker、
// 以及被扩展开成 page 的 chrome-extension:// 页，还有 about:blank、edge://、chrome://
// 全部不算 —— 只有 http/https 才是要接的页面。
export function isWebUrl(url = '') {
  return /^https?:\/\//i.test(String(url));
}

export async function listTargets(port = 9222) {
  const r = await fetch(`http://127.0.0.1:${port}/json`, { signal: AbortSignal.timeout(4000) });
  const all = await r.json();
  return all.filter((t) => t.type === 'page' && t.webSocketDebuggerUrl);
}

// 网站页面（排除扩展与浏览器内置页）
export async function listWebTargets(port = 9222) {
  const all = await listTargets(port);
  return all.filter((t) => isWebUrl(t.url));
}

export async function version(port = 9222) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(3000) });
    return await r.json();
  } catch {
    return null;
  }
}

export async function waitPort(port = 9222, tries = 40) {
  for (let i = 0; i < tries; i++) {
    if (await version(port)) return true;
    await sleep(500);
  }
  return false;
}

// 按 URL 关键字粗排，只用来决定探测顺序，不作为判据
export function rankByUrl(targets) {
  const w = (u) => {
    let s = 0;
    if (/answer|exam|quiz|paper|test|question/i.test(u)) s += 3;
    if (/[/.]oj[./]|exam\./i.test(u)) s += 2;
    if (/^about:blank$|^devtools:|^chrome-error:/i.test(u)) s -= 5;
    return s;
  };
  return [...targets].sort((a, b) => w(b.url || '') - w(a.url || ''));
}

// 进页面看一眼是不是答题界面：靠 DOM 特征打分，不认域名、不认路径
export async function probeTarget(target, timeout = 5000) {
  let cdp = null;
  try {
    cdp = await CDP.connect(target.webSocketDebuggerUrl, timeout);
    const r = await cdp.eval(`(() => {
      const q = (s) => !!document.querySelector(s);
      const body = (document.body && document.body.innerText || '').slice(0, 3000);
      const hasQ = q('.question, .question_keguan, .sc_question, .answer_choice, .answer_item');
      const hasCard = q('.answer_card, .card_list, .question_card, .card_item');
      const hasId = q('#id');
      const hasOverlay = q('#fullscreenOverlay');
      const kw = /交卷|答题卡|下一题|上一题|本题|单选题|多选题|判断题/.test(body);
      const opts = document.querySelectorAll('.answer_item, .answer_choice .option, input[name="answer"]').length;
      return { hasQ, hasCard, hasId, hasOverlay, kw, opts, url: location.href, title: document.title };
    })()`);
    const score = (r.hasQ ? 4 : 0) + (r.hasCard ? 2 : 0) + (r.kw ? 2 : 0)
      + (r.opts >= 2 ? 2 : 0) + (r.hasId ? 1 : 0) + (r.hasOverlay ? 1 : 0);
    return { cdp, score, info: r };
  } catch (e) {
    try { cdp?.close(); } catch {}
    return { cdp: null, score: 0, info: { err: String(e.message || e) } };
  }
}

// 自动找出考试页：先按 URL 粗排，再逐个进页面看 DOM。返回时带着已连好的 cdp。
export async function findExamTarget({ port = 9222, hostMatch = [], minScore = 4 } = {}) {
  const targets = await listTargets(port);
  const pages = targets.filter((t) => t.type === 'page' && isWebUrl(t.url) && !/^(devtools:|chrome-error:|chrome-extension:)/i.test(t.url || ''));
  if (!pages.length) return { target: null, cdp: null, score: 0, pages: [] };

  // 1. 指定的 host 优先
  if (hostMatch.length) {
    const pref = pages.filter((t) => hostMatch.some((h) => (t.url || '').toLowerCase().includes(String(h).toLowerCase())));
    for (const t of pref) {
      const r = await probeTarget(t);
      if (r.cdp && r.score >= minScore) return { target: t, ...r, pages };
      try { r.cdp?.close(); } catch {}
    }
  }

  // 2. 全部候选按 URL 分数探测
  const tried = [];
  for (const t of rankByUrl(pages)) {
    const r = await probeTarget(t);
    tried.push({ url: t.url, title: t.title, score: r.score, info: r.info });
    if (r.cdp && r.score >= minScore) return { target: t, ...r, pages, tried };
    try { r.cdp?.close(); } catch {}
  }
  return { target: null, cdp: null, score: 0, pages, tried };
}

// 兼容旧调用：只按 URL 排序返回，不探测
export function pickTarget(targets, matches = []) {
  if (matches.length) {
    const hit = targets.filter((t) => matches.some((m) => (t.url || '').toLowerCase().includes(m.toLowerCase())));
    if (hit.length) return hit;
  }
  return rankByUrl(targets);
}
