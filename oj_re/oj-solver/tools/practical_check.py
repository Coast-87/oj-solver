#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""practical_check.py —— 实操题自检

拿「执行后的 xlsx」+「操作计划」+「题目要求原文」，逐条核对：
  题目要求 → 计划里哪些操作覆盖了它 → 这些操作在文件里是否真的生效

输出 JSON：
{
  "ok": true,
  "items": [
     {"req": "（1）将A1:G1合并…", "status": "pass|warn|fail|uncovered",
      "checks": [{"op": "merge_range", "ok": true, "detail": "A1:G1 已合并"}]}
  ],
  "summary": {"pass": n, "warn": n, "fail": n, "uncovered": n},
  "extra": {"charts": 1, "pivots": 1, "condFormats": 3, "sheets": [...]}
}

用法:
    python3 -I practical_check.py <结果.xlsx> <plan.json> [要求.txt]
"""
import json
import re
import sys
import zipfile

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
except ImportError:
    print(json.dumps({"ok": False, "error": "openpyxl 未安装"}, ensure_ascii=False))
    sys.exit(0)

MARGIN_PRESETS = {
    "正常": 0.7,
    "宽": 1.0,
    "窄": 0.25,
}


def cell_col(letter):
    return column_index_from_string(str(letter).upper())


def parse_range(rng):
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


def get_sheet(wb, name):
    """按名字找表。注意：计划里的 sheet 名可能是「改名之前」的，
    改名操作执行后旧名就没了。找不到时依次退：原样 → 归一化 → 子串 → 主表。"""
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
    # 旧名（改名后）：常见情况 Sheet1 → 新名，取第一张表兜底
    if n in ("sheet1", "sheet2", "sheet3") or n.startswith("sheet"):
        idx = int(re.sub(r"\D", "", n) or "1") - 1
        if 0 <= idx < len(wb.worksheets):
            return wb.worksheets[idx]
    return None


# ---------------- 逐操作校验 ----------------
def chk_merge_range(wb, op, ctx):
    ws = get_sheet(wb, op.get("sheet"))
    if ws is None:
        return False, f"找不到工作表 {op.get('sheet')}"
    want = str(op["range"]).replace("：", ":").upper()
    got = [str(r).upper() for r in ws.merged_cells.ranges]
    if want in got:
        c = ws.cell(parse_range(want)[1], parse_range(want)[0])
        halign = c.alignment.horizontal
        return True, f"{want} 已合并" + (f"，对齐={halign}" if halign else "，对齐未设置")
    return False, f"{want} 未合并（现有合并区: {got or '无'}）"


def chk_fill_lookup(wb, op, ctx):
    ws = get_sheet(wb, op.get("sheet"))
    if ws is None:
        return False, "找不到工作表"
    tc = cell_col(op["targetCol"])
    r1 = int(op.get("startRow") or 2)
    r2 = int(op.get("endRow") or ws.max_row)
    n = hit = 0
    for r in range(r1, r2 + 1):
        v = ws.cell(r, tc).value
        if v in (None, ""):
            continue
        n += 1
        if isinstance(v, str) and "VLOOKUP" in v.upper():
            hit += 1
    if n == 0:
        return False, f"{op['targetCol']}{r1}:{op['targetCol']}{r2} 全是空的"
    if hit == n:
        return True, f"{op['targetCol']}{r1}:{op['targetCol']}{r2} 共 {n} 行，全部是 VLOOKUP 公式"
    return (hit > 0), f"{n} 行里有 {hit} 行是 VLOOKUP 公式"


def chk_set_formula(wb, op, ctx):
    ws = get_sheet(wb, op.get("sheet"))
    if ws is None:
        return False, "找不到工作表"
    tc = cell_col(op["col"])
    r1 = int(op.get("startRow") or 2)
    r2 = int(op.get("endRow") or ws.max_row)
    total = 0
    nf = 0
    sample = ""
    for r in range(r1, r2 + 1):
        total += 1
        v = ws.cell(r, tc).value
        if isinstance(v, str) and v.startswith("="):
            nf += 1
            if not sample:
                sample = v
    if total == 0:
        return False, "区间为空"
    if nf == total:
        return True, f"{op['col']}{r1}:{op['col']}{r2} 共 {total} 行公式，样例 {sample[:50]}"
    return (nf > 0), f"{total} 行里有 {nf} 行写入了公式"


def chk_set_value(wb, op, ctx):
    ws = get_sheet(wb, op.get("sheet"))
    if ws is None:
        return False, "找不到工作表"
    ref = str(op["cell"]).replace("：", ":")
    got = ws[ref].value
    want = op.get("formula") or op.get("value")
    if got is None or got == "":
        return False, f"{ref} 是空的"
    if str(got).strip() == str(want).strip():
        return True, f"{ref} = {str(got)[:30]}"
    return False, f"{ref} 实际是 {str(got)[:30]}，期望 {str(want)[:30]}"


def chk_fill_values(wb, op, ctx):
    ws = get_sheet(wb, op.get("sheet"))
    if ws is None:
        return False, "找不到工作表"
    tc = cell_col(op["col"])
    r1 = int(op.get("startRow") or 2)
    vals = op.get("values") or []
    ok = 0
    for i, v in enumerate(vals):
        got = ws.cell(r1 + i, tc).value
        if got is not None and str(got).strip() == str(v).strip():
            ok += 1
    return (ok == len(vals) and ok > 0), f"{ok}/{len(vals)} 个值写入正确"


def chk_distinct_values(wb, op, ctx):
    ws = get_sheet(wb, op.get("sheet"))
    if ws is None:
        return False, "找不到工作表"
    tc = cell_col(op["col"])
    r1 = int(op.get("startRow") or 2)
    got = []
    for r in range(r1, min(r1 + 30, ws.max_row + 1)):
        v = ws.cell(r, tc).value
        if v in (None, ""):
            break
        got.append(str(v))
    if not got:
        return False, f"{op['col']}{r1} 起没有写入任何值"
    return True, f"写入了 {len(got)} 个：{'/'.join(got[:6])}"


def chk_number_format(wb, op, ctx):
    ws = get_sheet(wb, op.get("sheet"))
    if ws is None:
        return False, "找不到工作表"
    p = parse_range(op["range"])
    if not p:
        return False, "区域无效"
    want = op.get("format") or "0"
    c1, r1, c2, r2 = p
    matched = 0
    total = 0
    for r in range(r1, r2 + 1):
        for c in range(c1, c2 + 1):
            total += 1
            if ws.cell(r, c).number_format == want:
                matched += 1
    return (matched == total), f"{matched}/{total} 个单元格格式为 {want}"


def chk_sort_range(wb, op, ctx):
    ws = get_sheet(wb, op.get("sheet"))
    if ws is None:
        return False, "找不到工作表"
    hr = int(op.get("headerRow") or 1)
    keys = op.get("keys") or []
    if not keys:
        return False, "计划里没有排序键"
    cols = [(cell_col(k["col"]), (k.get("order") or "asc").lower()) for k in keys]

    rows = []
    for r in range(hr + 1, ws.max_row + 1):
        vals = [ws.cell(r, c).value for c in range(1, ws.max_column + 1)]
        if all(v in (None, "") for v in vals):
            continue
        rows.append(vals)
    if len(rows) < 2:
        return False, "数据行不足，无法判断"

    defects = []
    for i in range(1, len(rows)):
        prev, cur = rows[i - 1], rows[i]
        decided = False
        for c, order in cols:
            a, b = prev[c - 1], cur[c - 1]
            if a == b:
                continue
            try:
                less = a < b
            except TypeError:
                less = str(a) < str(b)
            if order == "asc" and not less:
                defects.append(f"第{i + hr}行 {a} > {b} 违反升序")
            elif order == "desc" and less:
                defects.append(f"第{i + hr}行 {a} < {b} 违反降序")
            decided = True
            break
        if not decided:
            continue
    if not defects:
        desc = "/".join("{}{}".format(k["col"], k["order"]) for k in keys)
        return True, f"{len(rows)} 行排序正确（{desc}）"
    return False, f"{len(defects)} 处乱序，例：{defects[0]}"


def chk_set_col_width(wb, op, ctx):
    ws = get_sheet(wb, op.get("sheet"))
    if ws is None:
        return False, "找不到工作表"
    c1, c2 = cell_col(op["colFrom"]), cell_col(op["colTo"])
    val = float(op["width"])
    unit = str(op.get("unit") or "cm").lower()
    want = (val / 2.54 * 96 - 5) / 7 if unit in ("cm", "厘米") else val
    got = []
    for c in range(c1, c2 + 1):
        w = ws.column_dimensions[get_column_letter(c)].width
        got.append(w)
    if all(w is not None and abs(w - want) < max(1.0, want * 0.05) for w in got):
        return True, f"{op['colFrom']}:{op['colTo']} 宽度 {got[0]:.1f}（目标 {want:.1f}）"
    return False, f"实际宽度 {got}，目标 {want:.1f}"


def chk_print_area(wb, op, ctx):
    ws = get_sheet(wb, op.get("sheet"))
    if ws is None:
        return False, "找不到工作表"
    pa = ws.print_area
    if not pa:
        return False, "未设置打印区域"
    # openpyxl 返回的是 "'表名'!$L$2:$P$12" 这种形式，去掉引号/美元符再比
    norm = lambda s: re.sub(r"[\\s$'\"\[\]]", "", str(s)).upper()
    pa_s = norm(pa)
    want = norm(str(op["range"]).replace("：", ":"))
    return (want in pa_s or pa_s.endswith(want)), f"打印区域 = {pa}"


def chk_page_margins(wb, op, ctx):
    ws = get_sheet(wb, op.get("sheet"))
    if ws is None:
        return False, "找不到工作表"
    preset = str(op.get("preset") or "正常")
    want = MARGIN_PRESETS.get(preset)
    if want is None:
        return False, f"未知预设 {preset}"
    got = ws.page_margins.left
    return (abs(got - want) < 0.05), f"左边距 {got}（{preset} 预设应为 {want}）"


def chk_print_center(wb, op, ctx):
    ws = get_sheet(wb, op.get("sheet"))
    if ws is None:
        return False, "找不到工作表"
    h, v = ws.print_options.horizontalCentered, ws.print_options.verticalCentered
    return (bool(h) and bool(v)), f"水平={h} 垂直={v}"


def chk_rename_sheet(wb, op, ctx):
    to = str(op["to"])
    if to in wb.sheetnames:
        return True, f"工作表已命名为「{to}」"
    return False, f"没有「{to}」，现有 {wb.sheetnames}"


def chk_save_as(wb, op, ctx):
    name = str(op.get("filename") or "")
    dst = ctx.get("dst") or ""
    import os
    if dst and os.path.basename(dst) == name:
        return True, f"已保存为 {name}"
    if dst:
        return False, f"输出文件名是 {os.path.basename(dst)}，题目要求 {name}"
    return True, f"计划要求另存为 {name}（以实际输出为准）"


def chk_cond_format_pattern(wb, op, ctx):
    ws = get_sheet(wb, op.get("sheet"))
    if ws is None:
        return False, "找不到工作表"
    want_rng = str(op["range"]).replace("：", ":").upper()
    want_pt = str(op.get("patternType") or "lightHorizontal")
    for cf in ws.conditional_formatting:
        if str(cf.sqref).upper() != want_rng:
            continue
        for rule in cf.rules:
            fill = rule.dxf.fill if rule.dxf else None
            if fill and fill.patternType == want_pt:
                return True, f"{want_rng} 条件格式含图案 {want_pt}（规则 {rule.type}）"
    # 有规则但图案不对
    for cf in ws.conditional_formatting:
        if str(cf.sqref).upper() == want_rng:
            pts = [(r.dxf.fill.patternType if r.dxf and r.dxf.fill else None) for r in cf.rules]
            return False, f"{want_rng} 有条件格式但图案是 {pts}，期望 {want_pt}"
    return False, f"{want_rng} 没有条件格式"


def chk_table_style(wb, op, ctx):
    ws = get_sheet(wb, op.get("sheet"))
    if ws is None:
        return False, "找不到工作表"
    p = parse_range(op["range"])
    if not p:
        return False, "区域无效"
    c1, r1, c2, r2 = p
    head = ws.cell(r1, c1)
    hfill = head.fill.fgColor.rgb if head.fill and head.fill.fgColor else None
    has_border = bool(head.border and head.border.left and head.border.left.style)
    band = False
    if r2 > r1 + 1:
        b = ws.cell(r1 + 2 if (r1 + 2) <= r2 else r1 + 1, c1)
        band = bool(b.fill and b.fill.patternType)
    if hfill and hfill not in ("00000000",) and has_border:
        return True, f"表头已着色 {hfill}、有边框" + ("，有隔行条纹" if band else "")
    return False, f"表头样式未生效（fill={hfill}, border={has_border}）"


def chk_chart3d(wb, op, ctx):
    ws = get_sheet(wb, op.get("sheet"))
    if ws is None:
        return False, "找不到工作表"
    n = len(getattr(ws, "_charts", []) or [])
    if n > 0:
        ch = ws._charts[-1]
        title = ""
        try:
            title = ch.title.tx.rich.p[0].r[0].t if ch.title else ""
        except Exception:
            title = "(标题结构复杂)"
        kind = type(ch).__name__
        return True, f"{ws.title} 有 {n} 个图表，最后一个 {kind}，标题「{title}」"
    return False, "工作表里没有图表"


def chk_pivot_table(wb, op, ctx):
    dst = get_sheet(wb, op.get("sheet"))
    if dst is None:
        return False, "找不到工作表"
    path = ctx.get("path")
    has = False
    if path:
        try:
            z = zipfile.ZipFile(path)
            has = any("pivotTables/pivotTable" in n for n in z.namelist())
        except Exception:
            has = False
    if has:
        return True, f"文件内含数据透视表，放在「{dst.title}」{op.get('location')}"
    return False, "文件里找不到 pivotTable XML"


def chk_cell_style(wb, op, ctx):
    ws = get_sheet(wb, op.get("sheet"))
    if ws is None:
        return False, "找不到工作表"
    p = parse_range(op["range"])
    if not p:
        return False, "区域无效"
    c = ws.cell(p[1], p[0])
    size = c.font.size
    bold = c.font.bold
    style = str(op.get("style") or "")
    expect_size = {"标题1": 24, "标题 1": 24, "标题2": 18, "标题 2": 18,
                   "标题3": 14, "标题 3": 14}.get(style)
    if expect_size and size and abs(float(size) - expect_size) < 0.6 and bold:
        return True, f"{op['range']} 字号 {size} 加粗（{style}）"
    if bold or size:
        return True, f"{op['range']} 字号 {size} 加粗={bold}"
    return False, f"{op['range']} 没有应用样式"


CHECKS = {
    "merge_range": chk_merge_range,
    "fill_lookup": chk_fill_lookup,
    "set_formula": chk_set_formula,
    "set_value": chk_set_value,
    "fill_values": chk_fill_values,
    "distinct_values": chk_distinct_values,
    "number_format": chk_number_format,
    "sort_range": chk_sort_range,
    "set_col_width": chk_set_col_width,
    "print_area": chk_print_area,
    "page_margins": chk_page_margins,
    "print_center": chk_print_center,
    "rename_sheet": chk_rename_sheet,
    "save_as": chk_save_as,
    "cond_format_pattern": chk_cond_format_pattern,
    "table_style": chk_table_style,
    "chart3d": chk_chart3d,
    "pivot_table": chk_pivot_table,
    "cell_style": chk_cell_style,
}


def match_score(req, op_req):
    """要求条目 vs op 的 req 标签 的匹配分。0 = 不匹配。

    LLM 给的 req 通常是原文的截取或轻微改写，所以不能要求字符串相等。
    用两路证据：
      ① 公共子串长度（去标点后，最长公共子串）
      ② 共享的关键 token（区域、列名、函数名、中文词组）
    """
    a = re.sub(r"[\s（）()、，。:：\"'“”‘’%]", "", str(req)).lower()
    b = re.sub(r"[\s（）()、，。:：\"'“”‘’%]", "", str(op_req)).lower()
    if not a or not b:
        return 0
    if b in a or a in b:
        return 100 + min(len(a), len(b))

    # 最长公共子串
    best = 0
    la, lb = len(a), len(b)
    prev = [0] * (lb + 1)
    for i in range(1, la + 1):
        cur = [0] * (lb + 1)
        for j in range(1, lb + 1):
            if a[i - 1] == b[j - 1]:
                cur[j] = prev[j - 1] + 1
                if cur[j] > best:
                    best = cur[j]
        prev = cur

    # 关键 token：单元格区域、函数名、中文关键字
    toks = set(re.findall(r"[a-z]+\d+:[a-z]+\d+|[a-z]+\d+|vlookup|sumif|countif|averageif|round|if", b))
    toks |= set(re.findall(r"[\u4e00-\u9fa5]{2,6}", b))
    hit = sum(1 for t in toks if t and t in a)
    score = best * 2 + hit * 6
    return score


MATCH_THRESHOLD = 18


def split_requirements(text):
    """把要求原文拆成条目。以（1）/(1)/1./一、这类编号为界。"""
    lines = [l.strip() for l in text.split("\n") if l.strip()]
    items = []
    for l in lines:
        if l.endswith("：") or l.endswith(":"):
            continue
        if len(l) < 8:
            continue
        items.append(l)
    return items


def main():
    if len(sys.argv) < 3:
        print(json.dumps({"ok": False, "error": "用法: practical_check.py <结果.xlsx> <plan.json> [要求.txt]"}, ensure_ascii=False))
        return
    path, plan_file = sys.argv[1], sys.argv[2]
    req_file = sys.argv[3] if len(sys.argv) > 3 else None

    plan = json.load(open(plan_file, encoding="utf-8"))
    ops = plan.get("ops") or []
    wb = openpyxl.load_workbook(path)
    ctx = {"path": path, "dst": path}

    # 每条 op 单独验
    op_results = []
    for op in ops:
        fn = CHECKS.get(op.get("op"))
        if not fn:
            op_results.append({"op": op.get("op"), "ok": False, "detail": "未知操作，未校验",
                               "req": op.get("req", "")})
            continue
        try:
            ok, detail = fn(wb, op, ctx)
        except Exception as e:
            ok, detail = False, f"校验异常: {e}"
        op_results.append({"op": op.get("op"), "ok": bool(ok), "detail": detail,
                           "req": str(op.get("req") or "")})

    # 按「要求条目」聚合
    reqs = split_requirements(open(req_file, encoding="utf-8").read()) if req_file else []
    items = []
    used = set()

    # 全局配对：算所有 (要求条目, op) 的匹配分，按分数从高到低分配，
    # 一个 op 只归一个条目，一个条目可收多个 op。
    # 这样避免「先遍历的条目抢走本该属于后面条目的 op」（实测 rename_sheet 被抢进 4 个条目）。
    pairs = []
    for ri, rq in enumerate(reqs):
        for oi, r in enumerate(op_results):
            op_req = r.get("req") or ""
            if not op_req:
                continue
            sc = match_score(rq, op_req)
            if sc >= MATCH_THRESHOLD:
                pairs.append((sc, ri, oi))
    pairs.sort(reverse=True)

    assigned = {}      # ri -> [oi]
    used = set()
    for sc, ri, oi in pairs:
        if oi in used:
            continue
        used.add(oi)
        assigned.setdefault(ri, []).append(oi)

    items = []
    for ri, rq in enumerate(reqs):
        matched = assigned.get(ri, [])
        if not matched:
            items.append({"req": rq, "status": "uncovered", "checks": []})
            continue
        checks = [{"op": op_results[i]["op"], "ok": op_results[i]["ok"], "detail": op_results[i]["detail"]}
                  for i in matched]
        if all(c["ok"] for c in checks):
            st = "pass"
        elif any(c["ok"] for c in checks):
            st = "warn"
        else:
            st = "fail"
        items.append({"req": rq, "status": st, "checks": checks})

    # 计划里没有标 req 的操作，单独列一组
    orphan = [op_results[i] for i in range(len(op_results)) if i not in used and not op_results[i].get("req")]
    if orphan:
        items.append({
            "req": "（计划里未标注对应要求的操作）",
            "status": "pass" if all(o["ok"] for o in orphan) else "warn",
            "checks": [{"op": o["op"], "ok": o["ok"], "detail": o["detail"]} for o in orphan],
        })

    summary = {"pass": 0, "warn": 0, "fail": 0, "uncovered": 0}
    for it in items:
        summary[it["status"]] = summary.get(it["status"], 0) + 1

    # 两个口径必须分开报，否则「18 个操作怎么只过 13 条」会被误读：
    #   ops       = 计划里的原子操作数（一个要求可能拆成多个 op）
    #   reqs      = 题目要求条目数
    #   checks    = 实际回读文件验证的次数
    op_ok = sum(1 for o in op_results if o["ok"])
    summary["ops"] = len(op_results)
    summary["opsOk"] = op_ok
    summary["reqs"] = len(reqs)
    summary["checks"] = sum(len(it["checks"]) for it in items)

    # 额外统计
    total_charts = sum(len(getattr(ws, "_charts", []) or []) for ws in wb.worksheets)
    total_cf = sum(len(list(ws.conditional_formatting)) for ws in wb.worksheets)
    pivots = 0
    try:
        z = zipfile.ZipFile(path)
        pivots = sum(1 for n in z.namelist() if "pivotTables/pivotTable" in n)
    except Exception:
        pass

    print(json.dumps({
        "ok": True,
        "items": items,
        "summary": summary,
        "extra": {
            "sheets": wb.sheetnames,
            "charts": total_charts,
            "pivots": pivots,
            "condFormats": total_cf,
        },
        "unsupported": plan.get("unsupported") or [],
    }, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
