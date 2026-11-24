# 部署记录 · 114.132.162.150

部署时间：2026-11-22 23:25 GMT+8

## 线上地址

| 项 | 值 |
|---|---|
| 手机页 | https://api.youoy77.top/push/ |
| 推送接口 | https://api.youoy77.top/push/api/push |
| 健康检查 | https://api.youoy77.top/push/api/health |
| 会话令牌 | `9c8b37a88cd47e4414936824d64c06b142b10be9e20c78e4` |

放在 Caddy 的 `/push/*` 子路径下，复用 `api.youoy77.top` 已有证书，不新增域名、不改 DNS。

## 服务器

| 项 | 值 |
|---|---|
| 主机 | 114.132.162.150（腾讯云，Ubuntu 22.04.5 LTS） |
| 用户 | `ubuntu`（SSH 用本机 `~/.ssh/id_ed25519`） |
| 目录 | `/home/ubuntu/push-relay` |
| Node | /usr/bin/node v20.20.2 |
| 监听 | 0.0.0.0:7870（仅供本机 Caddy 反代，公网未放行） |
| 服务 | `push-relay.service`（systemd，开机自启，崩了 3 秒重启） |
| 数据 | `/home/ubuntu/push-relay/data`（messages.jsonl / subs.json / vapid.json / relay.log） |

## 反代

Caddy 跑在 Docker 容器 `caddy` 里，配置 `/opt/aigateway/caddy/Caddyfile`（挂载到容器 `/etc/caddy/Caddyfile`）。

在 `(axstudy)` 片段里插入了两条，位于 `reverse_proxy 127.0.0.1:3100` 之前：

```
handle /push {
    redir * /push/ 308
}
handle_path /push/* {
    reverse_proxy 127.0.0.1:7870 {
        flush_interval -1
        transport http {
            read_timeout 300s
            write_timeout 300s
        }
    }
}
```

`flush_interval -1` 是 SSE 必须的，否则 Caddy 会缓冲住事件流。

前端所有路径改成了相对路径（`api/push`、`sw.js`、`manifest.json`），所以同一份代码既能跑在根路径也能挂在 `/push/` 下。

## 常用命令

```bash
ssh -i ~/.ssh/id_ed25519 ubuntu@114.132.162.150

sudo systemctl status push-relay      # 状态
sudo systemctl restart push-relay     # 重启
tail -f ~/push-relay/data/relay.log   # 日志
curl -s http://127.0.0.1:7870/api/health
```

改完代码同步：

```bash
rsync -az --exclude 'data/' --exclude '.env' \
  push-relay/ ubuntu@114.132.162.150:/home/ubuntu/push-relay/
sudo systemctl restart push-relay
```

## 回滚

```bash
# 只回滚 Caddy 反代
sudo cp /opt/aigateway/caddy/Caddyfile.bak-20261122-232556 /opt/aigateway/caddy/Caddyfile
sudo docker restart caddy

# 停掉 relay
sudo systemctl disable --now push-relay
```

## 客户端配置

本机 `oj-solver/config.json` 已写好：

```json
{ "relay": { "url": "https://api.youoy77.top/push/api/push", "token": "<同上>" } }
```

手机上打开 `https://api.youoy77.top/push/?token=<同上>` 一次，token 会存进 localStorage，之后直接开 `https://api.youoy77.top/push/` 即可。建议「添加到主屏幕」。

## 已验证

| 项 | 结果 |
|---|---|
| systemd 服务 | active / enabled |
| 本机 health | `{"ok":true,...}` |
| 公网 health | `{"ok":true,"origin":"https://api.youoy77.top/push"}` |
| 公网推送 | `{"ok":true,"id":1}`，读回一致 |
| 公网 SSE | 收到 `hello` + `msg` 实时事件 |
| 静态资源 | `/push/` 200、`/push/sw.js` 200、`/push/manifest.json` 200 |
| oj-solver 推送 | `ok relay 200`，服务器读回 `#2 oj-solver 推送测试` |
| 手机页面渲染 | CDP 截图确认，未读 3、时间戳、列表正常 |

## 未验证

- **真机 Web Push**：需要真实手机授权。HTTPS 已具备（secure context 满足），点「开启通知」即可订阅；锁屏通知要真机才能确认。
- 微信 / QQ 内置浏览器不支持 Web Push，必须用 Chrome / Safari 打开。
- iOS 需先「添加到主屏幕」再从图标打开，Safari 标签页无通知能力。

## 注意

- 7870 端口**没有**对公网放行（腾讯云安全组未开），也不需要开 —— 全部流量走 Caddy 的 443。
- 服务器上 80/443 归 Caddy（用户的「阿星 API」），8080/7863/7864 等端口已有服务，relay 只占 7870。
- VAPID 密钥在 `data/vapid.json`，删了会重新生成，已订阅设备需重订。

---

## v2 多租户（2026-11-24 部署）

之前是单 token 设计，所有人共用一个流，多人用会互相看到题。已改成多租户：

| 维度 | 隔离方式 |
|---|---|
| 身份 | 每人独立 token，存 `data/users.json` |
| 消息 | 带 `uid`，接口与 SSE 都只回自己的 |
| 设备 | 订阅带 `uid`，Web Push 只推本人的 |
| 已读 | 只改自己的 |

**管理员**：`u_10df9843`（名字「管理员」），token 沿用原来的 `9c8b37a8…78e4`，完整值不变。

**管理端**：https://api.youoy77.top/push/admin

**升级时的数据迁移**（已执行）：
- `users.json` 不存在 → 用旧 `PUSH_TOKEN` 建管理员，token 不变，客户端无感
- 4 条历史消息无 `uid` → 全部归到管理员
- `subs.json` 无 `uid` → 同样归管理员

**接口变化**：
- 新增 `/api/whoami`（我是谁、未读数、设备数）
- 新增 `/api/admin/users` 系列（仅管理员）
- `/api/health` 加了 `version` 和 `users`，不再暴露用户明细
- 其余路径与参数不变，老的 oj-solver 配置照常工作

**线上实测**（2026-11-24）：
- 建临时用户 → 推 1 条 → 管理员视角 4 条不含该条 → 临时用户视角 1 条
- 普通用户访问 `/api/admin/users` → 403
- 禁用用户 → 旧 token 立即 401；重置 token → 旧值立即失效
- 删除用户 → 连带删掉其消息（`removedMsgs` 返回条数）
- `tenant-e2e.mjs` 33 项全过

**开号给用户**：管理端点「生成 token」，把 token 发给他。他填进：
- 手机端 `https://api.youoy77.top/push/?token=<他的token>`
- oj-solver 的 `config.json` → `relay.token`
