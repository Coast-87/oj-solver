// test/e2e.mjs —— 端到端：假 CDP 端点 → pull → 对齐 → 导出
import { startMock } from './mock-cdp.mjs';
import { pullByCDP } from '../core/paper.mjs';
import { advise, renderAdvice } from '../core/sheet.mjs';
import { exportAll } from '../core/export.mjs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const ok = (n, c, extra = '') => console.log(`  ${c ? '\x1b[32mok\x1b[0m  ' : '\x1b[31mFAIL\x1b[0m'} ${n} ${c ? '' : extra}`);
let pass = 0, fail = 0;
const t = (n, c, e = '') => { c ? pass++ : fail++; ok(n, c, e); };

const mock = await startMock(0);
console.log(`mock 端点 127.0.0.1:${mock.port}\n`);

const logs = [];
const { paper, error } = await pullByCDP({ port: mock.port, sleepMs: 0, onLog: (l, m) => logs.push(`[${l}] ${m}`) });

t('pull 无错误', !error, JSON.stringify(error));
t('题量 4', paper.size === 4, String(paper.size));
t('总分 40', paper.totalScore() === 40, String(paper.totalScore()));
t('试卷标题', paper.meta.title === 'Mock 试卷 · 端到端', paper.meta.title);
t('考场开关收下', paper.meta.switches?.is_jump === 1, JSON.stringify(paper.meta.switches));

const list = paper.list();
const q1 = list[0];
t('第1题 单选', q1.typeName === '单选题' && q1.options.length === 3, JSON.stringify({ t: q1.typeName, n: q1.options.length }));
t('题干去 HTML', q1.stem === '以下哪个状态码表示资源不存在？', JSON.stringify(q1.stem));
t('选项字母 A/B/C', q1.options.map((o) => o.key).join('') === 'ABC');
t('选项提交值保留', q1.options[1].value === 12, String(q1.options[1].value));

const q3 = list.find((x) => x.qid === 103);
t('编程题识别', q3.typeName === '编程题');
t('编程题 oj_id', q3.programming?.oj_id === 8801);
t('编程题样例换行保留', q3.programming.sample_1 === '3\n6', JSON.stringify(q3.programming.sample_1));
t('编程题提示', q3.programming.prompt.includes('long long'));

const q4 = list.find((x) => x.qid === 104);
t('填空题 blanks', q4.blanks[0] === 'SYN', JSON.stringify(q4.blanks));

// 对齐
const sheet = {
  1: { answers: ['404 资源不存在'], confidence: '高' },
  2: { answers: ['MySQL', 'PostgreSQL'], confidence: '中' },
  4: { answers: ['SYN'], confidence: '低' },
};
const a1 = advise(sheet, 1, q1);
t('对齐 #1 → B', a1.hit && a1.keys.join('') === 'B', JSON.stringify(a1));
const a2 = advise(sheet, 2, list[1]);
t('多选对齐 → AC', a2.hit && a2.keys.join('') === 'AC', JSON.stringify(a2));
const a3 = advise(sheet, 99, q1);
t('缺题时明确报缺', !a3.hit && a3.reason.includes('没有这一题'));

const r = renderAdvice(1, q1, a1);
t('渲染标题', r.title === '第1题 → B', r.title);

// 导出
const dir = mkdtempSync(path.join(tmpdir(), 'oj-e2e-'));
const done = exportAll(paper, dir, ['json', 'md', 'csv']);
t('三种格式', done.every((d) => d.ok), JSON.stringify(done.filter((d) => !d.ok)));

const { readFileSync } = await import('node:fs');
const md = readFileSync(path.join(dir, '题库.md'), 'utf8');
t('md 含题型分组', md.includes('## 单选题') && md.includes('## 编程题'));
t('md 含编程样例', md.includes('5050'));
const csv = readFileSync(path.join(dir, '题库.csv'), 'utf8');
t('csv 行数 5', csv.trim().split('\n').length === 5, String(csv.trim().split('\n').length));
t('csv 选项列', csv.split('\n')[0].includes('选项A,选项B,选项C'));

console.log(`\n导出目录 ${dir}`);
await mock.close();
console.log(`\n${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
