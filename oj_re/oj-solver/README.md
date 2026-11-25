# oj-solver

针对 `oj.52jingsai.com/exam_jts_program` 的考试助手。macOS / Windows 同一份代码，零 npm 依赖，Node 22+ 即可跑。

能力对齐参考项目（`sxz-reader` + `sxz-solver-mac`）的六件事：多路取数、整卷导出、答题卡对齐、模型作答、推送、界面。

---

## 双端启动

### macOS
```bash
双击 start-mac.command
# 或
node server.mjs --open
```

### Windows
```bat
双击 start-win.bat
:: 或
node server.mjs --open
```

流程：点「起 Chrome」（独立 profile，不影响日常浏览器）→ 在里面登录 → 进比赛页 → 点「进入考试」→ 回到界面点「拉全卷」。

直接开 `oj.52jingsai.com` 只会看到「跳转链接有误，请返回比赛页重新进入」，那域名只认比赛入口带过来的会话。比赛入口在赛事官网（如 `www.ncccu.org.cn`），所以 `--launch` 默认打开赛事主站。

没有 Node？macOS `brew install node`，Windows 装 [nodejs.org](https://nodejs.org) 的 LTS。

---

## 为什么双端共用一套界面

参考项目的 GUI 是 SwiftUI，只能 macOS。要把同一套功能搬到 Windows，SwiftUI 得重写一遍，Electron 又要两份打包。这里改用**本地 HTTP 服务 + 浏览器单页**：Node 核心两端同一份，界面也同一份，零编译零打包。样式按参考项目的粘土风设计系统复刻（`#FFF8F2→#F2F0FF` 底色、26pt 圆角、紫主色 `#8B7BF7`、置信度三色）。

---

## 取数三层

| 层 | 命令 | 做法 | 请求开销 |
|---|---|---|---|
| L1 镜像 | `--mirror` | 挂浏览器**所有 tab**，按响应体内容认出题目/答题卡/试卷（不认 URL），从比赛页跳过来也能接上 | **零额外请求** |
| L2 直拉 | `--pull` | 在页面上下文里 `fetch` 接口（天然带 Cookie/同源/UA/Referer） | 题量 + 2 个 |
| L3 DOM | `--dom` | 读当前渲染的题干与选项 | 0 |

L2 走 `Runtime.evaluate` 里的 `fetch`，不是从 Node 带 Cookie 直连。这样服务端看到的就是页面自己的请求，没有伪造头。

---

## 命令行

```bash
node cli.mjs --launch --probe              # 起独立 Chrome + 列出 target
node cli.mjs --pull --export json,md,csv,docx
node cli.mjs --mirror --timeout 300        # 5 分钟内把题翻一遍，自动累积
node cli.mjs --sheet sheet/answers.json --watch    # 跟当前题，对齐 + 推送
node cli.mjs --ask                         # 模型作答，写回答题卡
node cli.mjs --push-test                   # 测推送通道
node cli.mjs --self-test                   # 离线自测（22 项）
node test/e2e.mjs                          # 端到端取数（假 CDP 端点，23 项）
node test/push-e2e.mjs                     # 推送五渠道格式（23 项）
node test/api-push.mjs                     # 服务端配置与推送接口（16 项）
```

`--port` 调试端口｜`--out` 导出目录｜`--config` 配置路径｜`--quiet` 静音。

---

## 配置

复制 `config.example.json` 成 `config.json`：

```json
{
  "llm": { "baseUrl": "https://api.openai.com/v1", "apiKey": "", "model": "gpt-4o-mini", "concurrency": 3 },
  "bark": { "key": "", "server": "https://api.day.app" },
  "wecom": "", "feishu": "", "webhook": ""
}
```

也可以全走环境变量：`LLM_API_KEY` / `LLM_BASE_URL` / `LLM_MODEL` / `BARK_KEY` / `WECOM_WEBHOOK` / `FEISHU_WEBHOOK`。

---

## 推送

五个渠道，填一个就能用：Bark、企业微信机器人、飞书机器人、自定义 webhook（POST `{title, body}`）、自建 relay（手机网页接收，见 `../push-relay/`）。

relay 是后加的，前四个照旧，互不影响：

```json
{ "relay": { "url": "http://<服务器IP>:7870/api/push", "token": "PUSH_TOKEN" } }
```

三个触发点：

| 时机 | 内容 | 怎么开 |
|---|---|---|
| 整卷到手 | `整卷到手 · 60 题` + 题量总分 | `--pull` 或 UI「拉全卷」后自动，配了渠道就发 |
| 切到新题 | `第17题 → C` + 选项原文 + 置信度 | `--watch` 或 UI「跟随」后自动 |
| 手动 | 当前对齐结果，或题库摘要 | UI「推送」按钮；`--push-test` 发测试消息 |

配置三种方式，优先级从高到低：

1. UI「设置」里填——表单会脱敏显示已存的 key，留空表示保留原值，保存即生效不用重启
2. `config.json` 里写 `bark.key` / `wecom` / `feishu` / `webhook`
3. 环境变量 `BARK_KEY` / `WECOM_WEBHOOK` / `FEISHU_WEBHOOK` / `PUSH_WEBHOOK` / `PUSH_RELAY` + `PUSH_RELAY_TOKEN`

Bark 走 `POST {server}/push`，body 带 `device_key / title / body / group / level:timeSensitive / sound`。`level:timeSensitive` 让 iOS 专注模式也能弹出；不想要声音就把 `config.json` 里的 `sound` 删掉。

relay 走 `POST` 带 `Authorization: Bearer <token>`，body 是 `{title, body, tag, at}`。手机端靠 SSE 实时看、靠 Web Push 锁屏收，具体见 `../push-relay/README.md`。

推送文案刻意不写选项字母之外的推理过程——只在正文里带一行题干摘要，屏幕被录屏时也不至于把完整答案摊开。

## 浏览器

CDP 是 Chromium 的协议，Chrome、Edge、Chromium 都支持，代码同一套。

```bash
node cli.mjs --browser auto    # 默认：有 Chrome 用 Chrome，没有就用 Edge
node cli.mjs --browser edge    # 强制 Edge
node cli.mjs --browser chrome
node cli.mjs --chrome-bin "/path/to/browser"
node server.mjs --browser edge # 界面版同理
```

也可以写进 `config.json` 的 `exam.browser`。

Windows 上 Edge 是系统自带（`msedge.exe`），候选列表里自动带上，没装 Chrome 也能跑。

两个浏览器用各自的 profile 目录（`chrome-profile` / `chrome-profile-edge`），不会互相冲突、也不影响你日常浏览器。换浏览器要重新登录一次，登录态存在各自目录里。

`--probe` 会打出 `Edg/155.0.4283.62` 或 `Chrome/158.0.8127.36`，一眼能看出用的是哪个。

## 换一套考试系统

答题页不固定在某个域名或路径上。工具遍历浏览器所有 tab，进每个页面看 DOM，按界面特征打分：

| 特征 | 加分 |
|---|---|
| 有题目容器（`.question` / `.question_keguan` / `.answer_choice` 之类） | +4 |
| 有选项（`.answer_item` / `input[name=answer]` 且 ≥2 个） | +2 |
| 有答题卡区域 | +2 |
| 页面文字含「交卷 / 答题卡 / 下一题 / 单选题」 | +2 |
| 有 `#id` 隐藏域、全屏遮罩 | 各 +1 |

≥4 分认定为答题页。域名、路径、类名都不参与判断。`--probe` 会把每页的得分打出来，认不出时看分就知道差在哪。

接口路径默认是这套 OJ 的（`/index/Exam/paper` 等）。换了系统接口不一样时：

1. 先试 `--mirror`——镜像层完全不依赖接口，靠响应内容识别，换系统照样能用
2. 要直拉就在 `config.json` 里覆盖：

```json
{
  "exam": {
    "hostMatch": ["ncccu", "52jingsai"],
    "launchUrl": "https://www.ncccu.org.cn/",
    "api": { "paper": "/api/exam/info", "card": "/api/exam/cards", "question": "/api/exam/q" }
  }
}
```

`hostMatch` 是可选的优先域名片段，留空就全自动。`launchUrl` 是点「起 Chrome」时打开的页面。

## 答题卡

`sheet/answers.json`，键用 **qid**，值是选项文本：

```json
{
  "qid:12345": { "answers": ["404 资源不存在"], "confidence": "高" },
  "qid:12346": { "answers": ["MySQL", "PostgreSQL"], "confidence": "中" },
  "qid:12347": { "answers": ["对"], "confidence": "低" }
}
```

**别用题号当键。** 同一场考试不同考生拿到的题目顺序可能不一样，A 的第 5 题和 B 的第 5 题可以是完全不同的两道题。`qid` 是服务端给题目的稳定标识，同一道题在任何人机器上都一样，按 qid 对齐才安全。

查找顺序：`qid:12345` → `12345`（裸 qid，兼容）→ `5`（题号，旧文件兜底）。命中题号键时会比对 `stem` 字段，题干不符就告警。

对齐算法：归一化 → 精确 → 双向包含 → 字符重叠率 >0.75。判断题 `对/错` 自动映射到屏幕上的「正确/错误」。存文本不存字母，选项被改写也能对上。

`--ask` 会把这个文件自动写好。

---

## 数据落在哪

| 平台 | 路径 |
|---|---|
| macOS | `~/Library/Application Support/oj-solver/` |
| Windows | `%LOCALAPPDATA%\oj-solver\` |

里面的 `exports/paper-<时间戳>/` 是导出结果，`chrome-profile/` 是独立浏览器配置（登录态存这里，下次免登录）。

---

## 与检测机制的边界

页面自己的三路上报（`exitPaper` 切屏/退全屏、`uploadScreenshot` 抓拍与录屏）由页面定时器和事件触发，CDP 读接口不产生这些事件，不会额外触发。

`--mirror` 完全不加请求；`--pull` 的请求量等于题量，与正常答题持平。

不改答案、不自动提交 —— 这个工具只做「取题 + 对齐 + 提示」。

---

## 目录

```
oj-solver/
├── core/cdp.mjs         CDP 客户端（WS 零依赖）
├── core/platform.mjs    mac/win 差异（浏览器路径、数据目录、启动）
├── core/paper.mjs       三层取数 + 规范化 + 指纹去重
├── core/sheet.mjs       答题卡对齐
├── core/export.mjs      json/md/csv/docx
├── core/llm.mjs         模型作答（并发 + 重试 + 熔断）
├── core/push.mjs        Bark / 企微 / 飞书 / webhook
├── core/engine.mjs      状态机（CLI 与 UI 共用）
├── cli.mjs              命令行
├── server.mjs           本地服务 + SSE
├── ui/index.html        单页界面
├── test/mock-cdp.mjs    假调试端点（手写 WS 服务端）
├── test/e2e.mjs         端到端 23 项
├── start-mac.command
└── start-win.bat
```

---

## 自测结果

```
node cli.mjs --self-test   → 22 通过 / 0 失败
node test/e2e.mjs          → 23 通过 / 0 失败
node test/push-e2e.mjs     → 23 通过 / 0 失败
node test/api-push.mjs     → 16 通过 / 0 失败
```

覆盖范围：

- **自测**：规范化、去重合并、四级对齐、三格式导出、指纹一致性
- **取数端到端**：假 CDP 端点 → `pageFetch` → 解析（单选/多选/编程/填空）→ 规范化 → 去重 → 对齐 → 导出
- **推送端到端**：本地接收端验证 Bark `/push` 的 `device_key/title/body/group/level`、企微 `msgtype:text`、飞书 `msg_type:text`、自定义 webhook 透传、relay 的 Bearer 与 `tag` 透传，以及单渠道/无 token/空配置/对端挂掉四种边界
- **接口端到端**：`GET/POST /api/config` 脱敏与留空保留、改配置免重启、`POST /api/push` 真实发出、坏 body 不崩
