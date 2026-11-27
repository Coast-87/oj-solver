// core/engine.mjs —— 状态机 + 编排（CLI 与 Web UI 共用）
import { EventEmitter } from 'node:events';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { Paper, API, pullByCDP, mirrorByCDP, readDomQuestion, currentQuestion, normalizeQuestion } from './paper.mjs';
import { CDP, version, listWebTargets, isWebUrl, waitPort } from './cdp.mjs';
import { readPaperFromMemory } from './memory.mjs';
import { loadSheet, renderAdvice, matchOptions } from './sheet.mjs';
import { push } from './push.mjs';
import { askOne } from './llm.mjs';
import { parseAttachment, canFullyAutomate } from './practical.mjs';
import { sleep, launchChrome, findBrowserByKind } from './platform.mjs';

export class Engine extends EventEmitter {
  constructor(opts = {}) {
    super();
    this.opts = opts;
    this.port = opts.port || 9222;
    this.hostMatch = opts.hostMatch || [];      // 指定优先匹配的域名片段，空则全自动
    this.api = opts.api || API;                // 接口路径，换系统时覆盖
    // 默认 both：拿题要拿全卷（客观题 + 主观题/编程题/实操题两段），
    // 只抓当前段会漏掉另一段——实测 Excel 卷默认 auto 只拿到 1 题实操题，
    // 60 道客观题全在另一段里。
    this.segment = opts.segment || 'both';     // both | auto | objective | subjective
    this.state = 'idle'; // idle | waiting | running | error | stopped
    this.paper = new Paper();
    this.sheet = {};
    this.sheetFile = opts.sheetFile || null;
    this.pushCfg = opts.pushCfg || null;
    this.logs = [];
    this.currentQid = null;
    this.lastAdvice = null;
    this._mirror = null;
    this._grabbing = false;
    this._timer = null;
    this._stopped = false;
    // ---- 全流程状态（对照 SxzSolver runLoop）----
    this.llmCfg = opts.llmCfg || null;         // 自动解题用；null 表示不自动解
    this.flow = {
      on: false,                  // 是否开启自动全流程
      autoSolve: true,            // 新题自动交给模型解
      autoPush: true,             // 解出来自动推送
      interval: 1200,             // 读屏间隔
      lastKey: null,              // 上次处理的题（内容键），避免重复解/推
      pushedKeys: new Set(),      // 已推过的「qid+答案」，避免翻回旧题重推
      solving: new Set(),         // 正在解的 qid
      solved: 0,
      pushed: 0,
      failed: 0,
      startedAt: null,
      lastPaperAt: null,          // 上次自动补卷时间
    };
  }

  log(level, msg) {
    const rec = { t: new Date().toTimeString().slice(0, 8), ts: Date.now(), level, msg };
    this.logs.push(rec);
    if (this.logs.length > 500) this.logs.shift();
    this.emit('log', rec);
    if (this.opts?.quiet !== true) {
      const tag = { info: '·', ok: '+', warn: '!', error: 'x' }[level] || '·';
      const prog = this.step?.on ? `[${this.step.pct}%] ` : '';
      console.log(`[${rec.t}] ${prog}${tag} ${msg}`);
    }
  }

  // ---------- 阶段进度（0-25-50-75-100）----------
  // 只在实操题长链路里用：每一步都有明确的阶段边界，适合报百分比。
  // plan 是阶段表 [{key, label, weight}]，weight 是该阶段占总进度的权重。
  // stages: [{key,label,weight}]；opts.notify=true 时每个阶段开始会推一条到手机
  startSteps(stages, opts = {}) {
    this.step = {
      on: true,
      stages,
      total: stages.reduce((s, x) => s + (x.weight || 1), 0),
      done: 0,
      pct: 0,
      startedAt: Date.now(),
      marks: [],
      current: null,
      notify: !!opts.notify,
      tag: opts.tag || {},
    };
    return this.step;
  }

  // 进入某阶段：把「上一个阶段」标记完成，并播报当前百分比
  stepStart(key, detail = '') {
    const st = this.step;
    if (!st?.on) return;
    const idx = st.stages.findIndex((x) => x.key === key);
    if (idx < 0) return;
    // 之前所有阶段算完成
    let acc = 0;
    for (let i = 0; i <= idx; i++) acc += st.stages[i].weight || 1;
    st.done = acc - (st.stages[idx].weight || 1);
    st.current = key;
    st.pct = Math.round((st.done / st.total) * 100);
    st.marks.push({ key, label: st.stages[idx].label, pct: st.pct, at: Date.now(), detail });
    const label = st.stages[idx].label;
    this.log('info', `—— ${label}${detail ? '：' + detail : ''}（${st.pct}%）——`);
    // 只在标了 notify 的关键阶段推一条，手机端能看到「现在在干什么」
    if (st.notify && st.stages[idx].notify) this._pushProgress(st, label, detail);
  }

  // 阶段进度推送到手机
  // 串行排队：push() 内部有多个渠道并发请求，多个进度同时发会打乱日志顺序，
  // 也会让 Bark 那边收到乱序通知。这里串成一条链，保证按阶段先后到达。
  _pushProgress(st, label, detail) {
    if (!this.pushCfg) return;
    // 必须在调用时把 pct 快照下来——push 是异步的，
    // 回调执行时 st.pct 早就被推进到后面的阶段了（实测所有进度条都显示 100%）
    const pct = st.pct;
    const bar = '█'.repeat(Math.round(pct / 10)) + '░'.repeat(10 - Math.round(pct / 10));
    const body = [
      `${bar} ${pct}%`,
      `${label}${detail ? '：' + detail : ''}`,
      st.tag?.qid != null ? `qid=${st.tag.qid}` : '',
    ].filter(Boolean).join('\n');
    const job = () => push(this.pushCfg, { title: `实操题进度 ${pct}%`, body })
      .then((r) => {
        const okAny = r.some((x) => x.ok);
        const chs = r.map((x) => `${x.ch}${x.ok ? '✓' : '✗'}`).join(',');
        this.log(okAny ? 'ok' : 'warn', `进度推送 ${pct}% → ${chs}`);
      })
      .catch((e) => this.log('warn', `进度推送失败：${String(e.message).slice(0, 60)}`));
    this._pushQueue = (this._pushQueue || Promise.resolve()).then(job);
  }

