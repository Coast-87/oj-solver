// test/llm-provider-test.mjs —— 服务商预设 / 拉模型 / 测试连接 / 作答链路（本地假端点，离线）
import http from 'node:http';
import { PROVIDERS, findProvider, guessProvider, DEFAULT_PROVIDER_ID, AUTH_STYLES } from '../core/providers.mjs';
import { loadLlmConfig, listModels, testConnection, askOne, solveAll, extractPath, applyAuth } from '../core/llm.mjs';

let pass = 0, fail = 0;
const t = (n, c, e = '') => { c ? pass++ : fail++; console.log(`  ${c ? '\x1b[32mok\x1b[0m  ' : '\x1b[31mFAIL\x1b[0m'} ${n} ${c ? '' : e}`); };

// ---------- 预设表 ----------
t('预设数量 8', PROVIDERS.length === 8, String(PROVIDERS.length));
t('默认服务商存在', !!findProvider(DEFAULT_PROVIDER_ID));
t('每个预设字段完整', PROVIDERS.every((p) => p.id && p.name && p.path && p.authStyle && p.keyHint !== undefined));
t('鉴权方式 4 种', AUTH_STYLES.length === 4, JSON.stringify(AUTH_STYLES.map((a) => a.id)));
t('ollama 免密钥', findProvider('ollama')?.needsKey === false);
t('custom 地址留空', findProvider('custom')?.baseUrl === '');
t('按 baseUrl 反推 deepseek', guessProvider('https://api.deepseek.com/v1')?.id === 'deepseek');
t('按 baseUrl 反推 openai', guessProvider('https://api.openai.com/v1')?.id === 'openai');
t('未知 baseUrl 反推为空', guessProvider('https://unknown.example/v1') === null);

// ---------- 响应路径解析 ----------
t('响应路径 choices[0]', extractPath({ choices: [{ message: { content: 'hi' } }] }, 'choices[0].message.content') === 'hi');
t('响应路径点号下标', extractPath({ choices: [{ message: { content: 'hi' } }] }, 'choices.0.message.content') === 'hi');
t('响应路径 data.result.text', extractPath({ data: { result: { text: 'x' } } }, 'data.result.text') === 'x');
t('响应路径越界返回 null', extractPath({ choices: [] }, 'choices[0].message.content') === null);

// ---------- 鉴权方式 ----------
const cfgB = { apiKey: 'K1', authStyle: 'bearer', extraHeaders: {} };
t('bearer 放 Authorization', (() => { const r = applyAuth({}, 'http://x/y', cfgB); return r.headers.Authorization === 'Bearer K1' && r.url === 'http://x/y'; })());
const cfgH = { apiKey: 'K2', authStyle: 'header', authHeaderName: 'x-api-key', extraHeaders: {} };
t('header 放自定义头', (() => { const r = applyAuth({}, 'http://x/y', cfgH); return r.headers['x-api-key'] === 'K2'; })());
const cfgQ = { apiKey: 'K3', authStyle: 'query', extraHeaders: {} };
t('query 拼到 URL', (() => { const r = applyAuth({}, 'http://x/y', cfgQ); return r.url === 'http://x/y?key=K3'; })());
const cfgN = { apiKey: '', authStyle: 'none', extraHeaders: {} };
t('none 不加鉴权', (() => { const r = applyAuth({}, 'http://x/y', cfgN); return !r.headers.Authorization && r.url === 'http://x/y'; })());
const cfgX = { apiKey: 'K4', authStyle: 'bearer', extraHeaders: { 'X-Trace': 'abc' } };
t('额外头透传', applyAuth({}, 'http://x/y', cfgX).headers['X-Trace'] === 'abc');

