# oj-solver

针对 `oj.52jingsai.com/exam_jts_program` 考试前端的一套工具：取题、导出、答题卡对齐、模型作答、手机推送。

Node 22+，零 npm 依赖，macOS / Windows 同一份代码。

## 目录

| 路径 | 内容 |
|---|---|
| `oj_re/oj-solver/` | 主程序。CDP 三层取数 + 题库导出 + 答题卡对齐 + 模型作答 + 五渠道推送 |
| `oj_re/push-relay/` | 自建推送中转（多租户）。每人独立 token/消息/设备，SSE 实时 + Web Push 锁屏 |
| `oj_re/接口与检测机制.md` | 目标站接口清单与防作弊机制分析 |
| `oj_re/capture.py` `oj_re/dump_questions.py` | 早期的 curl/Python 抓取脚本 |
| `oj_re/js/` `oj_re/dl_*.html` | 逆向分析时抓下的页面与脚本（证据留档） |

## 快速开始

```bash
cd oj_re/oj-solver

# macOS
双击 start-mac.command
# Windows
双击 start-win.bat

# 或直接
node server.mjs --open      # 界面 http://127.0.0.1:7861/
node cli.mjs --help         # 命令行
```

流程：点「起 Chrome」（独立 profile，不影响日常浏览器）→ 在里面登录并进答题页 → 点「拉全卷」→ 导出或跟随。

## 取数三层

| 层 | 命令 | 请求开销 |
|---|---|---|
| L1 镜像 | `--mirror` | 挂浏览器所有 tab，按响应体内容认题目，不认 URL。零额外请求 |
| L2 直拉 | `--pull` | 题量 + 2 个请求，在页面上下文里 fetch，天然带会话 |
| L3 DOM | `--dom` | 兜底，读当前渲染题 |

## 测试

```bash
cd oj_re/oj-solver
node cli.mjs --self-test      # 22 项，离线，不需要 Chrome
node test/e2e.mjs             # 23 项，假 CDP 端点走完取数→导出
node test/push-e2e.mjs        # 23 项，五渠道请求格式
node test/api-push.mjs        # 21 项，本地服务接口
node test/docx-test.mjs       # 13 项，docx 导出
node test/mirror-e2e.mjs      # 10 项，真浏览器验证全 tab 镜像
node test/order-test.mjs     # 19 项，题目顺序不同时的对齐

cd ../push-relay
node test/relay-e2e.mjs       # 32 项，鉴权/SSE/VAPID/订阅清理
node test/link-e2e.mjs        #  9 项，solver → relay → 手机侧
node test/tenant-e2e.mjs      # 33 项，多用户隔离
```

合计 195 项。

## 配置

`config.example.json` 复制成 `config.json` 再填。`config.json` 含真实令牌，已在 `.gitignore` 里排除。

```json
{
  "llm": { "baseUrl": "", "apiKey": "", "model": "" },
  "bark": { "key": "", "server": "https://api.day.app" },
  "relay": { "url": "https://your-host/push/api/push", "token": "" }
}
```

也可以全走环境变量：`LLM_API_KEY` / `BARK_KEY` / `WECOM_WEBHOOK` / `FEISHU_WEBHOOK` / `PUSH_RELAY` + `PUSH_RELAY_TOKEN`。

## 边界

- 取题靠的是已登录会话，工具不生成会话。
- 不改答案、不自动提交。只做「取题 + 对齐 + 提示」。
- 页面自己的三路上报（切屏、退全屏、抓拍录屏）由页面定时器触发，CDP 读接口不产生这些事件。