  // 阶段完成：标记当前阶段做完并推进百分比
  stepDone(key) {
    const st = this.step;
    if (!st?.on) return;
    const idx = st.stages.findIndex((x) => x.key === key);
    if (idx < 0) return;
    let acc = 0;
    for (let i = 0; i <= idx; i++) acc += st.stages[i].weight || 1;
    st.done = acc;
    st.pct = Math.round((st.done / st.total) * 100);
    const label = st.stages[idx].label;
    this.log('ok', `—— ${label} 完成（${st.pct}%）——`);
  }

  // 阶段内细分进度（用于「拉 61 题」这种循环）
  // 每跨过 10% 的整数关口推一次，避免逐题刷屏
  stepTick(key, i, total, detail = '') {
    const st = this.step;
    if (!st?.on || !total) return;
    const idx = st.stages.findIndex((x) => x.key === key);
    if (idx < 0) return;
    let acc = 0;
    for (let i2 = 0; i2 < idx; i2++) acc += st.stages[i2].weight || 1;
    const w = st.stages[idx].weight || 1;
    const prev = st.pct;
    st.pct = Math.min(99, Math.round(((acc + (w * i) / total) / st.total) * 100));
    if (st.notify && Math.floor(st.pct / 10) > Math.floor(prev / 10)) {
      this._pushProgress(st, st.stages[idx].label, detail ? `${detail} ${i}/${total}` : `${i}/${total}`);
    }
  }

  stepFinish() {
    const st = this.step;
    if (!st?.on) return;
    st.pct = 100;
    st.done = st.total;
    st.on = false;
    const ms = Date.now() - st.startedAt;
    this.log('ok', `全部完成（100%）· 用时 ${(ms / 1000).toFixed(1)}s`);
    if (st.notify) this._pushProgress(st, '全部完成', `${(ms / 1000).toFixed(1)}s`);
    return { pct: 100, ms, marks: st.marks };
  }

  setState(s) {
    this.state = s;
    this.emit('state', s);
  }

  loadSheetFile() {
    if (this.sheetFile) {
      this.sheet = loadSheet(this.sheetFile);
      this.log('info', `答题卡：${Object.keys(this.sheet).length} 条 (${this.sheetFile})`);
    }
    return this.sheet;
  }

  // 拉取模式：一次性拿全
  // 把底层异常转成人能看懂的提示
  _friendly(e) {
    const m = String(e?.message || e || '');
    if (/fetch failed|ECONNREFUSED|ECONNRESET|socket/i.test(m)) {
      return `调试端口 ${this.port} 未就绪 —— 先点「起 Chrome」，或手动带 --remote-debugging-port=${this.port} 启动 Chrome`;
    }
    if (/没找到 oj/i.test(m)) return m;
    if (/timeout/i.test(m)) return `连接 Chrome 超时（端口 ${this.port}），确认调试端口开着`;
    return m || '未知错误';
  }

  async pull() {
    this.setState('running');
    try {
      const { paper, error } = await pullByCDP({
        port: this.port,
        hostMatch: this.hostMatch,
        api: this.api,
        segment: this.segment,
        onLog: (l, m) => this.log(l, m),
        onQuestion: (q, i, total) => this.emit('question', { q, i, total }),
      });
      this.paper = paper;
      this.emit('paper', this.paper);
      if (error) {
        this.setState('error');
        return { ok: false, error };
      }
      this.setState('running');
      this.log('ok', `整卷到手：${paper.size} 题，合计 ${paper.totalScore()} 分`);
      return { ok: true, paper };
    } catch (e) {
      const msg = this._friendly(e);
      this.log('error', msg);
      this.setState('error');
      return { ok: false, error: msg };
    }
  }

  // 镜像模式：只收页面自己的流量
  mirror() {
    this.setState('waiting');
    this.log('info', '镜像模式：靠你自己的答题流量累积，翻过的题都会被收下');
    this._mirror = mirrorByCDP({
      port: this.port,
      onLog: (l, m) => this.log(l, m),
      onQuestion: (q, i, total) => {
        this.emit('question', { q, i, total });
        this.emit('paper', this.paper);
      },
    });
    this.paper = this._mirror.paper;
    return { ok: true };
  }

