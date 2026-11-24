// test/order-test.mjs —— 不同用户题目顺序不同时，答题卡必须按 qid 对齐而不是题号
import { Paper, normalizeQuestion } from '../core/paper.mjs';
import { advise, lookupEntry } from '../core/sheet.mjs';

let pass = 0, fail = 0;
const t = (n, c, e = '') => { c ? pass++ : fail++; console.log(`  ${c ? '\x1b[32mok\x1b[0m  ' : '\x1b[31mFAIL\x1b[0m'} ${n} ${c ? '' : e}`); };

// 同一套三道题
const Q = {
  101: { id: 101, question_type: 1, describe: '题一：哪一个是甲类', answer: [{ id: 11, title: '甲' }, { id: 12, title: '乙' }] },
  102: { id: 102, question_type: 1, describe: '题二：哪一个是丙类', answer: [{ id: 21, title: '丙' }, { id: 22, title: '丁' }] },
  103: { id: 103, question_type: 1, describe: '题三：哪一个是戊类', answer: [{ id: 31, title: '戊' }, { id: 32, title: '己' }] },
};

function buildPaper(order, who) {
  const p = new Paper({ title: `用户${who}` });
  p.setCard(order.map((qid) => ({ qid, score: 5 })));
  for (const qid of order) p.add(normalizeQuestion(Q[qid], { qid, score: 5 }));
  return p;
}

// 两个用户拿到同样的题，但顺序不同
const A = buildPaper([101, 102, 103], 'A');
const B = buildPaper([103, 101, 102], 'B');

const la = A.list(), lb = B.list();
t('A 的第1题是 qid=101', la[0].qid === 101, String(la[0].qid));
t('B 的第1题是 qid=103（顺序不同）', lb[0].qid === 103, String(lb[0].qid));

// 共享一份按 qid 记的答题卡
const sheet = {
  'qid:101': { answers: ['乙'], confidence: '高' },
  'qid:102': { answers: ['丁'], confidence: '高' },
  'qid:103': { answers: ['戊'], confidence: '高' },
};

const a1 = advise(sheet, la[0].no, la[0]);
t('A 第1题（qid=101）→ B 乙', a1.hit && a1.keys.join('') === 'B', JSON.stringify({ keys: a1.keys, via: a1.via }));
t('A 命中走 qid 键', a1.via === 'qid:101', String(a1.via));

const b1 = advise(sheet, lb[0].no, lb[0]);
t('B 第1题（qid=103）→ A 戊', b1.hit && b1.keys.join('') === 'A', JSON.stringify({ keys: b1.keys, via: b1.via }));
t('B 命中走 qid 键', b1.via === 'qid:103', String(b1.via));

t('同一个「第1题」在两个用户下答案不同', a1.keys.join('') !== b1.keys.join(''), `${a1.keys} vs ${b1.keys}`);

// 全场逐题校验：A、B 都能对到自己的答案
const expect = { 101: 'B', 102: 'B', 103: 'A' };
let okA = 0, okB = 0;
for (const q of la) { const r = advise(sheet, q.no, q); if (r.hit && r.keys.join('') === expect[q.qid]) okA++; }
for (const q of lb) { const r = advise(sheet, q.no, q); if (r.hit && r.keys.join('') === expect[q.qid]) okB++; }
t('A 全对 3/3', okA === 3, String(okA));
t('B 全对 3/3', okB === 3, String(okB));

// 老格式（题号键）在顺序不同时会错位，必须检出并告警
const legacy = { '1': { answers: ['乙'], stem: '题一：哪一个是甲类' } };
const bLegacy = advise(legacy, lb[0].no, lb[0]);
t('老格式在 B 的第1题对不上', !bLegacy.hit, JSON.stringify({ keys: bLegacy.keys, how: bLegacy.how }));
t('老格式给出顺序告警', !!bLegacy.warn && /顺序|不符/.test(bLegacy.warn), String(bLegacy.warn));
t('老格式命中键是题号', bLegacy.via === '1', String(bLegacy.via));

// A 用老格式（顺序相同）应该正常命中，且不告警
const aLegacy = advise(legacy, la[0].no, la[0]);
t('老格式在 A（顺序相同）能对上', aLegacy.hit && aLegacy.keys.join('') === 'B', JSON.stringify(aLegacy.keys));
t('顺序相同不误报告警', !aLegacy.warn, String(aLegacy.warn));

// qid 和题号撞号：qid: 前缀优先
const collide = { 'qid:1': { answers: ['戊'] }, '1': { answers: ['乙'] } };
const fake = { qid: 1, no: 1, stem: '随便', options: [{ key: 'A', text: '戊' }, { key: 'B', text: '乙' }], typeName: '单选题' };
const c1 = advise(collide, 1, fake);
t('qid: 前缀优先于裸数字键', c1.via === 'qid:1' && c1.keys.join('') === 'A', JSON.stringify({ via: c1.via, keys: c1.keys }));

// lookupEntry 三级顺序
const e1 = lookupEntry({ 'qid:9': { answers: ['x'] } }, 3, { qid: 9 });
t('lookup 优先 qid: 写法', e1.via === 'qid:9');
const e2 = lookupEntry({ '9': { answers: ['x'] } }, 3, { qid: 9 });
t('lookup 次选纯 qid', e2.via === '9');
const e3 = lookupEntry({ '3': { answers: ['x'] } }, 3, { qid: 9 });
t('lookup 兜底题号', e3.via === '3');
const e4 = lookupEntry({}, 3, { qid: 9 });
t('lookup 找不到返回 null', e4.entry === null && e4.via === null);

console.log(`\n${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
