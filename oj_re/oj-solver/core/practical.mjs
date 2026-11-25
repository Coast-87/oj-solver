// core/practical.mjs —— 实操题（type 9）分诊
//
// 干什么：
//   1. 下载 questionInfo.attachment（zip）
//   2. 解出里面的 docx（题目要求）+ xlsx（素材）+ 图片（样张）
//   3. 把「题目要求」拆成一条条检查项，逐条判定：能否脚本自动完成
//   4. 产出分诊清单：AUTO（我做）/ MANUAL（你做）
//
// 判定依据：openpyxl 一类库能稳定写出的是 cell 值、公式、合并、列宽、数字格式、打印设置；
// 写不稳的是条件格式的图案填充、套用表格样式、数据透视表、图表背景墙、3D 图表精确定位。
// 这些必须走 Excel GUI，脚本产出会得到「文件能开但内容不对」或「Excel 报修复」。
import { readZip } from './zip.mjs';

// ---------- 文本工具 ----------
function docxText(buf) {
  const z = readZip(buf);
  const doc = z.find('word/document.xml');
  if (!doc) return '';
  const xml = z.read(doc).toString('utf8');
  const paras = xml.match(/<w:p[ >][\s\S]*?<\/w:p>/g) || [];
  const lines = [];
  for (const p of paras) {
    const t = (p.match(/<w:t[^>]*>([^<]*)<\/w:t>/g) || [])
      .map((m) => m.replace(/<[^>]+>/g, ''))
      .join('');
    const txt = unescapeXml(t).trim();
    if (txt) lines.push(txt);
  }
  return lines.join('\n');
}

function unescapeXml(s) {
  return s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'");
}

// ---------- 能力判定 ----------
// 每条规则：命中关键词 → 给出能力等级和理由。顺序有意义，先匹配先生效。
// 排序原则：越具体的先判。比如「合并居中」必须先于「居中」，
// 「打印…居中」必须先进打印规则，否则会被通用样式规则抢走。
const RULES = [
  // ---- 明确做不了 ----
  { re: /数据透视表|透视表|pivot/i, level: 'manual', why: 'openpyxl 不支持创建数据透视表（需 Excel GUI）' },
  { re: /背景墙|图案填充|虚线网格/i, level: 'manual', why: '图表背景墙图案填充 openpyxl 不写' },
  { re: /套用.*表格样式|表格样式|转换为普通区域|转普通区域/i, level: 'manual', why: '「套用表格样式→转普通区域」是 Excel GUI 的两步操作' },

  // ---- 合并（必须先于通用样式）----
  { re: /合并.*单元格|合并居中|合并为一个单元格/i, level: 'auto', why: 'merge_cells + alignment' },

  // ---- 打印设置（必须先于「居中」这类通用词）----
  { re: /打印区域|页边距|打印页面|页面设置|页眉|页脚|打印.*居中|水平.*垂直.*居中/i, level: 'auto', why: 'print_area / page_margins / print_options' },

  // ---- 图表 ----
  { re: /三维.*图|3-?D.*图|簇状|柱形图|折线图|饼图|条形图|散点图|雷达图|插入.*图表|创建.*图表/i, level: 'partial', why: '图表可建但定位/背景墙图案填充需手调' },

  // ---- 条件格式 ----
  { re: /条件格式|高于平均值|重复值|数据条|图标集|填充.*图案|图案.*样式/i, level: 'partial', why: '规则可写，但「图案颜色/图案样式」（如红色细水平条纹）需 GUI' },

  // ---- 公式类 ----
  { re: /VLOOKUP|LOOKUP|SUMIF|COUNTIF|AVERAGEIF|IF\s*函数|利用公式|利用函数|公式或函数/i, level: 'auto', why: '直接写公式字符串，Excel 打开时计算' },

  // ---- 排序 ----
  { re: /排序|升序|降序|主要关键字|次要关键字/i, level: 'auto', why: '读出来排序再写回（需保留同行公式）' },

  // ---- 格式类 ----
  { re: /列宽|行高/i, level: 'auto', why: 'column_dimensions（注意：厘米需换算，1cm≈4.37字符）' },
  { re: /标题\s*\d.*样式|单元格样式|数字格式|小数|字体|字号|加粗|居中对齐|对齐/i, level: 'auto', why: '单元格样式/数字格式可用 openpyxl 设' },

  // ---- 工作表 ----
  { re: /重命名|工作表命名|命名为/i, level: 'auto', why: 'ws.title = 新名' },

  // ---- 保存 ----
  { re: /另存为|保存为/i, level: 'auto', why: 'wb.save(目标名)' },

  // ---- 上传 ----
  { re: /上传|提交/i, level: 'auto', why: '手动上传（或程序走 uploadFile 接口）' },
];

const LEVEL_MARK = { auto: '✅可自动', partial: '⚠️需微调', manual: '❌手工' };

// 段落分类：header（大标题/引导语，不参与分诊）/ item（可执行检查项）
function lineKind(line) {
  // 以冒号结尾的基本是分节标题：「1.请根据下列要求……：」
  if (/[：:]$/.test(line)) return 'header';
  // （1）（2）这种肯定是子项
  if (/^[（(]\d+[）)]/.test(line)) return 'item';
  // 数字 + 顿号/点 开头，且内容较短像标题
  if (/^\d+[.、]/.test(line) && line.length < 40) return 'header';
  return 'maybe';
}