  // ---------- 一键拉题 ----------
  // 对照 SxzSolver 的 grabPaper：不等单一通道，按便宜到贵的顺序依次尝试，
  // 任何一层拿到就走，拿不全就用下层补齐。
  //   ① 接口直拉（题量 + 2 个请求，最完整）
  //   ② 页面内存（零请求，整卷已在框架状态里）
  //   ③ 镜像流量（零额外请求，靠已发生的答题请求）
  //   ④ DOM 读屏（0 请求，只有当前一题）
  async grab({ timeoutMs = 20000 } = {}) {
    if (this._grabbing) return { ok: false, error: '正在拉取中' };
    this._grabbing = true;
    this.setState('running');
    const T0 = Date.now();
    const layers = [];
    try {
      // ① 接口直拉
      this.log('info', '一键拉题 · ① 接口直拉');
      let pulled = null;
      try {
        const r = await pullByCDP({
          port: this.port,
          hostMatch: this.hostMatch,
          api: this.api,
          segment: this.segment,
          onLog: (l, m) => this.log(l, m),
          onQuestion: (q, i, total) => this.emit('question', { q, i, total }),
        });
        if (r.paper && r.paper.size) pulled = r.paper;
      } catch (e) {
        this.log('info', `接口直拉未命中：${String(e.message).slice(0, 70)}`);
      }
      if (pulled) {
        this.paper = pulled;
        this.emit('paper', this.paper);
        this.log('ok', `① 接口直拉成功 · ${pulled.size} 题`);
        layers.push({ layer: '接口直拉', ok: true, count: pulled.size, ms: Date.now() - T0 });
        this.setState('running');
        // 实操题不等翻到那一页：试卷到手就跑（附件在题库里，与页面无关）
        this.schedulePractical();
        return { ok: true, via: '接口直拉', count: pulled.size, layers, paper: this.paper };
      }
      layers.push({ layer: '接口直拉', ok: false, count: 0, ms: Date.now() - T0 });

      // ② 页面内存
      this.log('info', '一键拉题 · ② 页面内存');
      const T1 = Date.now();
      let mem = null;
      try {
        mem = await readPaperFromMemory({
          port: this.port,
          hostMatch: this.hostMatch,
          onLog: (l, m) => this.log(l, m),
        });
      } catch (e) {
        this.log('info', `内存探测未命中：${String(e.message).slice(0, 70)}`);
      }
      if (mem && mem.questions.length) {
        this.absorbMemory(mem);
        layers.push({ layer: '页面内存', ok: true, count: mem.questions.length, ms: Date.now() - T1, how: mem.how });
        this.log('ok', `② 页面内存成功 · ${mem.questions.length} 题（${mem.how}）`);
        this.setState('running');
        this.schedulePractical();
        return { ok: true, via: '页面内存', count: this.paper.size, layers, paper: this.paper };
      }
      layers.push({ layer: '页面内存', ok: false, count: 0, ms: Date.now() - T1 });

      // ③ 镜像流量 + ④ DOM 读屏：一起等，谁先来算谁
      this.log('info', `一键拉题 · ③ 镜像流量（最多等 ${Math.round(timeoutMs / 1000)} 秒）`);
      const T2 = Date.now();
      const mir = await this._mirrorWindow(timeoutMs);
      layers.push({ layer: '镜像流量', ok: mir.count > 0, count: mir.count, ms: Date.now() - T2 });

      if (this.paper.size) {
        this.log('ok', `③ 镜像流量成功 · ${this.paper.size} 题`);
        this.setState('running');
        this.schedulePractical();
        return { ok: true, via: '镜像流量', count: this.paper.size, layers, paper: this.paper };
      }

      // ④ DOM 读屏
      this.log('info', '一键拉题 · ④ DOM 读屏');
      const T3 = Date.now();
      let dom = null;
      try { dom = await this.domOnce(); } catch (e) {
        this.log('info', `DOM 读屏未命中：${String(e.message).slice(0, 70)}`);
      }
      layers.push({ layer: 'DOM 读屏', ok: !!dom, count: dom ? 1 : 0, ms: Date.now() - T3 });
      if (dom) {
        this.log('warn', '④ 只读到当前一题（翻过的题才会累积），建议先用「镜像」再翻一遍');
        this.setState('running');
        this.schedulePractical();
        return { ok: true, via: 'DOM 读屏', count: this.paper.size, layers, paper: this.paper, partial: true };
      }

      this.setState('error');
      this.log('error', '四层都没拿到题：确认已登录、已进入答题页，且页面里有题目');
      return { ok: false, error: '四层都没拿到题', layers };
    } finally {
      this._grabbing = false;
      const total = Date.now() - T0;
      this.log('info', `一键拉题结束 · ${total}ms · ${layers.map((x) => `${x.layer}${x.ok ? '✓' : '×'}`).join(' → ')}`);
    }
  }

  // ---------- 守护：心跳 + 自动恢复 ----------
  // 断线场景和对策：
  //   ① 浏览器进程挂了 / CDP 端口没响应 → 重新拉起同 profile 的浏览器（登录态在 profile 里）
  //   ② 答题页被关掉或跳走 → 重新导航回考试域名下的答题页
  //   ③ 页面还活着但 autoFlow 卡住 → tick 超时监控，超过阈值强制重启 tick
  // 每隔 watchdogMs 检查一次，连续失败达到阈值才动作，避免抖动。
  startWatchdog({
    intervalMs = 15000,
    onRecover = null,
    onLost = null,
    maxFailures = 3,
  } = {}) {
    this.stopWatchdog();
    this._wd = {
      fail: 0,
      lastOk: Date.now(),
      recovering: false,
      recoveries: 0,
      lastUrl: null,
      lastQid: null,
    };
    this.log('info', `守护已启动 · 每 ${intervalMs / 1000}s 巡检（CDP 存活 / 答题页 URL / 全流程心跳）`);

    this._wdTimer = setInterval(async () => {
      const wd = this._wd;
      if (!wd || wd.recovering || this._stopped) return;
      const problems = [];

      // 1) CDP 端口还在吗
      const v = await version(this.port);
      if (!v) {
        problems.push('CDP 端口无响应');
      } else {
        // 2) 答题页还在吗
        try {
          const pages = await listWebTargets(this.port);
          const alive = pages.filter((t) => isWebUrl(t.url) && !/^about:blank$/i.test(t.url));
          const examPage = alive.find((t) => this._isExamUrl(t.url));
          if (!examPage && wd.lastUrl && this._isExamUrl(wd.lastUrl)) {
            problems.push(`答题页不见了（现有: ${alive.map((t) => t.url.slice(0, 30)).join(' | ') || '无'}）`);
          }
          if (examPage) wd.lastUrl = examPage.url;
        } catch (e) {
          problems.push('列页面失败: ' + String(e.message).slice(0, 40));
        }

        // 3) 全流程心跳：autoFlow 开着但很久没成功 tick
        if (this.flow?.on && !this.flow.solving.size) {
          const silence = Date.now() - (this.flow.lastTickAt || wd.lastOk);
          if (silence > intervalMs * 4) problems.push(`全流程 ${Math.round(silence / 1000)}s 无进展`);
        }
      }

      if (!problems.length) {
        wd.fail = 0;
        wd.lastOk = Date.now();
        return;
      }

      wd.fail += 1;
      this.log('warn', `守护巡检异常（${wd.fail}/${maxFailures}）：${problems.join('；')}`);
      if (wd.fail === 1) {
        // 第一次异常就推手机，别等恢复完才知道出过事
        this._pushSimple(`⚠️ 实操题链路异常`, `检测到：${problems.join('；')}\n正在尝试自愈…`);
      }
      if (wd.fail < maxFailures) return;

      // 达到阈值 → 恢复
      wd.recovering = true;
      wd.fail = 0;
      wd.recoveries += 1;
      this.log('warn', `开始第 ${wd.recoveries} 次自愈…`);
      try {
        const ok = await this._selfHeal(problems);
        if (ok) {
          wd.lastOk = Date.now();
          this.log('ok', `自愈完成（第 ${wd.recoveries} 次）`);
          this._pushSimple(`✅ 已自愈（第 ${wd.recoveries} 次）`, `原问题：${problems.join('；')}\n已重新拉题。`);
          onRecover?.(wd.recoveries);
          // 恢复后立刻补一次拉题和实操队列
          try { await this.grab({ timeoutMs: 8000 }); } catch {}
          this.schedulePractical();
        } else {
          this.log('error', `自愈失败（第 ${wd.recoveries} 次），等下一轮重试`);
          this._pushSimple(`❌ 自愈失败（第 ${wd.recoveries} 次）`, `问题：${problems.join('；')}\n请手动检查浏览器/网络。`);
          onLost?.(wd.recoveries);
        }
      } catch (e) {
        this.log('error', `自愈异常：${String(e.message).slice(0, 80)}`);
      } finally {
        wd.recovering = false;
      }
    }, intervalMs);
    this._wdTimer.unref?.();
    return { ok: true };
  }

