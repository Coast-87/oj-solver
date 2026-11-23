#!/bin/bash
# start-mac.command —— 双击启动（macOS）
cd "$(dirname "$0")" || exit 1

if ! command -v node >/dev/null 2>&1; then
  echo "需要 Node.js 22+：https://nodejs.org 或 brew install node"
  echo "按回车退出"; read -r _
  exit 1
fi

NODE_MAJOR=$(node -p "process.versions.node.split('.')[0]")
if [ "$NODE_MAJOR" -lt 22 ]; then
  echo "当前 Node $(node -v)，需要 22+（内置 WebSocket）"
  echo "按回车退出"; read -r _
  exit 1
fi

echo "oj-solver 启动中… 浏览器会自动打开 http://127.0.0.1:7861/"
echo "关掉这个窗口即结束。"
echo
exec node server.mjs --open --port 9222 --http-port 7861 "$@"