export function classifyRequirement(text) {
  const hits = [];
  const lines = text.split('\n').map((s) => s.trim()).filter(Boolean);
  for (const line of lines) {
    if (line.length < 6) continue;
    let level = null, why = null;
    for (const r of RULES) {
      if (r.re.test(line)) { level = r.level; why = r.why; break; }
    }
    const kind = lineKind(line);
    if (kind === 'header') continue;              // 分节标题跳过
    if (kind === 'maybe' && !level) continue;     // 既不是子项也认不出 → 当引导语跳过
    if (!level) { level = 'manual'; why = '未识别，需人工判断'; }
    hits.push({ line, level, why });
  }
  return hits;
}

// ---------- 附件解析 ----------
// 从 zip 里认出：题目要求 docx / 素材 xlsx / 样张图片
function identifyFiles(z) {
  const out = { docx: [], xlsx: [], image: [], other: [] };
  for (const e of z.entries) {
    if (e.isDir) continue;
    const n = e.name.toLowerCase();
    if (n.endsWith('.docx')) out.docx.push(e);
    else if (n.endsWith('.xlsx') || n.endsWith('.xls')) out.xlsx.push(e);
    else if (/\.(jpe?g|png|bmp|gif)$/.test(n)) out.image.push(e);
    else out.other.push(e);
  }
  return out;
}

export function parseAttachment(buf) {
  const z = readZip(buf);
  const files = identifyFiles(z);
  const result = {
    files: z.entries.filter((e) => !e.isDir).map((e) => ({ name: e.name, size: e.size })),
    requirements: null,
    requirementText: '',
    materials: [],
    checkItems: [],
    summary: { auto: 0, partial: 0, manual: 0 },
  };

  // 题目要求：优先名字带「要求/题目/说明」的 docx，否则第一个 docx
  const pickDocx = files.docx.find((e) => /要求|题目|说明|task/i.test(e.name)) || files.docx[0];
  if (pickDocx) {
    try {
      result.requirementText = docxText(z.read(pickDocx));
      result.requirements = pickDocx.name;
    } catch (e) {
      result.requirementText = '';
    }
  }

  for (const e of files.xlsx) result.materials.push({ name: e.name, size: e.size, kind: 'xlsx' });
  for (const e of files.image) result.materials.push({ name: e.name, size: e.size, kind: 'image' });

  if (result.requirementText) {
    result.checkItems = classifyRequirement(result.requirementText);
    for (const it of result.checkItems) result.summary[it.level]++;
  }
  return result;
}

// 把分诊结果渲染成推送文本（手机上看）
export function renderTriage(q, triage, { maxItems = 40 } = {}) {
  const L = [];
  L.push(`实操题 · ${q.title || q.stem || ''}`.slice(0, 80));
  L.push(`分值 ${q.score || 0}｜附件 ${triage.files.length} 个文件`);
  L.push('');
  const s = triage.summary;
  L.push(`分诊：可自动 ${s.auto}｜需微调 ${s.partial}｜手工 ${s.manual}`);
  L.push('');
  if (triage.requirementText) {
    L.push('【题目要求】');
    const items = triage.checkItems.slice(0, maxItems);
    items.forEach((it, i) => {
      L.push(`${i + 1}. ${LEVEL_MARK[it.level]} ${it.line.slice(0, 120)}`);
    });
    if (triage.checkItems.length > maxItems) L.push(`…还有 ${triage.checkItems.length - maxItems} 条`);
  } else {
    L.push('（附件里没找到 docx 题目要求）');
  }
  L.push('');
  L.push('素材：' + triage.materials.map((m) => m.name).join('、'));
  return { title: `实操题分诊 ${q.qid}`, lines: L };
}

// 判定能否整题自动做：只有全部 auto 才算
export function canFullyAutomate(triage) {
  return triage.checkItems.length > 0
    && triage.checkItems.every((x) => x.level === 'auto');
}