  // 简易推送（不排队，直接发；用于告警这类低频消息）
  _pushSimple(title, body) {
    if (!this.pushCfg) return;
    push(this.pushCfg, { title, body }).catch(() => {});
  }

  // 找当前占用调试端口的浏览器进程（跨平台：ps + 命令行匹配，不依赖 pgrep）
  async _findBrowserPids() {
    const { execFile } = await import('node:child_process');
    return new Promise((resolve) => {
      execFile('ps', ['-Ao', 'pid=,command='], { timeout: 5000 }, (err, stdout) => {
        if (err || !stdout) return resolve([]);
        const port = this.port;
        const pids = [];
        for (const line of stdout.split('\n')) {
          const m = line.trim().match(/^(\d+)\s+(.+)$/);
          if (!m) continue;
          const [, pid, cmd] = m;
          if (!/Chrome|Chromium|Edge|msedge/i.test(cmd)) continue;
          if (!cmd.includes(`--remote-debugging-port=${port}`)) continue;
          // 只收主进程（带 --user-data-dir 或 --remote-debugging-port 且不是 helper/renderer）
          if (/--type=/.test(cmd)) continue;
          pids.push(Number(pid));
        }
        resolve(pids);
      });
    });
  }

  _isExamUrl(url = '') {
    const u = String(url);
    // 考试站在 oj.52jingsai.com 下的 exam_jts_* 目录；其他系统按 hostMatch 认
    if (/52jingsai\.com\/(exam_jts_|exam_)/i.test(u)) return true;
    return this.hostMatch.some((h) => u.toLowerCase().includes(String(h).toLowerCase()));
  }

  // 自愈：先尝试重连 CDP，不行就重启浏览器，再不行就重导航回答题页
  async _selfHeal(problems = []) {
    // ① 端口没了 → 分两种：
    //    a) 浏览器进程死了 → 重新拉起
    //    b) 进程还活着但调试端口失效（Chrome 有时会关闭调试监听）→ 杀掉重拉
    // 不能盲目 spawn：如果旧进程还占着 profile，新实例只会把命令转给旧进程然后退出，
    // 端口依然不会开——实测会卡在这里。
    const v = await version(this.port);
    if (!v) {
      const alive = await this._findBrowserPids();
      if (alive.length) {
        this.log('warn', `浏览器进程还在（pid ${alive.join(',')}）但调试端口不通，先清理再重拉`);
        for (const pid of alive) {
          try { process.kill(pid, 'SIGTERM'); } catch {}
        }
        await sleep(2500);
        // 还没死就强杀
        for (const pid of alive) {
          try { process.kill(pid, 0); process.kill(pid, 'SIGKILL'); } catch {}
        }
        await sleep(800);
      } else {
        this.log('warn', '浏览器不在，尝试重新拉起…');
      }

      const kind = this.opts?.browser || 'auto';
      const exe = findBrowserByKind(kind) || findBrowserByKind('auto');
      if (!exe) { this.log('error', '找不到浏览器可执行文件'); return false; }
      launchChrome({ port: this.port, url: this._wd?.lastUrl || 'about:blank', bin: exe });
      const up = await waitPort(this.port, 80);
      if (!up) { this.log('error', '浏览器拉起后端口仍不通（可能 profile 被锁）'); return false; }
      this.log('ok', '浏览器已重新拉起');
      return true;
    }

    // ② 端口在但答题页没了 → 重导航
    const pages = await listWebTargets(this.port);
    const examPage = pages.find((t) => this._isExamUrl(t.url));
    if (examPage) return true;
    const target = this._wd?.lastUrl;
    if (!target) return true;   // 还没进过考试页，不算问题
    try {
      const cdp = await CDP.connect(pages[0]?.webSocketDebuggerUrl, 6000);
      await cdp.send('Page.navigate', { url: target });
      cdp.close();
      this.log('ok', `已重新导航回 ${target.slice(0, 60)}`);
      return true;
    } catch (e) {
      this.log('error', `重导航失败：${String(e.message).slice(0, 60)}`);
      return false;
    }
  }

  stopWatchdog() {
    if (this._wdTimer) { clearInterval(this._wdTimer); this._wdTimer = null; }
    this._wd = null;
  }

  // 把内存层的题灌进当前题库
  absorbMemory(mem) {
    if (!this.paper) this.paper = new Paper();
    for (const q of mem.questions) {
      const st = this.paper.add(q);
      if (st.added) this.emit('question', { q, i: this.paper.size, total: mem.questions.length });
    }
    this.paper.meta.source = 'memory';
    if (!this.paper.meta.title && mem.url) this.paper.meta.title = '';
    this.emit('paper', this.paper);
  }

