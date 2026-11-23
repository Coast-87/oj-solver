@echo off
chcp 65001 >nul
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo 需要 Node.js 22+：https://nodejs.org
  pause
  exit /b 1
)

for /f "delims=" %%v in ('node -p "process.versions.node.split('.')[0]"') do set NODE_MAJOR=%%v
if %NODE_MAJOR% LSS 22 (
  echo 当前 Node 版本过低，需要 22+（内置 WebSocket）
  node -v
  pause
  exit /b 1
)

echo oj-solver 启动中... 浏览器会自动打开 http://127.0.0.1:7861/
echo 关掉这个窗口即结束。
echo.
node server.mjs --open --port 9222 --http-port 7861 %*
pause
