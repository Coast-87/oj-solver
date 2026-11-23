#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
oj.52jingsai.com/exam_jts_program 接口抓取器（零依赖，仅标准库）
用法:
  python3 capture.py --cookie "PHPSESSID=xxxx"                # 拉试卷+答题卡+全部题目
  python3 capture.py --cookie "..." --shot ./face.jpg         # 额外验证截图上报接口(type=1)
  python3 capture.py --cookie "..." --exit 1                  # 额外验证全屏退出上报(type=1)
  python3 capture.py --cookie "..." --answer <qid> --value A  # 提交一题（客观题）
会话: 全部接口走 PHPSESSID Cookie，必须是从个人中心登录后拿到的有效会话（6 小时）。
"""
import argparse, json, os, sys, time, uuid, urllib.request, urllib.parse, http.cookiejar

BASE = "https://oj.52jingsai.com"
UA = ("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")
OUT = os.path.dirname(os.path.abspath(__file__))


def build_opener(cookie_str):
    cj = http.cookiejar.CookieJar()
    op = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cj))
    op.addheaders = [
        ("User-Agent", UA),
        ("Accept", "application/json, text/javascript, */*; q=0.01"),
        ("X-Requested-With", "XMLHttpRequest"),
        ("Referer", BASE + "/exam_jts_program/answer_oj.html"),
        ("Origin", BASE),
        ("Cookie", cookie_str),
    ]
    return op


def post_form(op, path, data=None):
    body = urllib.parse.urlencode(data or {}, doseq=True).encode()
    req = urllib.request.Request(BASE + path, data=body, method="POST")
    req.add_header("Content-Type", "application/x-www-form-urlencoded; charset=UTF-8")
    return _read(op, req)


def post_json(op, path, obj=None):
    body = json.dumps(obj or {}, ensure_ascii=False).encode()
    req = urllib.request.Request(BASE + path, data=body, method="POST")
    req.add_header("Content-Type", "application/json; charset=utf-8")
    return _read(op, req)


def post_file(op, path, filename, blob, extra=None):
    b = "----wb" + uuid.uuid4().hex
    parts = []
    for k, v in (extra or {}).items():
        parts.append(("--%s\r\nContent-Disposition: form-data; name=\"%s\"\r\n\r\n%s\r\n" % (b, k, v)).encode())
    parts.append(("--%s\r\nContent-Disposition: form-data; name=\"image\"; filename=\"%s\"\r\n"
                  "Content-Type: image/jpeg\r\n\r\n" % (b, filename)).encode())
    parts.append(blob)
    parts.append(("\r\n--%s--\r\n" % b).encode())
    body = b"".join(parts)
    req = urllib.request.Request(BASE + path, data=body, method="POST")
    req.add_header("Content-Type", "multipart/form-data; boundary=" + b)
    return _read(op, req)


def _read(op, req):
    try:
        with op.open(req, timeout=30) as r:
            raw = r.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", "replace")
        print("  [HTTP %s] %s" % (e.code, raw[:300]))
    try:
        return json.loads(raw)
    except Exception:
        return {"_raw": raw[:2000]}


def dump(name, obj):
    p = os.path.join(OUT, name)
    with open(p, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, indent=2)
    print("  -> %s" % p)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--cookie", required=True, help='PHPSESSID=xxxx')
    ap.add_argument("--shot", help="要上传的图片路径（验证 /index/File/uploadScreenshot）")
    ap.add_argument("--shot-type", default="1", help="1=摄像头截图 3=录屏")
    ap.add_argument("--exit", help="1=退出全屏 2=切屏，上报到 /index/exam/exitPaper")
    ap.add_argument("--answer", help="qid")
    ap.add_argument("--value", help="答案，多选用逗号分隔")
    ap.add_argument("--type", default="1", help="题型: 1单选 2多选 3判断 4编程 5填空 8图片")
    a = ap.parse_args()

    op = build_opener(a.cookie)

    print("[1] POST /index/Exam/paper")
    paper = post_form(op, "/index/Exam/paper", {})
    print("   ", json.dumps(paper, ensure_ascii=False)[:400])
    dump("r_paper.json", paper)
    if paper.get("code") != 200 and paper.get("code") != 0:
        print("   拿不到试卷，Cookie 无效或未开考（code=%s）" % paper.get("code"))
        return 2

    d = paper.get("data") or {}
    pid, uid = d.get("id"), d.get("uid")
    flags = {k: d.get(k) for k in
             ("status", "is_carema", "carema_type", "is_screenrecording", "is_screenshot", "is_jump",
              "question_type", "rated_end_time", "now_time")}
    print("    paper_id=%s uid=%s 开关=%s" % (pid, uid, json.dumps(flags, ensure_ascii=False)))

    if a.shot:
        print("[*] POST /index/File/uploadScreenshot  type=%s" % a.shot_type)
        blob = open(a.shot, "rb").read()
        print("   ", json.dumps(post_file(op, "/index/File/uploadScreenshot", "screenshot_%d.jpg" % int(time.time() * 1000),
                                         blob, {"type": a.shot_type, "qid": ""}), ensure_ascii=False)[:300])

    if a.exit:
        print("[*] POST /index/exam/exitPaper  type=%s" % a.exit)
        print("   ", json.dumps(post_json(op, "/index/exam/exitPaper", {"type": int(a.exit), "qid": 0}), ensure_ascii=False)[:300])

    print("[2] POST /index/Exam/cardPaper")
    card = post_form(op, "/index/Exam/cardPaper", {"is_jump": 0})
    dump("r_card.json", card)
    lst = card.get("data") or []
    print("    题目数=%d" % (len(lst) if isinstance(lst, list) else -1))

    print("[3] POST /index/Exam/questionInfo  x%d" % len(lst if isinstance(lst, list) else []))
    qs = []
    for item in (lst if isinstance(lst, list) else []):
        qid = item.get("qid")
        r = post_form(op, "/index/Exam/questionInfo", {"id": qid})
        qs.append(r)
        t = (r.get("data") or {}).get("question_type") if isinstance(r.get("data"), dict) else None
        print("    qid=%s type=%s code=%s" % (qid, t, r.get("code")))
        time.sleep(0.4)
    dump("r_questions.json", qs)

    if a.answer:
        val = a.value if a.value is not None else ""
        if a.type == "2":
            ans = [x for x in val.split(",") if x]
        elif a.type == "5":
            ans = val.split(",")
        elif a.type == "4":
            ans = {"language": "cpp", "code": val}
        else:
            ans = [val]
        print("[4] POST /index/Submit/submitAnswer")
        print("   ", json.dumps(post_json(op, "/index/Submit/submitAnswer",
                                         {"qid": a.answer, "type": int(a.type), "answer": ans}), ensure_ascii=False)[:400])

    print("[done]")
    return 0


if __name__ == "__main__":
    sys.exit(main())
