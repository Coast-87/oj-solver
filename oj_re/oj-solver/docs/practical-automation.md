# 实操题自动化：架构与操作集

## 核心思想

**不解析中文，不写死列名。** 每场考试题目都不同，硬编码正则换题必废。

正确分工：

```
附件 zip ──► 解包 ──► 题目要求.docx ──► 提取纯文本
                                    │
                    素材.xlsx ──► 提取结构（表头/dump/合并区）
                                    │
                                    ▼
                        一起塞进 prompt
                                    ▼
                        LLM 编译成「原子操作计划」JSON
                                    ▼
                    执行器只认 op 类型，不认中文（openpyxl）
                                    ▼
                        结果.xlsx + 推送清单
```

换题 = 换 prompt 里那段文本，**代码零改动**。

## 模块

| 文件 | 职责 |
|---|---|
| `core/zip.mjs` | 零依赖 zip 读取（Node zlib），含 GBK 文件名解码 |
| `core/practical.mjs` | 解包附件、提取 docx 文本、提取 xlsx 结构 |
| `core/planner.mjs` | 让 LLM 把要求编译成操作计划；JSON 截断修复 |
| `tools/practical_run.py` | 原子操作执行器（openpyxl） |
| `core/engine.mjs` → `_triagePractical` | 串起全流程 + 推送 |

## 操作集（planner.mjs 的 OPS ↔ practical_run.py 的 HANDLERS，两边必须同步）

### 数据类
| op | 字段 | 说明 |
|---|---|---|
| `merge_range` | sheet, range | 合并并居中 |
| `fill_lookup` | sheet, keyCol, targetCol, lookupSheet, startRow, endRow | VLOOKUP 整列填充 |
| `set_formula` | sheet, col, startRow, endRow, formula 或 template | 写公式，`{row}` 占位；单行公式自动平移 |
| `set_value` | sheet, cell, value 或 formula | 单格写值 |
| `fill_values` | sheet, col, startRow, values[] | 按列表纵向填 |
| `distinct_values` | sheet, sourceSheet, sourceCol, sourceStartRow, sourceEndRow, col, startRow | 去重值写入（自动列类别） |
| `number_format` | sheet, range, format | 数字格式（`0` / `0.00`） |
| `sort_range` | sheet, headerRow, keys[{col, order}] | 多关键字排序，**公式按行重映射** |

### 版面类
| op | 字段 | 说明 |
|---|---|---|
| `set_col_width` | sheet, colFrom, colTo, width, unit | 厘米→字符换算 `(cm/2.54*96-5)/7` |
| `print_area` | sheet, range | |
| `page_margins` | sheet, preset | 正常/宽/窄 三档预设 |
| `print_center` | sheet | 水平+垂直居中 |
| `rename_sheet` | from, to | |
| `save_as` | filename | |

### GUI 观感类（写 OOXML，Excel 正常渲染）
| op | 字段 | 说明 |
|---|---|---|
| `cond_format_pattern` | sheet, range, ruleType, patternType, fgColor, bgColor, formula | 条件格式 + **图案填充**（`lightHorizontal` 等）。ruleType: aboveAverage / expression / cellIs |
| `table_style` | sheet, range, mode, styleName, banded | `mode="range"` 模拟「套用后转普通区域」（静态条纹），`mode="table"` 保留表格对象 |
| `chart3d` | sheet, chartType, dataRef, catsRef, title, legendPos, anchor, backWallPattern | 三维图/普通图，**背景墙图案填充**，按区域算宽高 |
| `pivot_table` | sheet, sourceSheet, sourceRef, rowField{col}, dataFields[{col,func}], location | 数据透视表，`refreshOnLoad=True` 让 Excel 打开时自动刷新 |
| `cell_style` | sheet, range, style 或 size/bold/color/fill | 内置样式「标题1/2/3、好、差」 |

## 只有这几样真做不到

`艺术字 WordArt` / `SmartArt` / `图片裁剪滤镜` / `墨迹手写`。除了它们，OOXML 能表达的 openpyxl 基本都能写。

## 实测记录

### 原题（Excel 员工信息，qid=6375）
```
18 项自动，0 项手工，0 失败
```
含：VLOOKUP 81 行、工资合计 81 行、AVERAGEIF 4 行、COUNTIFS 4 行、
条件格式 lightHorizontal、标题2 样式、表格样式转普通区域、16cm 列宽、
三维柱状图（背景墙虚线网格）、Sheet 重命名、排序 57 行、数据透视表、
打印区域/页边距/居中、另存为。

LibreOffice 实算验算：
- 招商部 44.2759 / 企划部 48.3846 / 采购部 45.15 / 财务部 47.8333 ✅
- COUNTIFS K16:K19 = 1/4/5/3 ✅

### 自造新题（电商订单，完全不同的素材与要求）
```
15 项自动，1 项手工（实为 merge_range 已覆盖）
```
验算：
- VLOOKUP 银卡→0.02 ✅
- 应付 199×3×(1-0.1-0.02) = 525.36 ✅
- 分类汇总 家电16/90994.03/均价1480.25、数码15/87155.87/1312.33、
  服饰15/122978.51/1392.33、食品14/47203.5/1227.57
- 合计 60 单 = 素材数据总数 ✅

## 已知陷阱（都已处理）

1. **JSON 截断**：13 项以上计划会超 2048 tokens。`maxTokens` 提到 8192，并加了 `parseJsonRepair` 括号补全。
2. **sharedStrings 索引**：xlsx 里字符串单元格存的是下标，不是文本。要回查 `sharedStrings.xml`。
3. **统计表在数据区右侧**：前 6 行扫不到。加「D列之后坐标 dump」+「合并区清单」。
4. **排序破坏公式**：行号必须按新旧行号重映射（`=F5*H5` → `=F2*H2`），否则搬完就算错。
5. **distinct_values 撞表头**：`startRow` 若压在表头上会自动下移。
6. **源表/目标表混淆**：`sheet` 是写入目标，`sourceSheet` 是数据来源，必须分开传。

## 环境（Windows 目标）

```
pip install openpyxl
```
`practical_run.py` 里已做 user site-packages 兜底（`-I` 隔离模式用）。Windows 上直接 `python practical_run.py` 即可，不需要 `-I`。

## 剩余未做

- **上传**：`结果.xlsx` 产出后未接 `POST /index/File/uploadFile` + `submitAnswer`。
- **验证**：本机无 Excel，只做了 LibreOffice 结构合法性验证。Excel 真机渲染需你在 Windows 上确认。
