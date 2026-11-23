# push-relay

oj-solver 的自建推送中转。服务器收，手机网页看，锁屏也能弹通知。零依赖，Node 22+。

Bark / 企微 / 飞书 / webhook 四个原有渠道照旧，这个只是**新增的第五个**，配了才生效。

---

## 三步跑起来

```bash
# 1. 配置
cp .env.example .env
#   填入 PUSH_TOKEN（openssl rand -hex 16 生成）

# 2. 启动
node relay.mjs
#   → 0.0.0.0:7870  data=./data

# 3. 手机打开 http://<服务器IP>:7870/ ，输入 token，点「开启通知」
```

oj-solver 侧 `config.json` 加一段：

```json
{
  "relay": { "url": "http://<服务器IP>:7870/api/push", "token": "同一个 PUSH_TOKEN" }
}
```

或走环境变量 `PUSH_RELAY` / `PUSH_RELAY_TOKEN`。

---

## 手机怎么收

| 场景 | 通道 | 说明 |
|---|---|---|
| 页面开着 | SSE | 秒级，断了自动重连 |
| 页面在后台 / 锁屏 | Web Push | 走系统级推送，浏览器被划掉也能收到 |

首次点「开启通知」会：申请权限 → 注册 Service Worker → 订阅 → 把订阅存到服务器。

**iOS 必须先「添加到主屏幕」再从图标打开**，Safari 标签页里没有 `Notification` API，这是系统限制。

**安卓**直接 Chrome 打开就行，Web Push 走 FCM，不依赖页面存活。

---

## 接口

| 方法 | 路径 | 鉴权 | 说明 |
|---|---|---|---|
| POST | `/api/push` | Bearer | `{title, body, tag}`，返回投递统计 |
| GET | `/api/messages?since=&limit=` | Bearer 或 `?token=` | 历史，`since` 是消息 id |
| GET | `/api/stream?token=` | token | SSE，`event: msg` |
| POST | `/api/subscribe` | Bearer | 存 PushSubscription |
| POST | `/api/read` | Bearer | `{ids:[]}`，空数组表示全部已读 |
| GET | `/api/vapid` | 无 | 订阅要用的公钥 |
| GET | `/api/health` | 无 | 消息数 / 订阅数 / SSE 连接数 |

鉴权用一个 `PUSH_TOKEN`，不做用户体系。每 IP 每分钟 120 次上限，单请求 body ≤ 32KB。

---

## HTTPS

Web Push 只在 secure context 下可用，`localhost` 除外。三条路：

```bash
# A. 有域名 + VPS：Caddy 一行
push.example.com { reverse_proxy 127.0.0.1:7870 }

# B. 家里机器：Cloudflare Tunnel（免费）
cloudflared tunnel --url http://127.0.0.1:7870

# C. 纯内网：直接跑，只有前台 SSE，没锁屏通知
node relay.mjs
```

反代后把 `.env` 的 `PUBLIC_ORIGIN` 填上，日志里好认。

---

## 为什么 Web Push 不带内容

带 payload 要做 RFC8291 的 `aes128gcm` 加密（ECDH + HKDF + AES-GCM），零依赖手写容易错。这里发**空载荷**：SW 收到信号后自己 `fetch('/api/messages?since=0&limit=1')` 拿最新一条再弹通知。

代价是每次推送多一个 HTTP 请求（本机内网，可忽略）；好处是 VAPID 只需 ES256 签名四十行，且通知内容永远是最新的。

`data/vapid.json` 首次启动自动生成，删了会重新生成——已订阅的设备需要重新订阅。

---

## 文件

```
push-relay/
├── relay.mjs              单文件服务：路由 / SSE / WebPush / 存储
├── public/index.html      手机 UI（PWA）
├── public/sw.js           Service Worker（推送 + 点击处理）
├── public/manifest.json
├── public/icon-192.png    由 scripts/make-icons.mjs 生成
├── public/icon-512.png
├── scripts/make-icons.mjs 零依赖 PNG 编码器
├── scripts/shot.mjs       CDP 截图 + DOM 检查（调试界面用）
├── test/relay-e2e.mjs     relay 自身 32 项
├── test/link-e2e.mjs      与 oj-solver 联动 9 项
├── data/                  messages.jsonl / subs.json / vapid.json
└── .env.example
```

---

## 测试

```
node test/relay-e2e.mjs   → 32 通过 / 0 失败
node test/link-e2e.mjs    →  9 通过 / 0 失败
```

`relay-e2e` 覆盖：静态资源、三种鉴权失败、VAPID 公钥 65 字节、推送落盘、历史与未读、SSE 建连与实时投递、订阅注册、`vapid t=..., k=...` 头格式、TTL/Urgency、空载荷（content-length 0）、410 自动清理订阅、已读标记、空 body 与超长 body 边界。

`link-e2e` 覆盖：oj-solver 的 `push()` 打到 relay → 手机侧 SSE 收到 → 正文与 tag 完整；其他渠道挂掉不影响 relay；错 token 与服务器不可达都只标失败不抛异常。

真机 Web Push 未验证——需要 HTTPS + 真实浏览器授权，本地跑不了。

---

## 可调参数

```bash
node relay.mjs --port 7870 --host 0.0.0.0 --data ./data --token xxx
```

| 环境变量 | 默认 | 说明 |
|---|---|---|
| `RELAY_PORT` | 7870 | 监听端口 |
| `RELAY_HOST` | 0.0.0.0 | 监听地址，只给本机用改 127.0.0.1 |
| `PUSH_TOKEN` | 必填 | 访问令牌 |
| `VAPID_SUBJECT` | mailto:admin@localhost | 推送服务联系地址 |
| `PUBLIC_ORIGIN` | 空 | 反代后的对外地址，仅日志 |

---

## 边界

- **iOS 通知延迟**：Web Push 走 APNs 中转，锁屏可能慢几秒到十几秒。
- **订阅会失效**：清浏览器数据、换设备都要重新订阅。relay 收到 410 自动删记录，页面重新点「开启通知」即可。
- **没做多用户**：一个 token 通吃，单人自用。
- **消息上限**：内存保留最近 500 条，落盘不截断。要检索改 SQLite，接口不用动。