  // ---------- 实操题自动排队 ----------
  // 为什么不等「翻到那道题」：实操题的附件在 questionInfo 里就已经下发了，
  // 和页面当前显示哪一题完全无关。等学员翻到第 61 题才动手是浪费——考试就 60 分钟。
  // 所以试卷一到手就把所有 type 9 排进队列，后台顺序跑完，结果直接推手机。
  schedulePractical() {
    if (!this.flow || !this.flow.autoSolve) return;
    if (this._practicalRunning) return;
    const pending = this.paper.list().filter((q) => Number(q.type) === 9 && q.attachment);
    if (!pending.length) return;
    // 已在队列/book 里记录过的不重复跑
    const todo = pending.filter((q) => {
      const rec = this.sheet[`qid:${q.qid}`];
      return !(rec && rec.kind === 'practical' && rec.outXlsx);
    });
    if (!todo.length) {
      if (pending.length && !this._practicalNotified) {
        this._practicalNotified = true;
        this.log('info', `实操题 ${pending.length} 道已在题库里，之前已处理过，跳过`);
      }
      return;
    }
    this._practicalRunning = true;
    this.log('ok', `发现 ${todo.length} 道实操题（共 ${pending.length} 道），开始后台处理`);
    (async () => {
      for (const q of todo) {
        if (this._stopped) break;
        this.log('info', `——— 实操题 ${q.no}. qid=${q.qid} ${q.title || q.stem} ———`);
        try {
          await this._triagePractical(q);
        } catch (e) {
          this.log('warn', `实操题 qid=${q.qid} 失败：${String(e.message).slice(0, 100)}`);
        }
        await sleep(600);
      }
      this._practicalRunning = false;
      this.log('ok', `实操题队列处理完毕（${todo.length} 道）`);
    })();
  }

  // 开镜像挂一会儿，等页面自己的答题流量把题送进来
  _mirrorWindow(ms) {
    return new Promise((resolve) => {
      const before = this.paper ? this.paper.size : 0;
      let m = this._mirror;
      if (!m) {
        this._mirror = mirrorByCDP({
          port: this.port,
          onLog: (l, msg) => this.log(l, msg),
          onQuestion: (q, i, total) => {
            this.emit('question', { q, i, total });
            this.emit('paper', this.paper);
          },
        });
        this.paper = this._mirror.paper;
        m = this._mirror;
      }
      const done = () => {
        clearTimeout(timer);
        clearInterval(poll);
        resolve({ count: (this.paper ? this.paper.size : 0) - before });
      };
      // 兜底：等到有题且稳定 1.5 秒，或超时
      let lastSize = -1;
      let stableAt = 0;
      const poll = setInterval(() => {
        const now = this.paper ? this.paper.size : 0;
        if (now > before) {
          if (now !== lastSize) { lastSize = now; stableAt = Date.now(); }
          else if (Date.now() - stableAt > 1500) done();
        }
      }, 400);
      const timer = setTimeout(done, ms);
    });
  }
  // ---------- 一键全流程 ----------
  // 对照 SxzSolver 的 start() + runLoop()：一次开启后常驻，
  // 每 interval 读一次屏幕当前题，新题 → 自动解题 → 自动推送，全程不用再点。
  //
  //   读屏（当前题）→ 卷面里找对应题 → 没有答案就交给模型 → 对齐成字母 → 推送
  //
  // 与参考实现的差别：卷面靠 grab 的四层兜底补，答案键用 qid（跨考生稳定），
  // 对齐失败不硬推（屏幕选项与卷面对不上时明确拒答）。
  autoFlow({ interval = 1200, autoSolve = true, autoPush = true, onSolved } = {}) {
    this.flow.on = true;
    this.flow.autoSolve = autoSolve;
    this.flow.autoPush = autoPush;
    this.flow.interval = interval;
    this.flow.startedAt = this.flow.startedAt || Date.now();
    this._stopped = false;
    this.setState('running');
    const llmReady = !!(this.llmCfg && (this.llmCfg.apiKey || this.llmCfg.authStyle === 'none'));
    this.log('info', `全流程已开 · 每 ${interval}ms 读一次屏幕`
      + `｜自动解题 ${autoSolve ? (llmReady ? '开' : '开（但模型未配置 Key）') : '关'}`
      + `｜自动推送 ${autoPush ? (this.pushCfg ? '开' : '开（但没有推送渠道）') : '关'}`);

    let lastErrMsg = null;
    const tick = async () => {
      if (!this.flow.on || this._stopped) return;
      try {
        await this._flowTick({ onSolved });
        lastErrMsg = null;
        this.flow.lastTickAt = Date.now();   // 守护靠这个判断全流程是否卡死
        this.flow.tickFail = 0;
      } catch (e) {
        // 同一个错误只报一次，避免每 1.2 秒刷屏
        const msg = String(e.message).slice(0, 100);
        if (msg !== lastErrMsg) {
          lastErrMsg = msg;
          this.log('warn', `全流程本轮异常：${msg}`);
        }
        // 连续失败到阈值就自愈（多半是浏览器没了或页面跳走了）
        this.flow.tickFail = (this.flow.tickFail || 0) + 1;
        if (this.flow.tickFail >= 10 && this._wd) {
          this.flow.tickFail = 0;
          this.log('warn', '全流程连续 10 轮失败，触发自愈…');
          this._wd.fail = 99;   // 下一轮巡检立刻执行恢复
        }
      }
      if (this.flow.on && !this._stopped) this._timer = setTimeout(tick, this.flow.interval);
    };
    tick();
    return { ok: true };
  }

