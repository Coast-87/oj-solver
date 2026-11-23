// core/push.mjs —— 答案推送：Bark / 企业微信 / 飞书 / 自定义 webhook / 自建 relay
// 五个渠道并列，配了哪个发哪个，互不影响
import { readFileSync, existsSync } from 'node:fs';

export function loadPushConfig(file) {
  const env = process.env;
  let cfg = {};
  if (file && existsSync(file)) {
    try { cfg = JSON.parse(readFileSync(file, 'utf8')); } catch {}
  }
  const relay = cfg.relay
    || (env.PUSH_RELAY ? { url: env.PUSH_RELAY, token: env.PUSH_RELAY_TOKEN || '' } : null);
  return {
    bark: cfg.bark || (env.BARK_KEY ? { key: env.BARK_KEY, server: env.BARK_SERVER || 'https://api.day.app' } : null),
    wecom: cfg.wecom || env.WECOM_WEBHOOK || null,
    feishu: cfg.feishu || env.FEISHU_WEBHOOK || null,
    webhook: cfg.webhook || env.PUSH_WEBHOOK || null,
    relay: relay && relay.url ? relay : null,
    group: cfg.group || 'OJ',
    sound: cfg.sound === undefined ? 'minuet' : cfg.sound,
    tag: cfg.tag || null,
  };
}

async function post(url, body, headers = {}) {
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10000),
  });
  const t = await r.text();
  return { ok: r.ok, status: r.status, body: t.slice(0, 200) };
}

export async function push(cfg, { title, body, tag }) {
  const out = [];
  if (cfg.bark?.key) {
    const server = (cfg.bark.server || 'https://api.day.app').replace(/\/$/, '');
    const payload = { title, body, group: cfg.group, level: 'timeSensitive' };
    if (cfg.sound) payload.sound = cfg.sound;
    try {
      const r = await post(`${server}/push`, { ...payload, device_key: cfg.bark.key });
      out.push({ ch: 'bark', ...r });
    } catch (e) { out.push({ ch: 'bark', ok: false, reason: e.message }); }
  }
  if (cfg.wecom) {
    try {
      const r = await post(cfg.wecom, { msgtype: 'text', text: { content: `${title}\n${body}` } });
      out.push({ ch: 'wecom', ...r });
    } catch (e) { out.push({ ch: 'wecom', ok: false, reason: e.message }); }
  }
  if (cfg.feishu) {
    try {
      const r = await post(cfg.feishu, { msg_type: 'text', content: { text: `${title}\n${body}` } });
      out.push({ ch: 'feishu', ...r });
    } catch (e) { out.push({ ch: 'feishu', ok: false, reason: e.message }); }
  }
  if (cfg.webhook) {
    try {
      const r = await post(cfg.webhook, { title, body });
      out.push({ ch: 'webhook', ...r });
    } catch (e) { out.push({ ch: 'webhook', ok: false, reason: e.message }); }
  }
  if (cfg.relay?.url) {
    try {
      const r = await post(cfg.relay.url, {
        title, body,
        tag: tag || cfg.tag || undefined,
        at: Date.now(),
      }, cfg.relay.token ? { Authorization: `Bearer ${cfg.relay.token}` } : {});
      out.push({ ch: 'relay', ...r });
    } catch (e) { out.push({ ch: 'relay', ok: false, reason: e.message }); }
  }
  return out;
}
