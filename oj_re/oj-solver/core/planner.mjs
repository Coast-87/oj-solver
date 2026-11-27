// core/planner.mjs —— 把实操题要求翻成「原子操作计划」
//
// 为什么不让脚本硬解析中文：每场考试题型都不一样，写死列名/句式必然换题就废。
// 这里的做法是：模型读题目要求 + 素材表结构 → 输出一组结构化操作 → 执行器只认操作，
// 不认中文。这样规矩只写一次，题目怎么变都能落进同一套动作。
//
// 操作集（执行器 tools/practical_run.py 实现，两边必须同步）：
//   merge_range      {sheet, range}                       合并并居中
//   set_formula      {sheet, col, startRow, endRow, formulaByRow | formula}
//   fill_lookup      {sheet, keyCol, targetCol, lookupSheet, startRow, endRow}
//   number_format    {sheet, range, format}
//   sort_range       {sheet, headerRow, keys:[{col, order}]}
//   set_col_width    {sheet, colFrom, colTo, width, unit}
//   print_area       {sheet, range}
//   page_margins     {sheet, preset}                      正常|宽|窄
//   print_center     {sheet}
//   rename_sheet     {from, to}
//   save_as          {filename}
//
// 明确标记 unsupported 的（交给 Excel GUI）：
//   pivot_table / cond_format_pattern / table_style / chart_backwall / text_effect ...
import { complete, parseJsonLoose } from './llm.mjs';
import { describeXlsx } from './practical.mjs';

const OPS = [
  'merge_range', 'set_formula', 'set_value', 'fill_values', 'distinct_values',
  'fill_lookup', 'number_format', 'sort_range',
  'set_col_width', 'print_area', 'page_margins', 'print_center',
  'rename_sheet', 'save_as',
  // GUI 观感类（写 OOXML，Excel 正常渲染）
  'cond_format_pattern', 'table_style', 'chart3d', 'pivot_table', 'cell_style',
];

// 只有 OOXML 层面真的表达不了的东西才给 unsupported
const TRULY_IMPOSSIBLE = [
  '艺术字 WordArt', 'SmartArt', '图片裁剪/滤镜', '墨迹手写',
];