  async _flowTick({ onSolved } = {}) {
    // 1) 读当前题（屏幕）
    const cur = await currentQuestion({ port: this.port, hostMatch: this.hostMatch });
    const qid = cur?.qid != null ? String(cur.qid) : null;
    if (!qid) {
      // 没进答题页是常态（还在登录/还没进考场），只在首次和状态变化时提示一次
      if (this.flow.lastKey !== 'noexam') {
        this.flow.lastKey = 'noexam';
        this.log('info', '全流程等待中：还没读到答题页的当前题（登录并进入答题页后自动开始）');
      }
      return;
    }
    if (this.flow.lastKey === 'noexam') {
      this.flow.lastKey = null;
      this.log('ok', '已读到答题页，全流程开始工作');
    }

    // 2) 题库里找这道题；题库空或没有这题 → 顺手补一次卷（最多 20 秒一次）
    let q = this.paper.list().find((x) => String(x.qid) === qid) || null;
    if (!q) {
      const now = Date.now();
      if (!this.paper.size || !this.flow.lastPaperAt || now - this.flow.lastPaperAt > 20000) {
        this.flow.lastPaperAt = now;
        this.log('info', `第 ${qid} 题不在题库里（库 ${this.paper.size} 题），自动补卷…`);
        try { await this.grab({ timeoutMs: 8000 }); } catch {}
        q = this.paper.list().find((x) => String(x.qid) === qid) || null;
      }
      if (!q) {
        if (this.flow.lastKey !== `miss:${qid}`) {
          this.flow.lastKey = `miss:${qid}`;
          this.log('warn', `qid=${qid} 卷面里没有，跳过（题库 ${this.paper.size} 题）`);
        }
        return;
      }
    }

    // 3) 内容键：题干+选项。换了卷但题号相同也不会错配
    const key = `${qid}|${q.stem.slice(0, 40)}`;
    if (key === this.flow.lastKey) {
      // 同一题：如果已经有答案但还没推（比如上次推失败），补推一次
      if (this.flow.autoPush) await this._maybePush(q);
      return;
    }
    this.flow.lastKey = key;
    this.currentQid = qid;
    this.log('ok', `跟随到第 ${q.no} 题 · ${q.typeName}`);

    // 4) 没答案就自动解题
    if (!q.answer && this.flow.autoSolve) {
      const llmReady = !!(this.llmCfg && (this.llmCfg.apiKey || this.llmCfg.authStyle === 'none'));
      if (!llmReady) {
        this.log('warn', '模型未配置（设置里填服务商 + Key），只做对齐不解题');
      } else if (!this.flow.solving.has(qid)) {
        this.flow.solving.add(qid);
        this.log('info', `自动解题 第 ${q.no} 题…`);
        // 不阻塞主循环：解题在后台跑，出结果再推
        this._solveOne(q).then((a) => {
          this.flow.solving.delete(qid);
          if (!a) return;
          this.flow.solved++;
          this.emit('solved', { q, a });
          onSolved?.(q, a);
          this.log('ok', `第 ${q.no} 题 → ${a.keys.join('')}（${a.confidence}）`);
          if (this.flow.autoPush) this._maybePush({ ...q, answer: a.keys.join('') }).catch(() => {});
        }).catch((e) => {
          this.flow.solving.delete(qid);
          this.flow.failed++;
          this.log('error', `第 ${q.no} 题 解题失败：${String(e.message).slice(0, 100)}`);
        });
        return;   // 等解题回调里推
      }
    }

    // 5) 已有答案 → 对齐 + 推送
    if (this.flow.autoPush) await this._maybePush(q);
  }

  // 单题交给模型，答案写回题库 + 答题卡
  async _solveOne(q) {
    // 实操题（type 9）不是问答，走分诊而不是交模型
    if (Number(q.type) === 9) return this._triagePractical(q);
    const a = await askOne(this.llmCfg, q);
    const t = this.paper.map.get(q.qid);
    if (t) { t.answer = a.keys.join(''); t.confidence = a.confidence; t.analysis = a.analysis; }
    const saved = this.sheet[`qid:${q.qid}`] || {};
    this.sheet[`qid:${q.qid}`] = {
      answers: a.keys.map((k) => (q.options.find((o) => o.key === k) || {}).text || k),
      confidence: a.confidence,
      stem: q.stem.slice(0, 60),
      was_no: q.no,
    };
    void saved;
    this._persistSheet();
    this.emit('paper', this.paper);
    return a;
  }

  _persistSheet() {
    if (!this.sheetFile) return;
    try {
      mkdirSync(path.dirname(this.sheetFile), { recursive: true });
      writeFileSync(this.sheetFile, JSON.stringify(this.sheet, null, 2), 'utf8');
    } catch {}
  }

