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
