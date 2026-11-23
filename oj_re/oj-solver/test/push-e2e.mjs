// test/push-e2e.mjs —— 起本地接收端，验证四种渠道的请求真的发出且格式正确
import http from 'node:http';
import { push } from '../core/push.mjs';

const got = [];
const server = http.createServer((req, res) => {
  let b = '';
  req.on('data', (c) => { b += c; });
  req.on('end', () => {
    let j = null;
    try { j = JSON.parse(b); } catch {}
    got.push({ path: req.url, method: req.method, body: j, auth: req.headers.authorization || null, raw: b.slice(0, 300) });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ code: 200, msg: 'ok' }));
  });
});

const port = await new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
const base = `http://127.0.0.1:${port}`;

const cfg = {
  bark: { key: 'DEMOKEY123', server: base },
  wecom: `${base}/wecom`,
  feishu: `${base}/feishu`,
  webhook: `${base}/custom`,
  relay: { url: `${base}/relay`, token: 'RTOKEN42' },
  group: 'OJ',
  sound: 'minuet',
};

const r = await push(cfg, { title: '第17题 → C', body: '选择：C\nC. 无监督学习\n置信 高', tag: 'q17' });

let pass = 0, fail = 0;
const t = (n, c, e = '') => { c ? pass++ : fail++; console.log(`  ${c ? '\x1b[32mok\x1b[0m  ' : '\x1b[31mFAIL\x1b[0m'} ${n} ${c ? '' : e}`); };

t('五个渠道全部成功', r.length === 5 && r.every((x) => x.ok), JSON.stringify(r));
t('接收端收到 5 个请求', got.length === 5, String(got.length));

const bark = got.find((g) => g.path === '/push');
t('bark 打到 /push', !!bark);
t('bark 带 device_key', bark?.body?.device_key === 'DEMOKEY123', JSON.stringify(bark?.body));
t('bark 带标题', bark?.body?.title === '第17题 → C');
t('bark 带正文', String(bark?.body?.body || '').includes('无监督学习'));
t('bark 带 group', bark?.body?.group === 'OJ');
t('bark timeSensitive', bark?.body?.level === 'timeSensitive');

const wecom = got.find((g) => g.path === '/wecom');
t('企微 msgtype=text', wecom?.body?.msgtype === 'text', JSON.stringify(wecom?.body));
t('企微正文含标题', String(wecom?.body?.text?.content || '').startsWith('第17题 → C'));

const feishu = got.find((g) => g.path === '/feishu');
t('飞书 msg_type=text', feishu?.body?.msg_type === 'text', JSON.stringify(feishu?.body));
t('飞书正文含标题', String(feishu?.body?.content?.text || '').includes('第17题 → C'));

const custom = got.find((g) => g.path === '/custom');
t('自定义 webhook 透传 title/body', custom?.body?.title === '第17题 → C' && !!custom?.body?.body);

const relay = got.find((g) => g.path === '/relay');
t('relay 收到请求', !!relay, JSON.stringify(got.map((g) => g.path)));
t('relay 带 Bearer', relay?.auth === 'Bearer RTOKEN42', String(relay?.auth));
t('relay 带 title/body/tag', relay?.body?.title === '第17题 → C' && !!relay?.body?.body && relay?.body?.tag === 'q17', JSON.stringify(relay?.body));
t('relay 带时间戳', typeof relay?.body?.at === 'number');

// relay 不带 token 也能发
got.length = 0;
const rNoTok = await push({ relay: { url: `${base}/relay` } }, { title: 't', body: 'b' });
t('relay 无 token 可发', rNoTok.length === 1 && rNoTok[0].ok, JSON.stringify(rNoTok));
t('无 token 时不留 Authorization', got[0]?.auth === null || got[0]?.auth === undefined, String(got[0]?.auth));

// 只配一个渠道时不报错
got.length = 0;
const r2 = await push({ bark: { key: 'K', server: base } }, { title: 't', body: 'b' });
t('只配 bark 也能推', r2.length === 1 && r2[0].ok);
t('只配 bark 只发 1 个请求', got.length === 1);

// 全空配置：不报错、不发送
const r3 = await push({}, { title: 't', body: 'b' });
t('空配置返回空数组', Array.isArray(r3) && r3.length === 0);

// 服务端 500：标记失败但不抛
server.close();
const r4 = await push({ bark: { key: 'K', server: base } }, { title: 't', body: 'b' }).catch((e) => ({ threw: e.message }));
t('对方挂掉时不抛异常', !r4.threw && Array.isArray(r4) && r4[0].ok === false, JSON.stringify(r4));

console.log(`\n${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
