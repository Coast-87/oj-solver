// core/engine.mjs —— 状态机 + 编排（CLI 与 Web UI 共用）
import { EventEmitter } from 'node:events';
import { Paper, API, pullByCDP, mirrorByCDP, readDomQuestion, currentQuestion, normalizeQuestion } from './paper.mjs';
import { loadSheet, advise, renderAdvice } from './sheet.mjs';
import { push } from './push.mjs';
import { sleep } from './platform.mjs';

export class Engine extends EventEmitter {
  constructor(opts = {}) {
    super();
    this.opts = opts;
    this.port = opts.port || 9222;
    this.hostMatch = opts.hostMatch || [];      // 指定优先匹配的域名片段，空则全自动
    this.api = opts.api || API;                // 接口路径，换系统时覆盖
    this.state = 'idle'; // idle | waiting | running | error | stopped
    this.paper = new Paper();
    this.sheet = {};
    this.sheetFile = opts.sheetFile || null;
    this.pushCfg = opts.pushCfg || null;
    this.logs = [];
    this.currentQid = null;
    this.lastAdvice = null;
    this._mirror = null;
    this._timer = null;
    this._stopped = false;
  }

  log(level, msg) {
    const rec = { t: new Date().toTimeString().slice(0, 8), level, msg };
    this.logs.push(rec);
    if (this.logs.length > 500) this.logs.shift();
    this.emit('log', rec);
    if (this.opts?.quiet !== true) {
      const tag = { info: '·', ok: '+', warn: '!', error: 'x' }[level] || '·';
      console.log(`[${rec.t}] ${tag} ${msg}`);
    }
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

  // 跟随当前题：qid 变化时对齐答题卡并可选推送
  watch({ interval = 1200, autoPush = true } = {}) {
    this.log('info', `跟随模式：每 ${interval}ms 读一次当前题`);
    const tick = async () => {
      if (this._stopped) return;
      try {
        const cur = await currentQuestion({ port: this.port, hostMatch: this.hostMatch });
        const qid = cur?.qid != null ? String(cur.qid) : null;
        if (qid && qid !== this.currentQid) {
          this.currentQid = qid;
          const list = this.paper.list();
          const q = list.find((x) => String(x.qid) === qid);
          if (!q) {
            this.log('warn', `当前题 qid=${qid} 还不在题库里（题库 ${list.length} 题）`);
          } else {
            const adv = advise(this.sheet, q.no, q);
            this.lastAdvice = { no: q.no, q, adv };
            this.emit('advice', this.lastAdvice);
            if (adv.hit) this.log('ok', `第${q.no}题 → ${adv.keys.join('')} (${adv.how}${adv.via ? ', ' + adv.via : ''})`);
            if (adv.warn) this.log('warn', `第${q.no}题 ${adv.warn}`);
            else this.log('warn', `第${q.no}题 未对齐: ${adv.reason || ''}`);
            if (autoPush && this.pushCfg) {
              const r = renderAdvice(q.no, q, adv);
              const res = await push(this.pushCfg, { title: r.title, body: r.lines.join('\n') });
              for (const x of res) this.log(x.ok ? 'ok' : 'warn', `推送 ${x.ch}: ${x.ok ? '成功' : (x.reason || x.status)}`);
            }
          }
        }
      } catch (e) {
        this.log('warn', `读当前题失败: ${e.message.slice(0, 100)}`);
      }
      this._timer = setTimeout(tick, interval);
    };
    tick();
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
    clearTimeout(this._timer);
    try { this._mirror?.stop(); } catch {}
    this.setState('stopped');
    this.log('info', '已停止');
  }
}
