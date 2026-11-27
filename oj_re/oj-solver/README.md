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

直接开 `oj.52jingsai.com` 只会看到「跳转链接有误，请返回比赛页重新进入」，那域名只认比赛入口带过来的会话。比赛入口在赛事官网（如 `www.ncccu.org.cn`）。

工具本身不预设任何考试站：`--launch` 起浏览器时开的是 `about:blank`，你在里面自己登录、自己导航。要把某个入口设为默认，填 `config.json` 的 `exam.launchUrl`（或设环境变量 `EXAM_LAUNCH_URL`）。

没有 Node？macOS `brew install node`，Windows 装 [nodejs.org](https://nodejs.org) 的 LTS。

---

## 为什么双端共用一套界面

参考项目的 GUI 是 SwiftUI，只能 macOS。要把同一套功能搬到 Windows，SwiftUI 得重写一遍，Electron 又要两份打包。这里改用**本地 HTTP 服务 + 浏览器单页**：Node 核心两端同一份，界面也同一份，零编译零打包。样式按参考项目的粘土风设计系统复刻（`#FFF8F2→#F2F0FF` 底色、26pt 圆角、紫主色 `#8B7BF7`、置信度三色）。

---

## 一键全流程

界面「一键全流程」按钮（`POST /api/flow`）或 `node cli.mjs --flow`。**点一次之后不用再管**——常驻循环每 1.2 秒读一次屏幕当前题：

```
读屏（当前题）→ 题库里找对应题 → 没答案就交给模型 → 对齐成字母 → 推送到手机
```

| 环节 | 触发条件 | 说明 |
|---|---|---|
| 读当前题 | 每 1.2 秒 | 读 `#id` 隐藏域 + 题干；同题不重复处理 |
| 补卷 | 题库里没有这道题 | 自动走四层兜底拉题，20 秒最多一次 |
| 自动解题 | 该题还没有答案 | 单题后台解，不阻塞继续读屏；结果写回题库和答题卡 |
| 自动推送 | 解出答案 | 同一 `qid + 答案` 只推一次；翻回旧题不会重推 |
| 拒答 | 屏幕选项与卷面对不上 | 明确记日志，不硬推 |

按钮点下去变「停止全流程」，再点即停。header 右侧显示 `N解 N推` 实时计数。返回结构：

```json
{ "on": true, "autoSolve": true, "autoPush": true, "interval": 1200,
  "solved": 3, "pushed": 3, "failed": 0, "solving": 1, "currentQid": "502" }
```

配置项：`POST /api/flow { on, interval, solve, push }`。`solve:false` 只做对齐推送（用答题卡里现成的答案），`push:false` 只解不推。

CLI 同款：`node cli.mjs --flow --timeout 20 --interval 1200`，`Ctrl+C` 结束；加 `--no-push` 只解不推。

---

## 一键拉题

界面「一键拉题」按钮（`POST /api/grab`）或 `node cli.mjs --grab`。四个通道依次尝试，前一层拿到就停，拿不到就往下兜：

| 序 | 通道 | 做法 | 请求开销 |
|---|---|---|---|
| ① | 接口直拉 | 页面上下文里 `fetch` 接口（天然带 Cookie/同源/UA/Referer） | 题量 + 2 个 |
| ② | 页面内存 | 读框架组件状态里的整卷，零网络请求 | **0** |
| ③ | 镜像流量 | 挂浏览器所有网站页面，按响应体特征认题 | **0 额外** |
| ④ | DOM 读屏 | 读当前渲染的题干与选项 | 0 |

返回里带每层的命中情况与耗时：

```json
{ "ok": true, "via": "页面内存", "count": 3,
  "layers": [ { "layer": "接口直拉", "ok": false, "ms": 29 },
              { "layer": "页面内存", "ok": true, "count": 3, "ms": 6, "how": "vue3-vnode" } ] }
```

**页面内存**（`core/memory.mjs`）是零请求取的：考试页点过「开始答题」后，整卷通常已经在框架的组件状态里。探测脚本遍历三种来源，任一命中即返回：

| 来源 | 走法 |
|---|---|
| Vue 2/3 | `#app._vnode.component` 组件树 → `data` / `setupState` / `ctx` / `proxy` |
| React | `__reactContainer$*` / `__reactFiber$*` → fiber 树 → `memoizedState` hook 链 |
| window 全局 | `__INITIAL_STATE__` / `__NUXT__` / `__NEXT_DATA__` / `examData` 等 |

判据不绑字段名：题干认 `describe` / `subjectTitle` / `title` / `stem` / `content` 等一套别名，选项认 `answer` / `subjectOptionVOList` / `options` / `choices` 等；数组里 ≥60% 元素「有题干且（有选项或有题型）」才认定为整卷，避免把日志、配置数组当题。题型在数值编码不可靠时按选项内容推断（两个选项恰为「对/错」判判断题，无选项判填空）。

换考试系统时，这一层常常比接口直拉更好用——不解包、不认 URL、不发请求。

**接口直拉**走 `Runtime.evaluate` 里的 `fetch`，不是从 Node 带 Cookie 直连。这样服务端看到的就是页面自己的请求，没有伪造头。

**镜像流量**只接 `http://` 与 `https://` 页面。扩展的 `background_page` / `service_worker` / `iframe`、被扩展开成 page 的 `chrome-extension://` 页、`about:blank`、`edge://` 一律不接（`core/cdp.mjs` 的 `isWebUrl`）。起浏览器时还带 `--disable-extensions`，从源头上不加载扩展。

---

## 命令行

```bash
node cli.mjs --launch --probe              # 起独立 Chrome + 列出 target
node cli.mjs --flow                        # 一键全流程：拉题 + 自动解题 + 自动推送
node cli.mjs --grab --export json,md,csv,docx
                                           # 只拉题（四层兜底）
node cli.mjs --pull --export json,md,csv,docx
                                           # 只走接口直拉
node cli.mjs --mirror --timeout 300        # 5 分钟内把题翻一遍，自动累积
node cli.mjs --sheet sheet/answers.json --watch    # 跟当前题，对齐 + 推送（不解题）
node cli.mjs --ask                         # 整卷批量交给模型作答
node cli.mjs --push-test                   # 测推送通道
node cli.mjs --self-test                   # 离线自测（22 项）
node test/flow-test.mjs                    # 一键全流程：读屏→解题→推送（19 项）
node test/grab-test.mjs                    # 一键拉题四层 + 三种框架形态（34 项）
node test/e2e.mjs                          # 端到端取数（假 CDP 端点，23 项）
node test/push-e2e.mjs                     # 推送五渠道格式（23 项）
node test/api-push.mjs                     # 服务端配置与推送接口（21 项）
node test/llm-provider-test.mjs            # 模型服务商 / 拉模型 / 鉴权 / 作答（34 项）
```

`--port` 调试端口｜`--out` 导出目录｜`--config` 配置路径｜`--quiet` 静音。

---

## 配置

复制 `config.example.json` 成 `config.json`：

```json
{
  "llm": {
    "provider": "deepseek",
    "apiKey": "",
    "model": "deepseek-v4-flash",
    "concurrency": 3
  },
  "bark": { "key": "", "server": "https://api.day.app" },
  "wecom": "", "feishu": "", "webhook": ""
}
```

只填 `provider` + `apiKey` 就能跑：地址、请求路径、鉴权方式、默认模型都从服务商预设里带出来。`model` 留空则用该服务商的首个候选。

也可以全走环境变量：`LLM_API_KEY` / `LLM_BASE_URL` / `LLM_MODEL` / `LLM_PATH` / `LLM_AUTH_STYLE` / `BARK_KEY` / `WECOM_WEBHOOK` / `FEISHU_WEBHOOK`。

---

## 模型服务商

界面「设置 → 大模型」里选服务商即可，切换时自动填好地址/路径/鉴权/候选模型：

| id | 服务商 | 默认地址 | 鉴权 | 候选模型 |
|---|---|---|---|---|
| `deepseek` | DeepSeek 深度求索 | `https://api.deepseek.com/v1` | Bearer | deepseek-v4-flash / v4-pro / chat / reasoner |
| `dashscope` | 阿里云通义千问 | `https://dashscope.aliyuncs.com/compatible-mode/v1` | Bearer | qwen-plus / max / turbo |
| `zhipu` | 智谱 GLM | `https://open.bigmodel.cn/api/paas/v4` | Bearer | glm-4-plus / air / flash |
| `moonshot` | 月之暗面 Kimi | `https://api.moonshot.cn/v1` | Bearer | moonshot-v1-8k / 32k / 128k |
| `siliconflow` | 硅基流动 | `https://api.siliconflow.cn/v1` | Bearer | DeepSeek-V3 / Qwen2.5-72B |
| `openai` | OpenAI | `https://api.openai.com/v1` | Bearer | gpt-4o-mini / 4o / 4.1-mini |
| `ollama` | 本地 Ollama | `http://127.0.0.1:11434/v1` | 免密钥 | qwen2.5:14b / 7b、deepseek-r1:14b、llama3.1:8b |
| `custom` | 自定义 OpenAI 兼容 | 手填 | 手填 | 手填 |

两个按钮：

- **拉取模型** —— `GET {baseUrl}/models`，填进模型输入框的候选列表。用表单当前值，不必先保存。
- **测试连接** —— 真发一道小题，显示模型名、延迟、是否按 JSON 解析成功、回包前 200 字。

高级设置（默认折叠）：请求路径、响应路径、鉴权方式（Bearer / 自定义头 / URL 参数 / 无需鉴权）、鉴权头名称、温度、max_tokens、请求速率、超时、重试次数、额外请求头、强制 JSON 模式。

`responsePath` 支持 `choices[0].message.content`、`choices.0.message.content`、`data.result.text` 三种写法，换非 OpenAI 形态的后端不用改代码。

`authStyle` 四种：`bearer` 放 `Authorization`、`header` 放自定义头（`authHeaderName`）、`query` 拼 `?key=`、`none` 不加鉴权（本地模型）。

新增接口：

| 接口 | 用途 |
|---|---|
| `GET /api/providers` | 服务商预设 + 鉴权方式列表 |
| `POST /api/models` | 按传入的 llm 参数拉模型列表 |
| `POST /api/llm/test` | 真发一次请求验证连通与解析 |

后端报错会翻译成人话，例如 `ECONNREFUSED` → 「端口没人监听；本地模型先确认服务已启动」，`ENOTFOUND` → 「域名解析失败，检查 Base URL」，401 → 「Key 无效或无权限」。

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
├── core/cdp.mjs         CDP 客户端（WS 零依赖）+ 网站页面过滤
├── core/platform.mjs    mac/win 差异（浏览器路径、数据目录、启动）
├── core/paper.mjs       接口直拉 + 镜像流量 + 规范化 + 指纹去重
├── core/memory.mjs      页面内存取卷（Vue/React/window，零请求）+ 通用规范化
├── core/providers.mjs   模型服务商预设（8 家）
├── core/sheet.mjs       答题卡对齐
├── core/export.mjs      json/md/csv/docx
├── core/llm.mjs         模型作答（并发 + 速率 + 重试 + 熔断）
├── core/push.mjs        Bark / 企微 / 飞书 / webhook
├── core/engine.mjs      状态机 + 一键拉题 + 一键全流程（CLI 与 UI 共用）
├── cli.mjs              命令行
├── server.mjs           本地服务 + SSE
├── ui/index.html        单页界面
├── test/mock-cdp.mjs    假调试端点（手写 WS 服务端）
├── test/flow-test.mjs   一键全流程 19 项
├── test/grab-test.mjs   一键拉题 34 项
├── test/e2e.mjs         端到端 23 项
├── start-mac.command
└── start-win.bat
```

---

## 自测结果

```
node cli.mjs --self-test           → 22 通过 / 0 失败
node test/flow-test.mjs            → 19 通过 / 0 失败
node test/grab-test.mjs            → 34 通过 / 0 失败
node test/e2e.mjs                  → 23 通过 / 0 失败
node test/push-e2e.mjs             → 23 通过 / 0 失败
node test/api-push.mjs             → 21 通过 / 0 失败
node test/llm-provider-test.mjs    → 34 通过 / 0 失败
```

覆盖范围：

- **一键全流程**：真浏览器翻页 → 自动解第 1 题 → 推送 → 翻到第 2 题 → 再解再推 → 翻回旧题不重推 → 停止后不再推 → 无模型配置时不崩
- **一键拉题**：三种题库形状（本站 OJ / Sxz 类 / 通用）的规范化、判断题按选项内容推断、无选项判填空、空题干丢弃、干扰页不误命中、Vue 3 组件树 / React fiber / window 全局三条内存通道、四层回退顺序、并发保护
- **模型服务商**：8 家预设完整性、按 baseUrl 反推服务商、四种鉴权方式、响应路径解析（三种写法）、拉模型、测试连接、401 不重试、批量并发、无 key 与免密钥两条边界
- **自测**：规范化、去重合并、四级对齐、三格式导出、指纹一致性
- **取数端到端**：假 CDP 端点 → `pageFetch` → 解析（单选/多选/编程/填空）→ 规范化 → 去重 → 对齐 → 导出
- **推送端到端**：本地接收端验证 Bark `/push` 的 `device_key/title/body/group/level`、企微 `msgtype:text`、飞书 `msg_type:text`、自定义 webhook 透传、relay 的 Bearer 与 `tag` 透传，以及单渠道/无 token/空配置/对端挂掉四种边界
- **接口端到端**：`GET/POST /api/config` 脱敏与留空保留、改配置免重启、`POST /api/push` 真实发出、坏 body 不崩
