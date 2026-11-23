// test/docx-test.mjs —— 验证 docx 导出真能产出文件（补 e2e 里没覆盖的那条）
import { Paper, normalizeQuestion } from '../core/paper.mjs';
import { exportAll, toDocx } from '../core/export.mjs';
import { mkdtempSync, statSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

let pass = 0, fail = 0;
const t = (n, c, e = '') => { c ? pass++ : fail++; console.log(`  ${c ? '\x1b[32mok\x1b[0m  ' : '\x1b[31mFAIL\x1b[0m'} ${n} ${c ? '' : e}`); };

const p = new Paper({ title: 'docx 导出自测', paperId: 999 });
p.setCard([{ qid: 1, score: 5 }, { qid: 2, score: 10 }, { qid: 3, score: 20 }]);

const q1 = normalizeQuestion({
  id: 1, question_type: 1, describe: '<p>404 表示什么？</p>',
  answer: [{ id: 11, title: '200 成功' }, { id: 12, title: '资源不存在' }, { id: 13, title: '500 错误' }],
}, { qid: 1, score: 5 }, 1);
q1.answer = 'B'; q1.confidence = '高'; q1.analysis = '404 是 Not Found';

const q2 = normalizeQuestion({
  id: 2, question_type: 2, describe: '<p>属于关系型数据库的有？</p>',
  answer: [{ id: 21, title: 'MySQL' }, { id: 22, title: 'Redis' }, { id: 23, title: 'PostgreSQL' }],
}, { qid: 2, score: 10 }, 2);
q2.answer = 'AC'; q2.confidence = '中';

const q3 = normalizeQuestion({
  id: 3, question_type: 4, oj_id: 7788, describe: '求 1..n 的和',
  answer: [], programming: { input_format: 'n', output_format: 'sum', sample_1: '3\n6', single_time: 1000, single_memory: 256 },
}, { qid: 3, score: 20 }, 3);

p.add(q1); p.add(q2); p.add(q3);

const dir = mkdtempSync(path.join(tmpdir(), 'oj-docx-'));

// 1. 直接调 toDocx，看脚本是否找得到
const r = toDocx(p, path.join(dir, '题库.docx'));
t('docx 脚本存在且执行成功', r.ok === true, JSON.stringify(r));

// 2. 文件真实存在且是 zip（docx = zip）
const f = path.join(dir, '题库.docx');
let buf = null;
try { buf = readFileSync(f); } catch {}
t('docx 文件已生成', !!buf && buf.length > 2000, buf ? buf.length + 'B' : '没有文件');
t('docx 是 zip 容器', !!buf && buf[0] === 0x50 && buf[1] === 0x4b, buf ? buf.slice(0, 4).toString('hex') : '');

// 3. 里面要有 document.xml 且含题目文字
if (buf) {
  // 手解 zip：找 local file headers
  const names = [];
  for (let i = 0; i < buf.length - 4; i++) {
    if (buf[i] === 0x50 && buf[i + 1] === 0x4b && buf[i + 2] === 0x03 && buf[i + 3] === 0x04) {
      const nameLen = buf.readUInt16LE(i + 26);
      const n = buf.slice(i + 30, i + 30 + nameLen).toString('utf8');
      if (n && !names.includes(n)) names.push(n);
    }
  }
  t('含 word/document.xml', names.includes('word/document.xml'), JSON.stringify(names.slice(0, 8)));
  t('含 [Content_Types].xml', names.includes('[Content_Types].xml'));
}

// 4. 走 exportAll 的 docx 分支
const done = exportAll(p, dir, ['json', 'md', 'csv', 'docx'], '全格式');
const docxPart = done.find((d) => d.fmt === 'docx');
t('exportAll 的 docx 分支成功', docxPart?.ok === true, JSON.stringify(docxPart));
for (const x of done) t(`  ${x.fmt} 产出`, x.ok === true, JSON.stringify(x));

// 5. 中间 json 里字段映射对不对（py 吃 type / isRight）
const mid = JSON.parse(readFileSync(path.join(dir, '全格式.src.json'), 'utf8'));
const m0 = mid.questions[0];
t('type 传的是中文题型', m0.type === '单选题', m0.type);
t('options 带 isRight', m0.options?.[1]?.isRight === true && m0.options?.[0]?.isRight === false, JSON.stringify(m0.options.map((o) => [o.key, o.isRight])));
t('多选两个 isRight', mid.questions[1].options.filter((o) => o.isRight).map((o) => o.key).join('') === 'AC');

console.log(`\n产物目录 ${dir}`);
console.log(`\n${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
