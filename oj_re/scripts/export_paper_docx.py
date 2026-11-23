#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
把题库 JSON 导出成排版好的 .docx（零依赖，直接写 OOXML）。

用法:
    python3 -I export_paper_docx.py <题库.json> <输出.docx>

输入 JSON 结构（与 exports/题库.json 一致）:
    { "meta": {...}, "questions": [ {no,type,score,stem,options:[{key,text,isRight}],
                                     answer,confidence,analysis}, ... ] }
"""
import json
import sys
import zipfile
from datetime import datetime
from xml.sax.saxutils import escape

# ---------- 字色 / 字号 ----------
INK = "1F2328"        # 正文
FAINT = "6B7280"      # 次要信息
BRAND = "B4571F"      # 标题主色
RIGHT = "1B7F3B"      # 正确答案
LINE = "D8DEE6"       # 分隔线

# macOS 上真实存在的字体族；Windows 缺这两个时会回退到系统默认中文字体，中文仍可正常显示
BODY_FONT = "PingFang SC"
HEAD_FONT = "PingFang SC"

W_NS = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'
R_NS = 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"'


def run(text, *, size=21, bold=False, color=INK, font=BODY_FONT, italic=False):
    """size 单位为半磅：21 = 10.5pt（五号）"""
    parts = [f'<w:r><w:rPr>']
    parts.append(f'<w:rFonts w:ascii="{font}" w:hAnsi="{font}" w:eastAsia="{font}"/>')
    if bold:
        parts.append('<w:b/><w:bCs/>')
    if italic:
        parts.append('<w:i/>')
    parts.append(f'<w:color w:val="{color}"/>')
    parts.append(f'<w:sz w:val="{size}"/><w:szCs w:val="{size}"/>')
    parts.append('</w:rPr>')
    # 保留空白：题干里有前后空格
    parts.append(f'<w:t xml:space="preserve">{escape(text)}</w:t></w:r>')
    return "".join(parts)


def para(runs_xml, *, align=None, before=0, after=0, line=320, indent=0,
         hanging=None, border_bottom=False, keep_next=False):
    ppr = ['<w:pPr>']
    if keep_next:
        ppr.append('<w:keepNext/>')
    if border_bottom:
        ppr.append(
            f'<w:pBdr><w:bottom w:val="single" w:sz="6" w:space="4" w:color="{LINE}"/></w:pBdr>'
        )
    sp = f'<w:spacing w:before="{before}" w:after="{after}" w:line="{line}" w:lineRule="auto"/>'
    ppr.append(sp)
    if indent or hanging:
        ppr.append(f'<w:ind w:left="{indent}"' + (f' w:hanging="{hanging}"' if hanging else '') + '/>')
    if align:
        ppr.append(f'<w:jc w:val="{align}"/>')
    ppr.append('</w:pPr>')
    return f'<w:p>{"".join(ppr)}{runs_xml}</w:p>'


def blank(after=120):
    return f'<w:p><w:pPr><w:spacing w:after="{after}" w:line="240" w:lineRule="auto"/></w:pPr></w:p>'


def page_break():
    return '<w:p><w:r><w:br w:type="page"/></w:r></w:p>'


def build_document(data):
    meta = data.get("meta") or {}
    qs = data.get("questions") or []

    exam = meta.get("examName") or "题库"
    session = meta.get("sessionName") or ""
    total = meta.get("totalSubjectNums") or len(qs)
    full = meta.get("paperScore")
    right = meta.get("answerRightNums")
    wrong = meta.get("answerWrongNums")
    counts = meta.get("counts") or {}

    body = []

    # ---------- 封面标题 ----------
    body.append(para(run(exam, size=36, bold=True, color=BRAND, font=HEAD_FONT),
                     align="center", after=80, line=360))
    body.append(para(run("题库导出", size=24, bold=True, color=BRAND, font=HEAD_FONT),
                     align="center", after=200, line=320))

    # ---------- 元信息表 ----------
    rows = [("场次", session or "—"),
            ("题量 / 满分", f"{total} 题 / {full if full is not None else '—'} 分"),
            ("题型分布", "　".join(f"{k} {v} 题" for k, v in counts.items()) or "—"),
            ("考试 ID", str(meta.get("examId") or "—")),
            ("试卷 ID", str(meta.get("paperId") or "—"))]
    if right is not None and wrong is not None:
        rows.append(("判分", f"{right} 对 / {wrong} 错"))
    start, end = meta.get("startAnswerTime"), meta.get("endAnswerTime")
    if start and end:
        rows.append(("作答时间", f"{start} → {end}"))

    for k, v in rows:
        body.append(para(
            run(f"{k}：", size=20, bold=True, color=FAINT, font=HEAD_FONT) +
            run(str(v), size=20, color=INK),
            after=40, line=280))

    body.append(para(run(
        f"导出时间 {datetime.now().strftime('%Y-%m-%d %H:%M')}　"
        f"来源 {meta.get('source') or 'SxzSolver'}",
        size=18, color=FAINT), before=60, after=0, line=280))

    # ---------- 分隔线 ----------
    body.append(para("", before=100, after=100, border_bottom=True))

    # ---------- 题目 ----------
    ORDER = ["单选题", "多选题", "判断题"]
    seen = list(dict.fromkeys([q.get("type") or "未知" for q in qs]))
    types = [t for t in ORDER if t in seen] + [t for t in seen if t not in ORDER]

    circled = "①②③④⑤⑥⑦⑧⑨"

    for ti, t in enumerate(types):
        group = [q for q in qs if (q.get("type") or "未知") == t]
        if not group:
            continue
        if ti > 0:
            body.append(page_break())

        body.append(para(
            run(f"{circled[ti] if ti < len(circled) else '·'}　{t}", size=26, bold=True,
                color=BRAND, font=HEAD_FONT) +
            run(f"　共 {len(group)} 题", size=20, color=FAINT),
            after=80, line=320, border_bottom=True, keep_next=True))

        for q in group:
            no = q.get("no") or ""
            score = q.get("score")
            stem = (q.get("stem") or "").strip()

            head = run(f"{no}. ", size=22, bold=True, color=BRAND, font=HEAD_FONT)
            head += run(stem, size=22, bold=True, color=INK)
            if score not in (None, "", 0):
                head += run(f"　（{score} 分）", size=19, color=FAINT)
            body.append(para(head, before=200, after=60, line=340, keep_next=True))

            # 判断题不列「对/错」伪选项，答案行直接给
            opts = [] if "判断" in t else (q.get("options") or [])
            for o in opts:
                is_right = bool(o.get("isRight"))
                letter = o.get("key") or ""
                text = escape((o.get("text") or "").strip())
                mark = " ✓" if is_right else ""
                col = RIGHT if is_right else INK
                runs = run(f"{letter}. ", size=21, bold=is_right, color=col)
                runs += run(text, size=21, bold=is_right, color=col)
                if mark:
                    runs += run(mark, size=21, bold=True, color=RIGHT)
                body.append(para(runs, indent=420, hanging=0, after=20, line=300))

            ans = (q.get("answer") or "").strip()
            if ans:
                conf = (q.get("confidence") or "").strip()
                conf_label = {"high": "高", "medium": "中", "low": "低"}.get(conf, conf)
                tail = f"　（置信度 {conf_label}）" if conf_label else ""
                body.append(para(
                    run("答案：", size=21, bold=True, color=RIGHT, font=HEAD_FONT) +
                    run(ans, size=21, bold=True, color=RIGHT) +
                    run(tail, size=19, color=FAINT),
                    before=60, after=20, line=300, keep_next=True))

            ana = (q.get("analysis") or "").strip()
            if ana:
                body.append(para(
                    run("解析：", size=19, bold=True, color=FAINT, font=HEAD_FONT) +
                    run(ana, size=19, color=FAINT),
                    indent=0, after=40, line=300))

    sect = ('<w:sectPr>'
            '<w:pgSz w:w="11906" w:h="16838"/>'
            '<w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1276" '
            'w:header="851" w:footer="992" w:gutter="0"/>'
            '</w:sectPr>')

    document = (f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                f'<w:document {W_NS} {R_NS}><w:body>{"".join(body)}{sect}</w:body></w:document>')
    return document


STYLES = f'''<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles {W_NS}>
  <w:docDefaults>
    <w:rPrDefault><w:rPr>
      <w:rFonts w:ascii="{BODY_FONT}" w:hAnsi="{BODY_FONT}" w:eastAsia="{BODY_FONT}" w:cs="{BODY_FONT}"/>
      <w:color w:val="{INK}"/>
      <w:sz w:val="21"/><w:szCs w:val="21"/>
      <w:lang w:val="en-US" w:eastAsia="zh-CN"/>
    </w:rPr></w:rPrDefault>
    <w:pPrDefault><w:pPr>
      <w:spacing w:line="320" w:lineRule="auto"/>
    </w:pPr></w:pPrDefault>
  </w:docDefaults>
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
    <w:name w:val="Normal"/><w:qFormat/>
  </w:style>
</w:styles>'''

CONTENT_TYPES = '''<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml"
    ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml"
    ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
  <Override PartName="/docProps/core.xml"
    ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>
  <Override PartName="/docProps/app.xml"
    ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>
</Types>'''

RELS = '''<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>
</Relationships>'''

DOC_RELS = '''<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>'''


def core_xml(title):
    now = datetime.utcnow().strftime("%Y-%m-%dT%H:%M:%SZ")
    return f'''<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties"
  xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/"
  xmlns:dcmitype="http://purl.org/dc/dcmitype/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <dc:title>{escape(title)}</dc:title>
  <dc:creator>SxzSolver</dc:creator>
  <cp:lastModifiedBy>SxzSolver</cp:lastModifiedBy>
  <dcterms:created xsi:type="dcterms:W3CDTF">{now}</dcterms:created>
  <dcterms:modified xsi:type="dcterms:W3CDTF">{now}</dcterms:modified>
</cp:coreProperties>'''


APP_XML = '''<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"
  xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes">
  <Application>SxzSolver</Application>
</Properties>'''


def write_docx(data, out_path):
    title = (data.get("meta") or {}).get("examName") or "题库"
    document = build_document(data)
    with zipfile.ZipFile(out_path, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("[Content_Types].xml", CONTENT_TYPES)
        z.writestr("_rels/.rels", RELS)
        z.writestr("word/document.xml", document)
        z.writestr("word/styles.xml", STYLES)
        z.writestr("word/_rels/document.xml.rels", DOC_RELS)
        z.writestr("docProps/core.xml", core_xml(title))
        z.writestr("docProps/app.xml", APP_XML)


def main():
    if len(sys.argv) < 3:
        print("用法: export_paper_docx.py <题库.json> <输出.docx>", file=sys.stderr)
        sys.exit(2)
    src, dst = sys.argv[1], sys.argv[2]
    with open(src, encoding="utf-8") as f:
        data = json.load(f)
    write_docx(data, dst)
    n = len(data.get("questions") or [])
    print(f"已导出 {n} 题 → {dst}")


if __name__ == "__main__":
    main()