// ---------- 假端点 ----------
const seen = [];
const srv = http.createServer((req, res) => {
  let b = '';
  req.on('data', (c) => { b += c; });
  req.on('end', () => {
    const auth = req.headers.authorization || req.headers['x-api-key'] || '';
    seen.push({ url: req.url, auth, body: (() => { try { return JSON.parse(b); } catch { return null; } })() });
    if (req.url.startsWith('/v1/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ data: [{ id: 'm-b' }, { id: 'm-a' }] }));
    }
    if (req.url === '/v1/chat/completions') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ choices: [{ message: { content: '{"answer":["A"],"confidence":"high","analysis":"ok"}' } }] }));
    }
    if (req.url === '/bad/models') {
      res.writeHead(401); return res.end('{"error":"bad key"}');
    }
    if (req.url === '/bad/chat/completions') {
      res.writeHead(401); return res.end('{"error":"bad key"}');
    }
    if (req.url === '/slow/chat/completions') { setTimeout(() => { res.writeHead(200); res.end('{}'); }, 3000); return; }
    res.writeHead(404); res.end('{}');
  });
});
const port = await new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
const base = `http://127.0.0.1:${port}/v1`;

const cfg = { ...loadLlmConfig(null), baseUrl: base, apiKey: 'TESTKEY', authStyle: 'bearer', model: 'm-a', extraHeaders: {}, rps: 100 };

// 拉模型
const models = await listModels(cfg);
t('拉模型返回排序结果', models.length === 2 && models[0] === 'm-a', JSON.stringify(models));
t('拉模型走到 /models 且带 Bearer', seen.some((s) => s.url === '/v1/models' && s.auth === 'Bearer TESTKEY'), JSON.stringify(seen[0]));

// 测试连接
const tc = await testConnection(cfg);
t('测试连接成功', tc.ok === true);
t('测试连接解析出答案', tc.parsed === true);
t('测试连接有延迟数据', typeof tc.latencyMs === 'number' && tc.latencyMs >= 0);
t('测试连接回显模型名', tc.model === 'm-a', tc.model);

// 单题作答
const q = { qid: 1, no: 1, typeName: '单选题', stem: '1+1=?', options: [{ key: 'A', text: '2' }, { key: 'B', text: '3' }], blanks: [], programming: null };
const a = await askOne(cfg, q);
t('作答拿到 A', a.keys.join('') === 'A', JSON.stringify(a.keys));
t('作答置信度 high', a.confidence === 'high');
t('请求体带 response_format', seen.some((s) => s.body?.response_format?.type === 'json_object'));

// 关闭 JSON 模式
await testConnection({ ...cfg, jsonMode: false });
const lastReq = seen[seen.length - 1];
t('关闭 jsonMode 后不带 response_format', lastReq.body?.response_format === undefined, JSON.stringify(lastReq.body));

// 坏 key：直接失败，不无限重试
let err = null;
try { await listModels({ ...cfg, baseUrl: `http://127.0.0.1:${port}/bad` }); } catch (e) { err = e; }
t('bad key 抛错并带 401', !!err && /401/.test(err.message), err?.message);

let err2 = null;
try { await askOne({ ...cfg, baseUrl: `http://127.0.0.1:${port}/bad`, retries: 3 }, q); } catch (e) { err2 = e; }
t('401 不重试（只请求一次）', !!err2 && seen.filter((s) => s.url === '/bad/chat/completions').length === 1,
  String(seen.filter((s) => s.url === '/bad/chat/completions').length));

// 批量：并发 + 单题失败隔离
seen.length = 0;
const qs = Array.from({ length: 5 }, (_, i) => ({ ...q, qid: i + 1, no: i + 1 }));
const res = await solveAll({ ...cfg, concurrency: 2 }, qs, { onLog: () => {} });
t('批量 5 题全成功', res.size === 5, String(res.size));
t('并发最后合并可用', [...res.values()].every((x) => x.keys.join('') === 'A'));

// 未配置 key 时报错
let err3 = null;
try { await askOne({ ...cfg, apiKey: '', authStyle: 'bearer' }, q); } catch (e) { err3 = e; }
t('无 key 时明确报错', !!err3 && /apiKey/.test(err3.message), err3?.message);

// none 鉴权不需要 key
const a2 = await askOne({ ...cfg, apiKey: '', authStyle: 'none' }, q);
t('none 鉴权无 key 也能作答', a2.keys.join('') === 'A');

srv.close();
console.log(`\n${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