  // ---------- 实操题分诊 ----------
  // 下载附件 → 解包 → 拆出「题目要求」→ 逐条判定能否脚本自动做
  // 产出：本地留一份完整附件目录 + 推送分诊清单到手机
  // 返回结构与 askOne 兼容（keys 为空），让上层流程不用改
  async _triagePractical(q) {
    const url = q.attachment;
    if (!url) {
      this.log('warn', `实操题 qid=${q.qid} 没有附件`);
      return { keys: [], confidence: 'none', analysis: '无附件' };
    }
    // 阶段表：权重按耗时估，进度百分比按权重加权
    // notify 只在关键节点推送，避免 6 个阶段推 6 条刷屏
    this.startSteps([
      { key: 'download', label: '下载附件', weight: 5, notify: true },
      { key: 'unpack', label: '解包与解析结构', weight: 10 },
      { key: 'plan', label: '模型编译操作计划', weight: 25, notify: true },
      { key: 'exec', label: '执行操作写文件', weight: 35, notify: true },
      { key: 'check', label: '自检回读验证', weight: 15, notify: true },
      { key: 'push', label: '推送清单', weight: 10 },
    ], { notify: true, tag: { qid: q.qid } });
    this.stepStart('download', `qid=${q.qid}`);
    // 落盘目录：跟答题本同级的 practical/<qid>/；没有答题本就用系统临时目录
    const base = this.sheetFile
      ? path.dirname(this.sheetFile)
      : (process.env.TMPDIR || '/tmp');
    const outDir = path.join(base, 'practical', String(q.qid));
    const res = {
      keys: [], confidence: 'triage', analysis: null,
      triage: null, dir: null, materialXlsx: null,
    };
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(30000) });
      if (!r.ok) throw new Error(`附件 HTTP ${r.status}`);
      const buf = Buffer.from(await r.arrayBuffer());
      this.stepDone('download');

      this.stepStart('unpack');
      const triage = parseAttachment(buf);
      res.triage = triage;

      // 落盘：附件原包 + 解出来的每个文件，方便后续自动化/手工处理
      mkdirSync(outDir, { recursive: true });
      writeFileSync(path.join(outDir, 'attachment.zip'), buf);
      const { readZip } = await import('./zip.mjs');
      const z = readZip(buf);
      for (const e of z.entries) {
        if (e.isDir) continue;
        const safe = e.name.replace(/\\/g, '/').split('/').filter((s) => s && s !== '..').join('/');
        const full = path.join(outDir, safe);
        mkdirSync(path.dirname(full), { recursive: true });
        writeFileSync(full, z.read(e));
      }
      if (triage.requirementText) writeFileSync(path.join(outDir, '要求.txt'), triage.requirementText, 'utf8');
      res.dir = outDir;

      // 素材 xlsx 的路径单独记，自动化那步要用
      const mat = triage.materials.find((m) => m.kind === 'xlsx');
      if (mat) res.materialXlsx = path.join(outDir, mat.name);

      // 旧的关键词分诊只作降级参考（LLM 不可用时给个大概），
      // 真正准的是执行后的自检（res.check），别把它当结论
      res.analysis = `关键词分诊 ${triage.summary.auto}/${triage.summary.partial}/${triage.summary.manual}`;
      this.log('ok', `附件 ${triage.files.length} 个文件、要求 ${triage.requirementText.length} 字 → ${outDir}`);
      this.stepDone('unpack');

      // 有素材 xlsx + 有要求文本 + 有模型 → 编译操作计划并执行
      if (res.materialXlsx && triage.requirementText) {
        try {
          const { extractStruct, planOps, renderPlan } = await import('./planner.mjs');
          const struct = extractStruct(readFileSync(res.materialXlsx));
          this.stepStart('plan', `素材 ${struct.dims.length} 张表`);
          const plan = await planOps(this.llmCfg, { requirementText: triage.requirementText, struct });
          writeFileSync(path.join(outDir, 'plan.json'), JSON.stringify(plan, null, 2), 'utf8');
          res.plan = plan;
          this.stepDone('plan');
          this.log('ok', `计划 ${plan.ops.length} 个操作，${plan.unsupported.length} 项标记为做不了`);

          // 执行计划（python openpyxl）
          this.stepStart('exec', `${plan.ops.length} 个操作`);
          const toolsDir = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'tools');
          const { execFile } = await import('node:child_process');
          // 不给输出名：让执行器按计划里的 save_as 命名（题目要求「另存为 XXX.xlsx」，阅卷看文件名）
          const run = await new Promise((resolve) => {
            execFile('python3', ['-I', path.join(toolsDir, 'practical_run.py'), path.join(outDir, 'plan.json'), res.materialXlsx],
              { timeout: 120000 },
              (err, stdout, stderr) => resolve({ err, stdout, stderr }));
          });
          let execResult = null;
          try { execResult = JSON.parse(run.stdout); } catch {}
          if (execResult?.ok) {
            res.outXlsx = execResult.dst;
            this.log('ok', `自动完成 ${execResult.done.length} 项，失败 ${execResult.failed?.length || 0} 项 → ${execResult.dst}`);
            for (const f of (execResult.failed || []).slice(0, 5)) this.log('warn', `  失败项：${f}`);
          } else {
            this.log('warn', `执行失败：${(run.stderr || run.err?.message || '').slice(0, 120)}`);
          }
          res.execResult = execResult;
          this.stepDone('exec');

          // 自检：逐条核对题目要求是否落地
          if (execResult?.ok) {
            this.stepStart('check');
            const cr = await new Promise((resolve) => {
              execFile('python3', ['-I', path.join(toolsDir, 'practical_check.py'),
                execResult.dst, path.join(outDir, 'plan.json'), path.join(outDir, '要求.txt')],
              { timeout: 90000 },
              (err, stdout, stderr) => resolve({ err, stdout, stderr }));
            });
            let checkResult = null;
            try { checkResult = JSON.parse(cr.stdout); } catch {}
            if (checkResult?.ok) {
              res.check = checkResult;
              const s = checkResult.summary;
              // 两个口径分开说，避免「18 个操作怎么只过 13 条」的误读：
              // ops = 原子操作数，reqs = 题目要求条目数（一条要求可能拆成多个 op）
              this.log('ok', `${s.ops} 个操作落地 ${s.opsOk}/${s.ops}`
                + `｜题目 ${s.reqs} 条 → 通过 ${s.pass} 存疑 ${s.warn} 失败 ${s.fail} 未覆盖 ${s.uncovered}`);
              if (s.uncovered > 0) {
                const skip = checkResult.items.filter((it) => it.status === 'uncovered');
                // 引导语特征：不含编号（（1）/1.）、且不含动作动词
                const looksLikeIntro = (t) => {
                  const hasNum = /[（(]\d+[）)]|^\d+[.、]/.test(t);
                  const hasAction = /合并|填写|计算|设置|创建|排序|建立|另存|命名为|修饰|套用|输入/.test(t);
                  return !hasNum && !hasAction;
                };
                const realSkip = skip.filter((it) => !looksLikeIntro(it.req));
                this.log(realSkip.length ? 'warn' : 'info',
                  `未覆盖 ${skip.length} 条` + (realSkip.length
                    ? `，其中 ${realSkip.length} 条可能是真遗漏：${realSkip.map((x) => x.req.slice(0, 30)).join('；')}`
                    : '（都是引导语，不是任务）'));
              }
            } else {
              this.log('warn', `自检未产出：${(cr.stderr || cr.err?.message || '').slice(0, 100)}`);
            }
            this.stepDone('check');
          }

          // 推送：自动做了哪些 + 自检结果
          if (this.pushCfg) {
            const rd = renderPlan(q, plan);
            // 自检段落：把没通过的条目单独列出来，手机上一眼能看到要补什么
            if (res.check) {
              const bad = res.check.items.filter((it) => it.status === 'fail' || it.status === 'uncovered');
              const s = res.check.summary;
              rd.lines.push('');
              rd.lines.push(`【自检】${s.ops} 个操作 ${s.opsOk} 个落地`);
              rd.lines.push(`要求 ${s.reqs} 条：通过 ${s.pass}｜失败 ${s.fail}｜未覆盖 ${s.uncovered}`);
              for (const it of bad.slice(0, 6)) {
                const mark = it.status === 'fail' ? '❌' : '⬜';
                rd.lines.push(`${mark} ${it.req.slice(0, 70)}`);
                for (const c of it.checks.slice(0, 2)) {
                  if (!c.ok) rd.lines.push(`    ${c.detail.slice(0, 60)}`);
                }
              }
              if (bad.length > 6) rd.lines.push(`…还有 ${bad.length - 6} 条`);
            }
            this.stepStart('push', '推送到手机');
            const pr = await push(this.pushCfg, { title: rd.title, body: rd.lines.join('\n') });
            for (const x of pr) this.log(x.ok ? 'ok' : 'warn', `推送 → ${x.ch}: ${x.ok ? '成功' : x.reason}`);
            this.stepDone('push');
          }
        } catch (e) {
          this.log('warn', `计划编译失败：${String(e.message).slice(0, 120)}`);
        }
      }

      // 写进 sheet，重跑时不用再下载
      this.sheet[`qid:${q.qid}`] = {
        kind: 'practical',
        stem: q.stem,
        title: q.title,
        attachment: url,
        dir: outDir,
        summary: triage.summary,
        fullyAuto: canFullyAutomate(triage),
        plan: res.plan || null,
        outXlsx: res.outXlsx || null,
        items: triage.checkItems.map((x) => ({ level: x.level, line: x.line })),
      };
      this._persistSheet();
      return res;
    } catch (e) {
      this.log('error', `分诊失败：${String(e.message).slice(0, 120)}`);
      res.analysis = '分诊失败: ' + String(e.message).slice(0, 80);
      return res;
    } finally {
      // 进度收尾 + 日志落盘（每道实操题一份 run.log，含阶段时间线）
      const st = this.step;
      if (st?.on) this.stepFinish();
      // 等所有进度推送发完，否则主进程退出会把排队中的推送丢掉
      try { await this._pushQueue; } catch {}
      try {
        if (st?.marks?.length) {
          const lines = [
            `# 实操题 ${q.qid} 执行日志`,
            `试卷：${q.title || q.stem}`,
            `附件：${url}`,
            `开始：${new Date(st.startedAt).toISOString()}`,
            '',
            '## 阶段时间线',
            ...st.marks.map((m) => `${String(m.pct).padStart(3)}%  ${m.label}${m.detail ? ' — ' + m.detail : ''}`),
            '',
            '## 完整日志',
            ...this.logs.map((r) => `[${r.t}] ${r.level.padEnd(5)} ${r.msg}`),
          ];
          writeFileSync(path.join(outDir, 'run.log'), lines.join('\n'), 'utf8');
        }
      } catch {}
    }
  }

  // 对齐 + 推送（同一「题号+字母」只推一次）
  async _maybePush(q) {    if (!this.pushCfg) return;
    if (!q.answer) return;

    // 屏幕选项与卷面必须一致，对不上就拒答（铁律）
    const texts = String(q.answer).split('').map((k) => (q.options.find((o) => o.key === k) || {}).text || k);
    const m = matchOptions(texts, q.options);
    const adv = {
      hit: m.matched,
      keys: m.keys.length ? m.keys : String(q.answer).split(''),
      how: m.how,
      confidence: q.confidence || '中',
      warn: m.matched ? null : `屏幕选项与卷面只对上${m.keys.length}/${texts.length}`,
    };
    // 去重：按「qid + 答案」记账，不是只记上一次。
    // 翻回旧题时 lastPushedKey 早就变成别的题了，单键去重必然重推。
    const pushKey = `${q.qid}|${adv.keys.join('')}`;
    if (this.flow.pushedKeys.has(pushKey)) return;
    this.flow.pushedKeys.add(pushKey);

    this.lastAdvice = { no: q.no, q, adv };
    this.emit('advice', this.lastAdvice);

    const r = renderAdvice(q.no, q, adv);
    try {
      const res = await push(this.pushCfg, { title: r.title, body: r.lines.join('\n') });
      const okAny = res.some((x) => x.ok);
      if (okAny) this.flow.pushed++;
      for (const x of res) this.log(x.ok ? 'ok' : 'warn', `推送 第${q.no}题 → ${x.ch}: ${x.ok ? '成功' : (x.reason || x.status)}`);
      if (!okAny) this.flow.pushedKeys.delete(pushKey);   // 全失败，允许下次重试
    } catch (e) {
      this.flow.pushedKeys.delete(pushKey);
      this.log('warn', `推送异常：${String(e.message).slice(0, 80)}`);
    }
  }

  stopFlow() {
    this.flow.on = false;
    clearTimeout(this._timer);
    this._timer = null;
    this.log('info', `全流程已停 · 解题 ${this.flow.solved} 成功 / ${this.flow.failed} 失败 · 推送 ${this.flow.pushed} 条`);
  }

  // 跟随当前题：qid 变化时对齐答题卡并可选推送（旧接口，保留兼容）
  watch({ interval = 1200, autoPush = true } = {}) {
    return this.autoFlow({ interval, autoSolve: false, autoPush });
  }

  // DOM 补一题（接口取不到时的兜底）
  async domOnce() {
    const d = await readDomQuestion({ port: this.port, hostMatch: this.hostMatch });
    if (!d) { this.log('warn', 'DOM 里没有题目区'); return null; }
    const q = normalizeQuestion({
      id: d.qid,
      question_type: 1,
      describe: d.stem,
      answer: (d.options || []).map((t, i) => ({ id: i, title: t })),
    }, {}, this.paper.size + 1);
    if (q) { this.paper.add(q); this.emit('paper', this.paper); this.log('ok', `DOM 兜底补 1 题 qid=${q.qid}`); }
    return q;
  }

  stop() {
    this._stopped = true;
    this.flow.on = false;
    clearTimeout(this._timer);
    this._timer = null;
    try { this._mirror?.stop(); } catch {}
    this.setState('stopped');
    this.log('info', this.flow.startedAt
      ? `已停止 · 全流程共解题 ${this.flow.solved} 题、推送 ${this.flow.pushed} 条、失败 ${this.flow.failed}`
      : '已停止');
  }
}
