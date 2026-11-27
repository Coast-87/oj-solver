// core/export.mjs —— 题库导出 json / md / csv / docx
import { writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_DOCX_PY = path.resolve(HERE, '../../scripts/export_paper_docx.py');

const esc = (s) => String(s ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');

// ---------- md ----------
export function toMd(paper) {
  const j = paper.toJSON ? paper.toJSON() : paper;
  const { meta, questions } = j;
  const typed = new Map();
  for (const q of questions) {
    if (!typed.has(q.typeName)) typed.set(q.typeName, []);
    typed.get(q.typeName).push(q);
  }
  const dist = [...typed.entries()].map(([k, v]) => `${k} ${v.length} 题`).join('、');
  const L = [];
  L.push(`# ${meta.title || '题库'}\n`);
  L.push(`- paper_id：\`${meta.paperId ?? '-'}\` ｜ 题量：${meta.count ?? questions.length} ｜ 满分：${meta.totalScore ?? '-'}`);
  if (dist) L.push(`- 题型分布：${dist}`);
  L.push(`- 抓取来源：${meta.source || '-'} ｜ 导出时间：${meta.exportedAt || new Date().toISOString()}`);
  if (meta.switches) {
    const s = meta.switches;
    L.push(`- 考场开关：摄像头 ${s.is_carema}（carema_type=${s.carema_type}）、录屏 ${s.is_screenrecording}、全屏 ${s.is_screenshot}、切屏 ${s.is_jump}`);
  }
  L.push('\n');

  for (const [typeName, list] of typed) {
    L.push(`## ${typeName}\n`);
    for (const q of list) {
      L.push(`### ${q.no}. ${esc(q.stem).split('\n')[0].slice(0, 200)}\n`);
      if (q.stem.includes('\n')) {
        L.push(esc(q.stem).split('\n').slice(1).join('\n').trim() + '\n');
      }
      for (const o of q.options) {
        const mark = q.answer && String(q.answer).includes(o.key) ? ' ✅' : '';
        L.push(`- ${o.key}. ${esc(o.text).replace(/\n/g, ' ')}${mark}`);
      }
      if (q.blanks?.length) {
        L.push(`- 空位：${q.blanks.map((b, i) => `${i + 1}) ${esc(b).replace(/\n/g, ' ')}`).join('；')}`);
      }
      // 实操题（type 9）题干往往只有一个编号，材料在附件 zip 里
      if (q.title && q.title !== q.stem) L.push(`- 材料：${esc(q.title)}`);
      if (q.attachment) L.push(`- 附件：${esc(q.attachment)}`);
      if (q.programming) {
        const p = q.programming;
        L.push(`- oj_id：\`${p.oj_id ?? '-'}\` ｜ 时限 ${p.time_limit ?? '-'} ｜ 内存 ${p.memory_limit ?? '-'}`);
        for (const [k, label] of [['input_format', '输入格式'], ['output_format', '输出格式'], ['sample_1', '样例1'], ['sample_2', '样例2'], ['prompt', '提示']]) {
          if (p[k]) L.push(`\n**${label}**\n\n\`\`\`\n${esc(p[k])}\n\`\`\``);
        }
      }
      L.push('');
      if (q.answer) L.push(`**答案：${q.answer}**　（${q.score || 0} 分，置信度 ${q.confidence || '-'}）\n`);
      if (q.analysis) L.push(`> 解析：${esc(q.analysis)}\n`);
      L.push('');
    }
  }
  return L.join('\n');
}

// ---------- csv ----------
export function toCsv(paper) {
  const j = paper.toJSON ? paper.toJSON() : paper;
  const maxOpt = Math.max(4, ...j.questions.map((q) => q.options.length));
  const head = ['序号', '题型', '分值', '题干'];
  for (let i = 0; i < maxOpt; i++) head.push('选项' + String.fromCharCode(65 + i));
  head.push('正确答案', '置信度', '解析', 'qid');

  const cell = (v) => {
    const s = String(v ?? '').replace(/\r?\n/g, ' ').replace(/"/g, '""');
    return /[",\n]/.test(s) ? `"${s}"` : s;
  };
  const rows = [head.join(',')];
  for (const q of j.questions) {
    const r = [q.no, q.typeName, q.score || '', q.stem, ...Array(maxOpt).fill('')];
    q.options.forEach((o, i) => { r[4 + i] = o.text; });
    r.push(q.answer || '', q.confidence || '', q.analysis || '', q.qid ?? '');
    rows.push(r.map(cell).join(','));
  }
  return '\uFEFF' + rows.join('\n');
}

// ---------- docx（复用零依赖 python 脚本） ----------
export function toDocx(paper, outFile, pyScript = DEFAULT_DOCX_PY) {
  const j = paper.toJSON ? paper.toJSON() : paper;
  // py 脚本吃的是 {no,type,score,stem,options[{key,text,isRight}],answer,confidence,analysis}
  // 这里把内部结构映射过去：typeName → type，answer 字母 → isRight
  const payload = {
    meta: j.meta,
    questions: (j.questions || []).map((q) => ({
      no: q.no,
      type: q.typeName || '未知',
      score: q.score || 0,
      stem: q.stem || '',
      options: (q.options || []).map((o) => ({
        key: o.key,
        text: o.text,
        isRight: !!q.answer && String(q.answer).split('').includes(o.key),
      })),
      blanks: q.blanks || [],
      programming: q.programming || null,
      answer: q.answer || '',
      confidence: q.confidence || '',
      analysis: q.analysis || '',
    })),
  };
  const tmp = outFile.replace(/\.docx$/i, '') + '.src.json';
  writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8');
  if (!existsSync(pyScript)) {
    return { ok: false, reason: `找不到导出脚本 ${pyScript}，已写出中间 JSON：${tmp}` };
  }
  const py = process.platform === 'win32' ? 'python' : 'python3';
  const r = spawnSync(py, ['-I', pyScript, tmp, outFile], { encoding: 'utf8' });
  if (r.status !== 0) {
    return { ok: false, reason: `${py} 执行失败: ${(r.stderr || r.stdout || '').slice(0, 300)}`, src: tmp };
  }
  return { ok: true, file: outFile };
}

export function exportAll(paper, outDir, formats = ['json', 'md', 'csv'], base = '题库') {
  mkdirSync(outDir, { recursive: true });
  const done = [];
  const j = paper.toJSON ? paper.toJSON() : paper;
  for (const f of formats) {
    try {
      if (f === 'json') {
        const p = path.join(outDir, base + '.json');
        writeFileSync(p, JSON.stringify(j, null, 2), 'utf8');
        done.push({ fmt: 'json', ok: true, file: p });
      } else if (f === 'md') {
        const p = path.join(outDir, base + '.md');
        writeFileSync(p, toMd(paper), 'utf8');
        done.push({ fmt: 'md', ok: true, file: p });
      } else if (f === 'csv') {
        const p = path.join(outDir, base + '.csv');
        writeFileSync(p, toCsv(paper), 'utf8');
        done.push({ fmt: 'csv', ok: true, file: p });
      } else if (f === 'docx') {
        const p = path.join(outDir, base + '.docx');
        const r = toDocx(paper, p);
        done.push({ fmt: 'docx', ...r });
      }
    } catch (e) {
      done.push({ fmt: f, ok: false, reason: e.message });
    }
  }
  return done;
}
