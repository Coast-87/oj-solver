#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
把一场考试的题全部导出来（标准库，零依赖）
用法:
  python3 dump_questions.py --cookie "PHPSESSID=xxx"
  python3 dump_questions.py --cookie "PHPSESSID=xxx" --out 题库
产出:
  题库.json  原始响应（断言/复盘用）
  题库.md    人类可读（题干保留 HTML 原样，选择题列选项，编程题列时限/样例）
"""
import argparse, json, os, re, sys, time, urllib.request, urllib.parse

BASE = "https://oj.52jingsai.com"
UA = ("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")
TYPE_NAME = {1: "单选", 2: "多选", 3: "判断", 4: "编程", 5: "填空", 8: "图片题"}


def post(cookie, path, data=None, js=False):
    if js:
        body = json.dumps(data or {}, ensure_ascii=False).encode()
        ct = "application/json; charset=utf-8"
    else:
        body = urllib.parse.urlencode(data or {}, doseq=True).encode()
        ct = "application/x-www-form-urlencoded; charset=UTF-8"
    req = urllib.request.Request(BASE + path, data=body, method="POST")
    for k, v in {"User-Agent": UA, "Content-Type": ct, "X-Requested-With": "XMLHttpRequest",
                 "Referer": BASE + "/exam_jts_program/answer_oj.html", "Cookie": cookie}.items():
        req.add_header(k, v)
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            raw = r.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", "replace")
    try:
        return json.loads(raw)
    except Exception:
        return {"_raw": raw[:2000]}


def strip_html(s):
    if not s:
        return ""
    s = re.sub(r"<br\s*/?>", "\n", str(s))
    s = re.sub(r"</p>", "\n", s)
    s = re.sub(r"!\[.*?\]\((.*?)\)", r"[图片] \1", s)
    s = re.sub(r"<[^>]+>", "", s)
    return s.replace("&nbsp;", " ").strip()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--cookie", required=True)
    ap.add_argument("--out", default="题库")
    ap.add_argument("--sleep", type=float, default=0.4, help="逐题间隔秒，别打太急")
    a = ap.parse_args()
    d = os.path.dirname(os.path.abspath(__file__))

    paper = post(a.cookie, "/index/Exam/paper", {})
    data = paper.get("data") or {}
    if paper.get("code") != 200 and not data:
        print("拿不到试卷：%s" % json.dumps(paper, ensure_ascii=False)[:300])
        print("→ 需要已登录且已开考的会话（status 不能为 0/-1，objective_status 不能是 1）")
        return 2

    print("试卷: %s | paper_id=%s | 剩余 %s 秒 | 类型=%s" % (
        data.get("title"), data.get("id"),
        (data.get("rated_end_time") or 0) - (data.get("now_time") or 0),
        data.get("question_type")))

    card = post(a.cookie, "/index/Exam/cardPaper", {"is_jump": 0})
    lst = card.get("data") or []
    if not isinstance(lst, list) or not lst:
        print("答题卡空：%s" % json.dumps(card, ensure_ascii=False)[:300])
        return 3
    print("题目数: %d" % len(lst))

    qs, md = [], []
    md.append("# %s\n" % (data.get("title") or "考试题库"))
    md.append("- paper_id: `%s`\n- 导出时间: %s\n- 题目数: %d\n" %
              (data.get("id"), time.strftime("%Y-%m-%d %H:%M:%S"), len(lst)))
    md.append("---\n")

    for i, it in enumerate(lst, 1):
        qid = it.get("qid")
        r = post(a.cookie, "/index/Exam/questionInfo", {"id": qid})
        qs.append(r)
        q = r.get("data") or {}
        if not isinstance(q, dict):
            print("  [%d/%d] qid=%s 取题失败 %s" % (i, len(lst), qid, r.get("code")))
            continue
        qt = q.get("question_type")
        tn = TYPE_NAME.get(qt, "未知(%s)" % qt)
        score = it.get("score") or q.get("score") or "-"
        md.append("## %d. [%s] %s分　qid=%s\n" % (i, tn, score, qid))
        md.append(strip_html(q.get("describe")) + "\n")

        if qt in (1, 2, 3) and isinstance(q.get("answer"), list):
            for j, opt in enumerate(q["answer"]):
                md.append("- **%s.** %s" % (chr(65 + j), strip_html(opt.get("title"))))
            md.append("")
            print("  [%d/%d] qid=%s %s 选项=%d" % (i, len(lst), qid, tn, len(q["answer"])))
        elif qt == 5:
            bl = q.get("blanks") or []
            md.append("- 空位数: %d" % len(bl))
            for j, b in enumerate(bl):
                md.append("  - 空%d: %s" % (j + 1, strip_html(b) if isinstance(b, str) else json.dumps(b, ensure_ascii=False)))
            md.append("")
            print("  [%d/%d] qid=%s 填空 %d 空" % (i, len(lst), qid, len(bl)))
        elif qt == 4:
            p = q.get("programming") or {}
            md.append("- oj_id: `%s`" % q.get("oj_id"))
            md.append("- 时限: %s / 内存: %s" % (p.get("single_time"), p.get("single_memory")))
            for k, label in (("input_format", "输入格式"), ("output_format", "输出格式"),
                             ("sample_1", "样例1"), ("sample_2", "样例2"), ("prompt", "提示")):
                if p.get(k):
                    md.append("- **%s**:\n```\n%s\n```" % (label, strip_html(p.get(k))))
            md.append("")
            print("  [%d/%d] qid=%s 编程 oj_id=%s" % (i, len(lst), qid, q.get("oj_id")))
        else:
            print("  [%d/%d] qid=%s type=%s" % (i, len(lst), qid, qt))
        md.append("")
        time.sleep(a.sleep)

    jp = os.path.join(d, a.out + ".json")
    mp = os.path.join(d, a.out + ".md")
    with open(jp, "w", encoding="utf-8") as f:
        json.dump({"paper": paper, "card": card, "questions": qs}, f, ensure_ascii=False, indent=2)
    with open(mp, "w", encoding="utf-8") as f:
        f.write("\n".join(md))
    print("\n写出:\n  %s\n  %s" % (jp, mp))
    return 0


if __name__ == "__main__":
    sys.exit(main())