const SYS = `你是 Excel 实操题的「操作计划编译器」。给你题目要求原文和素材工作簿的结构，你要把它编译成一组原子操作，供程序自动执行。

只输出一行 JSON，不要 markdown 代码块：
{"ops":[ ... ],"unsupported":[{"item":"要求原文片段","why":"为什么做不了"}],"notes":"可选说明"}

可用操作（字段必须严格按这里来，不要自创）：
1. {"op":"merge_range","sheet":"Sheet1","range":"A1:G1"}
2. {"op":"fill_lookup","sheet":"Sheet1","keyCol":"D","targetCol":"E","lookupSheet":"对照表名","startRow":3,"endRow":83}
   用途：目标列的每一行 = 用本行 keyCol 值去 lookupSheet 的 A:B 区域查第 2 列
3. {"op":"set_formula","sheet":"Sheet1","col":"G","startRow":3,"endRow":83,"template":"={colA}{row}+{colB}{row}","colA":"E","colB":"F"}
   或直接用 {"op":"set_formula","sheet":"Sheet1","col":"G","startRow":3,"endRow":83,"formula":"=E3+F3"}
   跨表/带条件的公式也支持，formula 里直接写完整公式，{row} 会被替换成当前行号：
   {"op":"set_formula","sheet":"Sheet1","col":"K","startRow":6,"endRow":9,"formula":"=AVERAGEIF($C$3:$C$83,J6,$B$3:$B$83)"}
   注意：用 formula（而非 template）时，公式里要写 $ 锁定，行号写成 {row} 占位，执行器会替换。
4. {"op":"number_format","sheet":"Sheet1","range":"J6:J9","format":"0"}        // 0=整数, 0.00=两位小数
5. {"op":"sort_range","sheet":"销售清单","headerRow":1,"keys":[{"col":"B","order":"asc"},{"col":"H","order":"desc"}]}
6. {"op":"set_col_width","sheet":"Sheet1","colFrom":"E","colTo":"G","width":16,"unit":"cm"}
7. {"op":"print_area","sheet":"销售清单","range":"L2:P12"}
8. {"op":"page_margins","sheet":"销售清单","preset":"宽"}      // 正常 / 宽 / 窄
9. {"op":"print_center","sheet":"销售清单"}
10. {"op":"rename_sheet","from":"Sheet1","to":"员工信息"}
11. {"op":"save_as","filename":"员工信息统计表.xlsx"}
12. {"op":"set_value","sheet":"订单明细","cell":"I3","value":"等级折扣"}
   写纯文本/数字到单个单元格（表头文字、固定说明等）
13. {"op":"fill_values","sheet":"分类汇总","col":"A","startRow":3,"values":["数码","家电","服饰","食品"]}
   按给定列表纵向填值
14. {"op":"distinct_values","sheet":"分类汇总","sourceSheet":"订单明细","sourceCol":"C","sourceStartRow":4,"sourceEndRow":63,"col":"A","startRow":4}
   把 sourceCol 的去重值（升序）写到目标列。**用于「按类别/部门汇总」时自动列出类别名**。
   注意：sheet 是**写入目标**（汇总表），sourceSheet 是**数据来源表**，两张表不同一定要分开写。
   startRow 要指向表头**下一行**（表头在第 3 行就填 4）。
15. {"op":"cond_format_pattern","sheet":"员工信息","range":"G3:G83","ruleType":"aboveAverage",
     "patternType":"lightHorizontal","fgColor":"FF0000","bgColor":"FFFFFF"}
   条件格式 + 图案填充。ruleType: aboveAverage / expression / cellIs。
   expression 时另给 "formula":["$G3>AVERAGE($G$3:$G$83)"]；
   cellIs 时给 "operator":"greaterThan","formula":["100"]。
   patternType 用 OOXML 图案名：lightHorizontal(细水平条纹) / lightVertical / lightDown /
   darkHorizontal / dashDnDiag(虚线网格) / dashUpDiag / ltGrid / dkGrid / solid 等。
16. {"op":"table_style","sheet":"员工信息","range":"A2:G83","mode":"range",
     "styleName":"TableStyleMedium2","banded":true}
   mode="range"：套用样式后转普通区域（静态条纹填充+边框，不留表格对象）← 题目要求「转换为普通区域」时用这个
   mode="table"：保留表格对象（可筛选）。题目说「取消筛选」时用 range。
17. {"op":"chart3d","sheet":"员工信息","chartType":"column3d",
     "dataRef":"I15:K19","catsRef":"I16:I19","titlesFromData":true,
     "title":"统计图","legendPos":"b","anchor":"I22:L35",
     "backWallPattern":"dashDnDiag","backWallFg":"000000","backWallBg":"FFFFFF"}
   chartType: column3d / bar3d / line3d / pie3d / column / bar / line
   anchor 给区域时会按行列尺寸自动算图表宽高并锚在左上角。
   backWallPattern 留空则不设背景墙。
18b. {"op":"cell_style","sheet":"Sheet1","range":"A1","style":"标题2"}
   套用内置单元格样式。支持：标题1 / 标题2 / 标题3 / 好 / 差；
   或自定义 {"size":18,"bold":true,"color":"1F4E79","fill":"D9E2F3"}
19. {"op":"pivot_table","sheet":"销售清单","sourceSheet":"销售清单","sourceRef":"A1:J58",
     "rowField":{"col":"B"},"dataFields":[{"col":"I","func":"sum"},{"col":"H","func":"count"}],
     "location":"L2"}
   数据透视表。sourceRef 是数据源区域（含表头），location 是放置起点。
   func: sum / count / average / max / min。columns 不填会自动从表头读列名。

**必须放进 unsupported 的**（OOXML 层面真的写不出来）：
- 艺术字 WordArt、SmartArt、图片裁剪/滤镜、墨迹
除了上面这几项，**其它都能做**——包括条件格式图案、套用表格样式、三维图表、背景墙图案、数据透视表。
这些不要放进 unsupported，用对应操作表达。

规则：
- 行号列号必须从素材结构里真实推出，不要猜。表头在第几行就看结构。
- 区域要覆盖全部数据行（endRow 用最后一行数据行）。
- 要求里没提到的不要加。
- **每个 op 必须带 "req" 字段**：写它对应的题目要求原文片段（截关键部分，20-60 字）。
  这个字段用于事后自检——把「要求条目」和「实际执行的操作」对上号，逐条核对是否落地。
  一条要求可能对应多个 op（都写同一段 req）；一个 op 只对应一条要求。
- **统计表里的公式填写（AVERAGEIF / COUNTIFS / SUMIFS 等）属于可自动，不要放进 unsupported**。
  结构里给了「D列之后」的坐标快照（形如 J5=年龄平均值、J15=部门、K15=人数），
  你能看到统计表在哪几行哪几列、标签文字是什么，据此推出公式的引用区域和条件。
- 条件比较值优先用同行的标签单元格引用（如 J6、I6），不要写死中文字符串。
- 拿不准就放进 unsupported 并说明，不要硬编一个可能错的操作。`;