// ---------- xlsx 结构速览（喂给模型/给你看） ----------
export function describeXlsx(buf) {
  const z = readZip(buf);
  const wbFile = z.find('xl/workbook.xml');
  if (!wbFile) return null;
  const wb = z.read(wbFile).toString('utf8');
  const sheets = [...wb.matchAll(/<sheet[^>]*name="([^"]+)"[^>]*>/g)].map((m) => unescapeXml(m[1]));
  const shared = (() => {
    const f = z.find('xl/sharedStrings.xml');
    if (!f) return [];
    const xml = z.read(f).toString('utf8');
    return [...xml.matchAll(/<t[^>]*>([^<]*)<\/t>/g)].map((m) => unescapeXml(m[1]));
  })();
  const dims = [];
  const headers = {};
  for (let i = 1; i <= sheets.length; i++) {
    const f = z.find(`xl/worksheets/sheet${i}.xml`);
    if (!f) continue;
    const xml = z.read(f).toString('utf8');
    const d = (xml.match(/<dimension ref="([^"]+)"/) || [])[1] || '?';
    const merges = (xml.match(/<mergeCell /g) || []).length;
    const cfs = (xml.match(/<conditionalFormatting /g) || []).length;
    dims.push({ sheet: sheets[i - 1], dim: d, merges, condFormats: cfs });

    // 表头：前 6 行，每行最多 15 个非空单元格，带列字母
    // 注意：字符串单元格存的是 sharedStrings 的下标（t="s"），要回查真值
    const rows = [];
    const rowRe = /<row[^>]*r="(\d+)"[^>]*>([\s\S]*?)<\/row>/g;
    let rm;
    while ((rm = rowRe.exec(xml)) && rows.length < 6) {
      const rn = Number(rm[1]);
      if (rn > 6) continue;
      const cells = [];
      const cRe = /<c([^>]*)r="([A-Z]+)\d+"([^>]*)?(?:\/>|>([\s\S]*?)<\/c>)/g;
      let cm;
      while ((cm = cRe.exec(rm[2])) && cells.length < 15) {
        const attrs = (cm[1] || '') + (cm[3] || '');
        const col = cm[2];
        const body = cm[4] || '';
        const isShared = /\bt="s"/.test(attrs);
        const t = body.match(/<t[^>]*>([^<]*)<\/t>/);
        const v = body.match(/<v>([^<]*)<\/v>/);
        let val = t ? t[1] : (v ? v[1] : '');
        if (isShared && !t && v) {
          const idx = Number(v[1]);
          val = shared[idx] !== undefined ? shared[idx] : '';
        }
        val = unescapeXml(String(val)).slice(0, 24);
        if (val !== '') cells.push(`${col}:${val}`);
      }
      if (cells.length) rows.push({ row: rn, cells });
    }
    headers[sheets[i - 1]] = rows;

    // 稀疏区域扫描：统计表这类小块往往在 J/K 列的中段，前 6 行看不到。
    // 规则：把所有「横向连续的标签块」找出来（≥2 个非空单元格且不含数字型数据），
    // 连同其下方 1-5 行一起带上，让模型知道统计表在哪、维度是什么。
    const sparse = [];
    const cellMap = new Map();   // "J5" -> value
    // 先把所有 <c ...> 标签整体抓出来，再分别解析 ref / t / v。
    // 老写法 /<c([^>]*)r="([A-Z]+)(\d+)".../ 会因 [^>]* 贪婪而错位（实测 I16 永远取不到）。
    const cellRe = /<c\s([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
    let cc;
    while ((cc = cellRe.exec(xml))) {
      const attrStr = cc[1] || '';
      const body = cc[2] || '';
      const refM = attrStr.match(/\br="([A-Z]+)(\d+)"/);
      if (!refM) continue;
      const col = refM[1], row = Number(refM[2]);
      const isShared = /\bt="s"/.test(attrStr);
      const t = body.match(/<t[^>]*>([^<]*)<\/t>/);
      const v = body.match(/<v>([^<]*)<\/v>/);
      let val = t ? t[1] : (v ? v[1] : '');
      if (isShared && !t && v) {
        const idx = Number(v[1]);
        val = shared[idx] !== undefined ? shared[idx] : '';
      }
      val = unescapeXml(String(val)).slice(0, 24);
      if (val !== '') cellMap.set(`${col}${row}`, { col, row, val, shared: isShared });
    }
    // 右侧区域快照：统计表/辅助表这类结构在数据区右边，前 6 行看不到。
    // 不做启发式猜测，直接列出 D 列之后的非空单元格。
    // 关键：上限不能太小，否则主数据区（几十行）会把统计表挤掉——
    // 实测 60 格时 I16:I19 的条件文字（">=20000"）就被截断了，
    // 模型因此把 K16:K19 的 COUNTIFS 判成做不了。
    // 这里分两轮：先收「字符串单元格」（统计表标签、条件文字都在这里），再补数字。
    const rightCells = [...cellMap.values()]
      .filter((c) => (c.col.length === 1 ? c.col.charCodeAt(0) - 64 : 99) > 3)
      .sort((a, b) => a.row - b.row || a.col.localeCompare(b.col));
    const strCells = rightCells.filter((c) => c.shared);
    const numCells = rightCells.filter((c) => !c.shared);
    const picked = [...strCells, ...numCells].slice(0, 150);
    picked.sort((a, b) => a.row - b.row || a.col.localeCompare(b.col));
    const right = picked.map((c) => `${c.col}${c.row}=${c.val}`);
    if (right.length) headers[sheets[i - 1] + ' · D列之后'] = [{ row: 0, cells: right }];

    // 合并区清单：统计表标题常是合并单元格，左上角才有文字，必须显式告诉模型
    const mergeList = [...xml.matchAll(/<mergeCell ref="([^"]+)"/g)].map((m) => m[1]);
    if (mergeList.length) {
      headers[sheets[i - 1] + ' · 合并区'] = [{ row: 0, cells: mergeList }];
    }
  }
  return { sheets, dims, stringCount: shared.length, sampleStrings: shared.slice(0, 40), headers };
}
