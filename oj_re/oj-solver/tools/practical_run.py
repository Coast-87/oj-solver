#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""practical_run.py —— 实操题原子操作执行器

不解析中文，不认列名。只执行 JSON 计划里的原子操作。
计划由 core/planner.mjs 让模型从题目要求编译出来。

用法:
    python3 -I practical_run.py <计划.json> <素材.xlsx> <输出.xlsx>

计划格式:
    {"ops":[{"op":"merge_range","sheet":"Sheet1","range":"A1:G1"}, ...],
     "unsupported":[{"item":"...","why":"..."}]}

支持的操作（必须与 core/planner.mjs 的 OPS 保持同步）:
    merge_range / fill_lookup / set_formula / number_format / sort_range
    set_col_width / print_area / page_margins / print_center
    rename_sheet / save_as
"""
import json
import sys
import os
import re

try:
    import site
    _usp = site.getusersitepackages()
    if _usp and _usp not in sys.path:
        sys.path.insert(0, _usp)
except Exception:
    pass

try:
    import openpyxl
    from openpyxl.utils import get_column_letter, column_index_from_string
    from openpyxl.styles import Alignment
except ImportError:
    print(json.dumps({"ok": False, "error": "openpyxl 未安装"}, ensure_ascii=False))
    sys.exit(0)

MARGIN_PRESETS = {
    "正常": dict(left=0.7, right=0.7, top=0.75, bottom=0.75, header=0.3, footer=0.3),
    "宽":   dict(left=1.0, right=1.0, top=1.0, bottom=1.0, header=0.5, footer=0.5),
    "窄":   dict(left=0.25, right=0.25, top=0.75, bottom=0.75, header=0.3, footer=0.3),
}

done = []
failed = []


def cm_to_width(cm):
    """Excel 列宽字符数 ← 厘米。像素 = round(width*7)+5，1cm = 96/2.54 px"""
    return (cm / 2.54 * 96 - 5) / 7


def get_sheet(wb, name):
    if not name:
        return wb.worksheets[0]
    if name in wb.sheetnames:
        return wb[name]
    n = re.sub(r"\s", "", str(name)).lower()
    for ws in wb.worksheets:
        if re.sub(r"\s", "", ws.title).lower() == n:
            return ws
    for ws in wb.worksheets:
        if n in re.sub(r"\s", "", ws.title).lower():
            return ws
    raise KeyError(f"找不到工作表「{name}」，现有: {wb.sheetnames}")


def cell_col(letter):
    return column_index_from_string(str(letter).upper())


def parse_range(rng):
    """'A1:G1' → (col1, row1, col2, row2)，单格则四值相同"""
    s = str(rng).replace("：", ":").upper().strip()
    m = re.match(r"([A-Z]+)(\d+)(?::([A-Z]+)(\d+))?", s)
    if not m:
        return None
    c1, r1 = cell_col(m.group(1)), int(m.group(2))
    if m.group(3):
        c2, r2 = cell_col(m.group(3)), int(m.group(4))
    else:
        c2, r2 = c1, r1
    return (min(c1, c2), min(r1, r2), max(c1, c2), max(r1, r2))


def remap_formula_row(formula, old_row, new_row):
    """公式相对行号平移，$ 锁定的不动"""
    if old_row == new_row:
        return formula
    delta = new_row - old_row

    def repl(m):
        col, dollar, row = m.group(1), m.group(2), int(m.group(3))
        if dollar:
            return m.group(0)
        return f"{col}{row + delta}"

    parts = re.split(r'("[^"]*")', formula)
    for i, p in enumerate(parts):
        if p.startswith('"'):
            continue
        parts[i] = re.sub(r"\b([A-Z]{1,3})(\$?)(\d+)\b", repl, p)
    return "".join(parts)


# ---------------- 各操作 ----------------
def op_set_value(wb, op):
    """写纯文本/数字/公式到指定单元格（比 set_formula 更通用）"""
    ws = get_sheet(wb, op["sheet"])
    ref = str(op["cell"]).replace("：", ":")
    val = op.get("value")
    if op.get("formula"):
        raw = str(op["formula"])
        p = re.match(r"([A-Z]+)(\d+)", ref.upper())
        f = raw.replace("{row}", p.group(2)) if "{row}" in raw else raw
        ws[ref] = f
    else:
        ws[ref] = val
    done.append(f"[{ws.title}] {ref} = {str(op.get('formula') or val)[:40]}")


def op_fill_values(wb, op):
    """一列/一区按给定列表填值（用于静态标签，如类别名、表头文字）"""
    ws = get_sheet(wb, op["sheet"])
    col = cell_col(op["col"])
    r1 = int(op.get("startRow") or 2)
    vals = op.get("values") or []
    for i, v in enumerate(vals):
        ws.cell(r1 + i, col).value = v
    done.append(f"[{ws.title}] {op['col']}{r1}:{op['col']}{r1+len(vals)-1} 填 {len(vals)} 个值")


def op_distinct_values(wb, op):
    """把某列的去重值写到目标列（用于「按类别汇总」这类，类别名要自动列出）
    sourceSheet 与 sheet 可不同：源数据在一张表，汇总区在另一张表。"""
    dst = get_sheet(wb, op["sheet"])
    src = get_sheet(wb, op.get("sourceSheet") or op["sheet"])
    sc = cell_col(op["sourceCol"])
    r1 = int(op.get("sourceStartRow") or 2)
    r2 = int(op.get("sourceEndRow") or src.max_row)
    tc = cell_col(op["col"])
    t1 = int(op.get("startRow") or 2)

    # 越界保护：目标行若正好压在表头上，往下让一行
    if t1 <= 1:
        t1 = 2
    hdr_val = dst.cell(t1, tc).value
    if hdr_val not in (None, "") and str(hdr_val) not in ("",):
        # 目标格有内容：判断是不是表头（同行其它列有文字）
        row_has_labels = sum(1 for c in range(1, dst.max_column + 1)
                             if isinstance(dst.cell(t1, c).value, str) and dst.cell(t1, c).value)
        if row_has_labels >= 2:
            t1 += 1

    seen, out = set(), []
    for r in range(r1, r2 + 1):
        v = src.cell(r, sc).value
        if v in (None, ""):
            continue
        if v in seen:
            continue
        seen.add(v)
        out.append(v)
    out.sort(key=lambda x: str(x))
    for i, v in enumerate(out):
        dst.cell(t1 + i, tc).value = v
    done.append(f"[{dst.title}] {op['col']}{t1}:{op['col']}{t1 + len(out) - 1} 去重写入 {len(out)} 个值（源 {src.title}!{op['sourceCol']}）: {out}"[:110])


# ---------------- 高级操作（GUI 观感类） ----------------
def norm_color(c, default=None):
    """'FF0000' / '#FF0000' / 'FFFF0000' → 'FFFF0000'（openpyxl 要 ARGB）"""
    if not c:
        return default
    s = str(c).strip().lstrip("#").upper()
    if len(s) == 6:
        return "FF" + s
    if len(s) == 8:
        return s
    return default


def op_cond_format_pattern(wb, op):
    """条件格式 + 图案填充（如「高于平均值 → 红色细水平条纹」）。
    写的是 dxf 里的 patternFill，Excel 正常渲染；LibreOffice 会把图案降级成纯色，属 LO 限制。"""
    from openpyxl.formatting.rule import Rule
    from openpyxl.styles.differential import DifferentialStyle
    from openpyxl.styles import PatternFill

    ws = get_sheet(wb, op["sheet"])
    rng = str(op["range"]).replace("：", ":")
    pf = PatternFill(
        patternType=op.get("patternType") or "lightHorizontal",
        fgColor=norm_color(op.get("fgColor"), "FFFF0000"),
        bgColor=norm_color(op.get("bgColor"), "FFFFFFFF"),
    )
    dxf = DifferentialStyle(fill=pf)

    rtype = str(op.get("ruleType") or "aboveAverage").lower()
    if rtype in ("aboveaverage", "above_average"):
        rule = Rule(type="aboveAverage", dxf=dxf)
        rule.aboveAverage = True
        rule.equalAverage = bool(op.get("equalAverage", False))
    elif rtype in ("cellis", "cell_is"):
        formula = op.get("formula") or ["0"]
        if isinstance(formula, str):
            formula = [formula]
        rule = Rule(
            type="cellIs",
            operator=op.get("operator") or "greaterThan",
            formula=[str(x).lstrip("=") for x in formula],
            dxf=dxf,
        )
    else:  # expression
        formula = op.get("formula") or ["TRUE"]
        if isinstance(formula, str):
            formula = [formula]
        rule = Rule(type="expression", formula=[str(x).lstrip("=") for x in formula], dxf=dxf)

    ws.conditional_formatting.add(rng, rule)
    done.append(f"[{ws.title}] 条件格式 {rng}（{rtype} + 图案 {op.get('patternType') or 'lightHorizontal'}）")


def op_pivot_table(wb, op):
    """创建数据透视表。openpyxl 能构建完整 OOXML，配 refreshOnLoad 让 Excel 打开时自动刷新。"""
    from openpyxl.pivot.cache import CacheDefinition, CacheField, CacheSource, WorksheetSource
    from openpyxl.pivot.table import TableDefinition, PivotField, Location, DataField

    dst = get_sheet(wb, op["sheet"])
    src = get_sheet(wb, op.get("sourceSheet") or op["sheet"])

    ref = op.get("sourceRef")
    if not ref:
        ref = f"A1:{get_column_letter(src.max_column)}{src.max_row}"
    ref = str(ref).replace("：", ":")

    cols = op.get("columns")
    if not cols:
        # 没给列定义就从源区域表头行自动取
        p = re.match(r"([A-Z]+)(\d+):([A-Z]+)(\d+)", ref.upper())
        c1, r1 = cell_col(p.group(1)), int(p.group(2))
        c2 = cell_col(p.group(3))
        cols = []
        for c in range(c1, c2 + 1):
            name = src.cell(r1, c).value
            cols.append({"col": get_column_letter(c), "name": str(name) if name else f"列{c - c1 + 1}"})
    names = [str(c["name"]) for c in cols]
    idx_of = {str(c["col"]).upper(): i + 1 for i, c in enumerate(cols)}

    row_spec = op.get("rowField") or {}
    row_idx = idx_of.get(str(row_spec.get("col", "")).upper())
    if not row_idx:
        row_idx = 1  # 兜底取第一列

    data_specs = op.get("dataFields") or []
    if not data_specs and len(cols) > 1:
        data_specs = [{"col": cols[-1]["col"], "func": "sum"}]

    loc_ref = op.get("location") or op.get("targetRef") or "A1"
    loc_ref = str(loc_ref).replace("：", ":")
    if ":" not in loc_ref:
        # 只给了起点，按「1 个行字段 + N 个数据字段」估一个范围
        m = re.match(r"([A-Z]+)(\d+)", loc_ref.upper())
        c0 = cell_col(m.group(1))
        r0 = int(m.group(2))
        span = 1 + len(data_specs)
        loc_ref = f"{get_column_letter(c0)}{r0}:{get_column_letter(c0 + span - 1)}{r0 + 8}"

    p = re.match(r"([A-Z]+)(\d+):([A-Z]+)(\d+)", ref.upper())
    record_count = max(0, int(p.group(4)) - int(p.group(2)))

    cache = CacheDefinition(
        cacheSource=CacheSource(
            type="worksheet",
            worksheetSource=WorksheetSource(ref=ref, sheet=src.title),
        ),
        cacheFields=[CacheField(name=n) for n in names],
        recordCount=record_count,
        refreshOnLoad=True,
    )

    pt = TableDefinition(
        name=op.get("name") or f"pvt_{dst.title[:6]}",
        cacheId=1,
        dataCaption="值",
        location=Location(ref=loc_ref, firstHeaderRow=1, firstDataRow=2, firstDataCol=1),
        pivotFields=[PivotField(showAll=False) for _ in names],
    )
    pt.pivotFields[row_idx - 1].axis = "axisRow"
    pt.rowFields = [row_idx]

    dfs = []
    for i, d in enumerate(data_specs):
        di = idx_of.get(str(d.get("col", "")).upper())
        if not di:
            continue
        func = str(d.get("func") or "sum").lower()
        label = d.get("name") or f"{'求和项' if func == 'sum' else func}:{names[di - 1]}"
        dfs.append(DataField(fld=di, name=label, subtotal=func, baseField=0, baseItem=0))
        pt.pivotFields[di - 1].dataField = True
    pt.dataFields = dfs
    pt.cache = cache
    dst.add_pivot(pt)
    done.append(f"[{dst.title}] 数据透视表 → {loc_ref}（行:{names[row_idx-1]}，值:{len(dfs)} 项）")


def op_chart3d(wb, op):
    """三维图 / 普通图：标题、图例位置、背景墙图案填充、锚定到区域。"""
    from openpyxl.chart import BarChart3D, BarChart, PieChart3D, LineChart3D, Reference
    from openpyxl.chart.shapes import GraphicalProperties
    from openpyxl.drawing.fill import PatternFillProperties, ColorChoice

    ws = get_sheet(wb, op["sheet"])
    kind = str(op.get("chartType") or "column3d").lower()

    if "pie" in kind:
        ch = PieChart3D()
    elif "line" in kind:
        ch = LineChart3D()
    elif "3d" in kind:
        ch = BarChart3D()
    else:
        ch = BarChart()

    if hasattr(ch, "type"):
        ch.type = "bar" if kind.startswith("bar") else "col"
    if hasattr(ch, "grouping"):
        ch.grouping = "clustered"

    if op.get("title"):
        ch.title = op["title"]

    def ref_of(spec, need_header):
        r = str(spec).replace("：", ":").upper()
        m = re.match(r"([A-Z]+)(\d+):([A-Z]+)(\d+)", r)
        c1, r1, c2, r2 = cell_col(m.group(1)), int(m.group(2)), cell_col(m.group(3)), int(m.group(4))
        if need_header and op.get("titlesFromData", True) and r1 > 1:
            r1 -= 1
        return Reference(ws, min_col=c1, min_row=r1, max_col=c2, max_row=r2)

    if op.get("dataRef"):
        ch.add_data(ref_of(op["dataRef"], True), titles_from_data=bool(op.get("titlesFromData", True)))
    if op.get("catsRef"):
        ch.set_categories(ref_of(op["catsRef"], False))
    if op.get("legendPos") is not None and ch.legend is not None:
        ch.legend.position = op["legendPos"]

    # 背景墙图案填充
    if op.get("backWallPattern"):
        pfp = PatternFillProperties(prst=op["backWallPattern"])
        pfp.fgClr = ColorChoice(srgbClr=norm_color(op.get("backWallFg"), "FF000000")[2:])
        pfp.bgClr = ColorChoice(srgbClr=norm_color(op.get("backWallBg"), "FFFFFFFF")[2:])
        gp = GraphicalProperties()
        gp.pattFill = pfp
        try:
            ch.backWall.spPr = gp
        except Exception:
            pass

    anchor = str(op.get("anchor") or "I22").replace("：", ":")
    if ":" in anchor:
        # 给了区域：锚在左上角，按行列尺寸估宽高（Excel 尺寸单位 cm）
        m = re.match(r"([A-Z]+)(\d+):([A-Z]+)(\d+)", anchor.upper())
        a_cell = f"{m.group(1)}{m.group(2)}"
        c1, r1, c2, r2 = cell_col(m.group(1)), int(m.group(2)), cell_col(m.group(3)), int(m.group(4))
        width_cm = 0.0
        for c in range(c1, c2 + 1):
            w = ws.column_dimensions[get_column_letter(c)].width or 8.43
            width_cm += w * 7 / 96 * 2.54 + 0.05
        height_cm = 0.0
        for r in range(r1, r2 + 1):
            h = ws.row_dimensions[r].height or 15
            height_cm += h / 72 * 2.54
        if width_cm > 1:
            ch.width = round(min(width_cm, 60), 2)
        if height_cm > 1:
            ch.height = round(min(height_cm, 40), 2)
    else:
        a_cell = anchor
    ws.add_chart(ch, a_cell)
    done.append(f"[{ws.title}] 图表「{op.get('title') or ''}」→ {anchor}（{kind}）")


def op_table_style(wb, op):
    """套用表格样式。mode=range 时模拟「套用后转普通区域」：写静态填充+边框，不留 Table 对象。"""
    from openpyxl.worksheet.table import Table, TableStyleInfo
    from openpyxl.styles import PatternFill, Font, Border, Side, Alignment

    ws = get_sheet(wb, op["sheet"])
    rng = str(op["range"]).replace("：", ":")
    p = parse_range(rng)
    if not p:
        failed.append(f"table_style 区域无效: {rng}")
        return
    c1, r1, c2, r2 = p
    mode = str(op.get("mode") or "range").lower()

    if mode == "table":
        name = op.get("name") or f"tbl_{r1}_{c1}"
        t = Table(displayName=re.sub(r"[^A-Za-z0-9_]", "_", name), ref=rng)
        t.tableStyleInfo = TableStyleInfo(
            name=op.get("styleName") or "TableStyleMedium2",
            showFirstColumn=False, showLastColumn=False,
            showRowStripes=bool(op.get("banded", True)), showColumnStripes=False,
        )
        ws.add_table(t)
        done.append(f"[{ws.title}] 套用表格样式 {rng}（保留表格对象）")
        return

    # 转普通区域：用静态格式模拟条纹
    head_fill = PatternFill("solid", fgColor=norm_color(op.get("headerColor"), "FF4472C4"))
    head_font = Font(bold=True, color=norm_color(op.get("headerFontColor"), "FFFFFFFF"))
    band_fill = PatternFill("solid", fgColor=norm_color(op.get("bandColor"), "FFD9E2F3"))
    thin = Side(style="thin", color="FFBFBFBF")
    border = Border(left=thin, right=thin, top=thin, bottom=thin)
    banded = bool(op.get("banded", True))
    for r in range(r1, r2 + 1):
        for c in range(c1, c2 + 1):
            cell = ws.cell(r, c)
            cell.border = border
            if r == r1:
                cell.fill = head_fill
                cell.font = head_font
                cell.alignment = Alignment(horizontal="center", vertical="center")
            elif banded and (r - r1) % 2 == 0:
                cell.fill = band_fill
    done.append(f"[{ws.title}] 套用表格样式 {rng} 并转为普通区域（静态条纹）")


def op_cell_style(wb, op):
    """内置单元格样式（如「标题 2」）。Excel 内置样式名中文/英文都要认。"""
    from openpyxl.styles import Font, Alignment, PatternFill

    ws = get_sheet(wb, op["sheet"])
    rng = str(op["range"]).replace("：", ":")
    p = parse_range(rng)
    if not p:
        failed.append(f"cell_style 区域无效: {rng}")
        return
    c1, r1, c2, r2 = p
    want = str(op.get("style") or "").strip()

    # 内置样式：Excel 的「标题 2」= 18pt 深蓝字、无填充
    presets = {
        "标题1": dict(size=24, bold=True, color="FF000000"),
        "标题 1": dict(size=24, bold=True, color="FF000000"),
        "标题2": dict(size=18, bold=True, color="FF1F4E79"),
        "标题 2": dict(size=18, bold=True, color="FF1F4E79"),
        "标题3": dict(size=14, bold=True, color="FF1F4E79"),
        "标题 3": dict(size=14, bold=True, color="FF1F4E79"),
        "好": dict(size=11, bold=True, color="FF006100", fill="FFC6EFCE"),
        "差": dict(size=11, bold=True, color="FF9C0006", fill="FFFFC7CE"),
    }
    cfg = presets.get(want)
    if not cfg:
        # 未知样式名：按给定参数或默认加粗处理
        cfg = dict(
            size=float(op.get("size") or 12),
            bold=bool(op.get("bold", True)),
            color=norm_color(op.get("color"), "FF000000"),
            fill=norm_color(op.get("fill"), None),
        )

    for r in range(r1, r2 + 1):
        for c in range(c1, c2 + 1):
            cell = ws.cell(r, c)
            cell.font = Font(
                name=op.get("fontName") or "等线",
                size=cfg.get("size", 11),
                bold=cfg.get("bold", False),
                color=cfg.get("color", "FF000000"),
            )
            if cfg.get("fill"):
                cell.fill = PatternFill("solid", fgColor=cfg["fill"])
            # 关键：不要覆盖已有的水平对齐。题目常要求「合并后居中」+「套用标题样式」，
            # 两步作用在同一格上，后一步把 center 改成 left 就白做了。
            cur = cell.alignment
            cell.alignment = Alignment(
                horizontal=cur.horizontal or "left",
                vertical=cur.vertical or "center",
                wrap_text=cur.wrap_text or False,
            )
    done.append(f"[{ws.title}] {rng} 套用单元格样式「{want}」")


def op_merge_range(wb, op):
    ws = get_sheet(wb, op["sheet"])
    rng = str(op["range"]).replace("：", ":")
    ws.merge_cells(rng)
    p = re.match(r"([A-Z]+)(\d+)", rng.upper())
    # 合并后必须重新取左上角单元格再设对齐——merge_cells 会重建 MergedCell，
    # 之前的 alignment 赋值会丢（实测合并后读回来是 left）
    cell = ws.cell(int(p.group(2)), cell_col(p.group(1)))
    cell.alignment = Alignment(
        horizontal=op.get("halign") or "center",
        vertical=op.get("valign") or "center",
        wrap_text=bool(op.get("wrapText", False)),
    )
    done.append(f"[{ws.title}] 合并居中 {rng}")


def op_fill_lookup(wb, op):
    ws = get_sheet(wb, op["sheet"])
    lk = get_sheet(wb, op["lookupSheet"])
    kc = cell_col(op["keyCol"])
    tc = cell_col(op["targetCol"])
    r1 = int(op.get("startRow") or 2)
    r2 = int(op.get("endRow") or ws.max_row)
    src = f"'{lk.title}'!$A$2:$B${lk.max_row}"
    kL, tL = get_column_letter(kc), get_column_letter(tc)
    n = 0
    for r in range(r1, r2 + 1):
        if ws.cell(r, kc).value in (None, ""):
            continue
        ws.cell(r, tc).value = f"=VLOOKUP({kL}{r},{src},2,0)"
        n += 1
    done.append(f"[{ws.title}] {tL}{r1}:{tL}{r2} VLOOKUP 自「{lk.title}」（{n} 行）")


def op_set_formula(wb, op):
    ws = get_sheet(wb, op["sheet"])
    tc = cell_col(op["col"])
    r1 = int(op.get("startRow") or 2)
    r2 = int(op.get("endRow") or ws.max_row)
    n = 0
    for r in range(r1, r2 + 1):
        if op.get("formula"):
            raw = str(op["formula"])
            if "{row}" in raw:
                f = raw.replace("{row}", str(r))
                # template 里其他 {colX} 占位也替换
                for k, v in op.items():
                    if k.startswith("col") and k != "col":
                        f = f.replace("{%s}" % k, str(v))
            else:
                # 单行公式但目标是多行：按相对行平移
                f = remap_formula_row(raw, r1, r) if r1 != r2 else raw
        elif op.get("template"):
            f = str(op["template"]).replace("{row}", str(r))
            for k, v in op.items():
                if k.startswith("col") and k != "col":
                    f = f.replace("{%s}" % k, str(v))
        else:
            failed.append(f"set_formula 缺少 formula/template: {op}")
            return
        ws.cell(r, tc).value = f
        n += 1
    done.append(f"[{ws.title}] {op['col']}{r1}:{op['col']}{r2} 写公式（{n} 行）")


def op_number_format(wb, op):
    ws = get_sheet(wb, op["sheet"])
    rng = str(op["range"]).replace("：", ":")
    m = re.match(r"([A-Z]+)(\d+):([A-Z]+)(\d+)", rng.upper())
    c1, r1 = cell_col(m.group(1)), int(m.group(2))
    c2, r2 = cell_col(m.group(3)), int(m.group(4))
    fmt = op.get("format") or "0"
    for r in range(r1, r2 + 1):
        for c in range(c1, c2 + 1):
            ws.cell(r, c).number_format = fmt
    done.append(f"[{ws.title}] {rng} 数字格式 {fmt}")


def op_sort_range(wb, op):
    ws = get_sheet(wb, op["sheet"])
    hr = int(op.get("headerRow") or 1)
    keys = op.get("keys") or []
    if not keys:
        failed.append("sort_range 没有 keys")
        return
    cols = [(cell_col(k["col"]), (k.get("order") or "asc").lower()) for k in keys]

    body = []
    for r in range(hr + 1, ws.max_row + 1):
        vals = [ws.cell(r, c).value for c in range(1, ws.max_column + 1)]
        if all(v in (None, "") for v in vals):
            continue
        body.append((r, vals))
    if not body:
        failed.append(f"[{ws.title}] 排序区没有数据")
        return

    def single(vals, idx):
        v = vals[idx]
        if v in (None, ""):
            return (1, 0, "")
        if isinstance(v, (int, float)):
            return (0, 0, v)
        return (0, 1, str(v))

    for c, order in reversed(cols):
        body.sort(key=lambda it, i=c - 1: single(it[1], i), reverse=(order == "desc"))

    for i, (old_row, vals) in enumerate(body):
        new_row = hr + 1 + i
        for c in range(1, ws.max_column + 1):
            v = vals[c - 1]
            if isinstance(v, str) and v.startswith("="):
                v = remap_formula_row(v, old_row, new_row)
            ws.cell(new_row, c).value = v
    desc = " + ".join(f"{k['col']}{'降' if (k.get('order') or '').lower() == 'desc' else '升'}" for k in keys)
    done.append(f"[{ws.title}] 排序 {len(body)} 行（{desc}）")


def op_set_col_width(wb, op):
    ws = get_sheet(wb, op["sheet"])
    c1, c2 = cell_col(op["colFrom"]), cell_col(op["colTo"])
    val = float(op["width"])
    unit = str(op.get("unit") or "cm").lower()
    width = cm_to_width(val) if unit in ("cm", "厘米") else val
    for c in range(c1, c2 + 1):
        ws.column_dimensions[get_column_letter(c)].width = round(width, 2)
    done.append(f"[{ws.title}] {op['colFrom']}:{op['colTo']} 列宽 {val}{unit}（≈{round(width,2)} 字符）")


def op_print_area(wb, op):
    ws = get_sheet(wb, op["sheet"])
    ws.print_area = str(op["range"]).replace("：", ":")
    done.append(f"[{ws.title}] 打印区域 {op['range']}")


def op_page_margins(wb, op):
    ws = get_sheet(wb, op["sheet"])
    preset = str(op.get("preset") or "正常")
    vals = MARGIN_PRESETS.get(preset)
    if not vals:
        failed.append(f"未知页边距预设「{preset}」")
        return
    for k, v in vals.items():
        setattr(ws.page_margins, k, v)
    done.append(f"[{ws.title}] 页边距「{preset}」")


def op_print_center(wb, op):
    ws = get_sheet(wb, op["sheet"])
    ws.print_options.horizontalCentered = True
    ws.print_options.verticalCentered = True
    done.append(f"[{ws.title}] 打印水平+垂直居中")


def op_rename_sheet(wb, op):
    ws = get_sheet(wb, op["from"])
    old = ws.title
    ws.title = str(op["to"])
    done.append(f"工作表「{old}」→「{op['to']}」")


def op_save_as(wb, op):
    # 真正的保存由 main 统一做，这里只记录期望文件名
    done.append(f"另存为 {op['filename']}")
    return op["filename"]


HANDLERS = {
    "merge_range": op_merge_range,
    "fill_lookup": op_fill_lookup,
    "set_formula": op_set_formula,
    "set_value": op_set_value,
    "fill_values": op_fill_values,
    "distinct_values": op_distinct_values,
    "number_format": op_number_format,
    "sort_range": op_sort_range,
    "set_col_width": op_set_col_width,
    "print_area": op_print_area,
    "page_margins": op_page_margins,
    "print_center": op_print_center,
    "rename_sheet": op_rename_sheet,
    "save_as": op_save_as,
    "cond_format_pattern": op_cond_format_pattern,
    "pivot_table": op_pivot_table,
    "chart3d": op_chart3d,
    "table_style": op_table_style,
    "cell_style": op_cell_style,
}


def main():
    if len(sys.argv) < 3:
        print(json.dumps({"ok": False, "error": "用法: practical_run.py <计划.json> <素材.xlsx> [输出.xlsx]"}, ensure_ascii=False))
        return
    plan_file, src = sys.argv[1], sys.argv[2]
    plan = json.load(open(plan_file, encoding="utf-8"))
    ops = plan.get("ops") or []

    wb = openpyxl.load_workbook(src)

    want_name = None
    for op in ops:
        h = HANDLERS.get(op.get("op"))
        if not h:
            failed.append(f"未知操作 {op.get('op')}")
            continue
        try:
            r = h(wb, op)
            if op.get("op") == "save_as" and r:
                want_name = r
        except Exception as e:
            failed.append(f"{op.get('op')} 失败: {e}")

    # 输出文件名优先级：显式命令行 > 计划里的 save_as > 「输出.xlsx」
    # 题目要求「另存为 XXX.xlsx」，阅卷看文件名，所以 save_as 必须优先于占位名
    # 目录统一放到素材的上一级（素材通常在「素材文件/」子目录里，成品不该跟着进去）
    out_dir = os.path.dirname(os.path.dirname(src)) if os.path.basename(
        os.path.dirname(src)) in ("素材文件", "素材", "考生文件夹") else os.path.dirname(src)
    if len(sys.argv) > 3:
        dst = sys.argv[3]
    elif want_name:
        dst = os.path.join(out_dir, want_name)
    else:
        dst = os.path.join(out_dir, "输出.xlsx")

    wb.save(dst)

    print(json.dumps({
        "ok": True,
        "src": src,
        "dst": dst,
        "done": done,
        "failed": failed,
        "unsupported": plan.get("unsupported") or [],
        "note": "公式已写入未计算，Excel 打开自动算。unsupported 里的需要在 Excel GUI 手工补。",
    }, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