function buildUser(reqText, struct) {
  const L = [];
  L.push('【题目要求原文】');
  L.push(reqText);
  L.push('');
  L.push('【素材工作簿结构】');
  for (const d of struct.dims) {
    L.push(`- 工作表「${d.sheet}」：数据范围 ${d.dim}，合并区 ${d.merges} 处，已有条件格式 ${d.condFormats} 处`);
  }
  if (struct.headers) {
    L.push('');
    L.push('【各表表头（前若干行）】');
    for (const [sheet, rows] of Object.entries(struct.headers)) {
      L.push(`「${sheet}」:`);
      for (const r of rows) L.push(`  第${r.row}行: ${r.cells.join(' | ')}`);
    }
  }
  return L.join('\n');
}

// 从素材 xlsx 里把每个 sheet 的表头行捞出来（模型要知道列在哪）
// 只要前 5 行的前 15 列，够模型判断列位置，又不至于把整张表塞进 prompt
export function extractStruct(xlsxBuf) {
  const info = describeXlsx(xlsxBuf);
  if (!info || !info.headers) return info || null;
  return { sheets: info.sheets, dims: info.dims, headers: info.headers };
}

let _zipMod = null;
function require_zip() {
  if (!_zipMod) {
    // 同步导入不便，这里用 createRequire 走惰性加载
    _zipMod = { readZip: globalThis.__oj_readZip };
  }
  return _zipMod;
}

export async function planOps(llmCfg, { requirementText, struct }) {
  if (!llmCfg) throw new Error('没有 LLM 配置，无法生成操作计划');
  // 计划比单题答案长得多，maxTokens 要给够；配置里那份是给选择题用的。
  // 实测 2048 会把 13 项计划截断，8192 才稳（deepseek-flash 上限内）。
  const cfg = { ...llmCfg, maxTokens: Math.max(Number(llmCfg.maxTokens) || 0, 8192) };
  const user = buildUser(requirementText, struct);
  const timeout = Math.max(Number(llmCfg.timeoutMs) || 0, 120000);

  // 长 prompt 偶尔会被上游截断成空响应或半个 JSON，重试 3 次
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    const text = await complete(cfg, SYS, user, { timeout });
    if (!text || !text.trim()) { lastErr = new Error('空响应'); await new Promise((r) => setTimeout(r, 1200)); continue; }
    let o = parseJsonLoose(text);
    // 截断修复：maxTokens 到了会切在半句上，补全括号再试一次
    if (!o) {
      o = parseJsonRepair(text);
      if (o) console.warn('[planner] JSON 被截断，已修复后半段');
    }
    if (!o || !Array.isArray(o.ops)) {
      lastErr = new Error('模型没返回合法计划: ' + String(text).slice(0, 300));
      await new Promise((r) => setTimeout(r, 1200));
      continue;
    }
    // 过滤未知操作，记到 unsupported
    const unsupported = Array.isArray(o.unsupported) ? [...o.unsupported] : [];
    const ops = [];
    for (const op of o.ops) {
      if (!op || !OPS.includes(op.op)) {
        unsupported.push({ item: JSON.stringify(op).slice(0, 120), why: '未知操作类型' });
        continue;
      }
      ops.push(op);
    }
    return { ops, unsupported, notes: o.notes || '' };
  }
  throw lastErr || new Error('计划编译失败');
}

// 截断的 JSON 补救：从最后完整的 } 往前退，补齐未闭合的括号
function parseJsonRepair(text) {
  const s = String(text).trim();
  const start = s.indexOf('{');
  if (start < 0) return null;
  let body = s.slice(start);
  // 去掉尾部可能的 markdown 围栏
  body = body.replace(/```[\s\S]*$/, '').trim();
  // 从尾部逐个 } 回退，每退一次试补括号
  for (let cut = body.length; cut > 0; cut--) {
    if (body[cut - 1] !== '}') continue;
    const head = body.slice(0, cut);
    let depth = 0, inStr = false, esc = false;
    for (const ch of head) {
      if (esc) { esc = false; continue; }
      if (ch === '\\') { esc = true; continue; }
      if (ch === '"') { inStr = !inStr; continue; }
      if (inStr) continue;
      if (ch === '{' || ch === '[') depth++;
      else if (ch === '}' || ch === ']') depth--;
    }
    if (depth <= 0 || depth > 5) continue;
    // 补上缺的括号（按简单栈推测：先补 ] 再补 }）
    let patched = head;
    let d = 0; inStr = false; esc = false;
    const stack = [];
    for (const ch of head) {
      if (esc) { esc = false; continue; }
      if (ch === '\\') { esc = true; continue; }
      if (ch === '"') { inStr = !inStr; continue; }
      if (inStr) continue;
      if (ch === '{') stack.push('}');
      else if (ch === '[') stack.push(']');
      else if (ch === '}' || ch === ']') stack.pop();
    }
    patched += stack.reverse().join('');
    try {
      const o = JSON.parse(patched);
      if (o && Array.isArray(o.ops) && o.ops.length) return o;
    } catch {}
  }
  return null;
}

// 把计划渲染成手机上能看懂的清单
export function renderPlan(q, plan) {
  const L = [];
  L.push(`实操题 ${q.qid}｜${(q.title || '').slice(0, 40)}`);
  L.push('');
  L.push(`【程序会自动做 ${plan.ops.length} 项】`);
  for (const op of plan.ops) {
    L.push('✅ ' + describeOp(op));
  }
  if (plan.unsupported.length) {
    L.push('');
    L.push(`【你在 Excel 里手工做 ${plan.unsupported.length} 项】`);
    for (const u of plan.unsupported) {
      L.push('❌ ' + String(u.item).slice(0, 100));
    }
  }
  return { title: `实操题计划 ${q.qid}`, lines: L };
}

function describeOp(op) {
  switch (op.op) {
    case 'merge_range': return `合并居中 ${op.sheet}!${op.range}`;
    case 'fill_lookup': return `${op.sheet}!${op.targetCol}${op.startRow}:${op.targetCol}${op.endRow} 用 ${op.keyCol} 列查「${op.lookupSheet}」`;
    case 'set_formula': return `${op.sheet}!${op.col}${op.startRow}:${op.col}${op.endRow} 写公式`;
    case 'number_format': return `${op.sheet}!${op.range} 数字格式 ${op.format}`;
    case 'sort_range': return `${op.sheet} 按 ${(op.keys || []).map((k) => `${k.col}${k.order === 'desc' ? '降序' : '升序'}`).join(' + ')} 排序`;
    case 'set_col_width': return `${op.sheet} ${op.colFrom}:${op.colTo} 列宽 ${op.width}${op.unit || ''}`;
    case 'print_area': return `${op.sheet} 打印区域 ${op.range}`;
    case 'page_margins': return `${op.sheet} 页边距「${op.preset}」`;
    case 'print_center': return `${op.sheet} 打印居中`;
    case 'rename_sheet': return `工作表「${op.from}」→「${op.to}」`;
    case 'set_value': return `${op.sheet}!${op.cell} = ${String(op.value ?? op.formula ?? '').slice(0, 24)}`;
    case 'fill_values': return `${op.sheet}!${op.col}${op.startRow}… 填 ${(op.values || []).length} 个值`;
    case 'distinct_values': return `${op.sheet}!${op.col} 去重写入 ${op.sourceCol} 列的不同值`;
    case 'cond_format_pattern': return `${op.sheet}!${op.range} 条件格式（${op.ruleType || 'aboveAverage'} + 图案 ${op.patternType || 'lightHorizontal'}）`;
    case 'table_style': return `${op.sheet}!${op.range} 表格样式（${op.mode === 'table' ? '保留表格对象' : '转普通区域'}）`;
    case 'chart3d': return `${op.sheet} 图表「${op.title || ''}」@${op.anchor || ''}`;
    case 'pivot_table': return `${op.sheet} 数据透视表 @${op.location || ''}`;
    case 'save_as': return `另存为 ${op.filename}`;
    default: return op.op;
  }
}
