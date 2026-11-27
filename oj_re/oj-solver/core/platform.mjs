// core/platform.mjs —— macOS / Windows 差异收敛点
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { homedir, tmpdir, platform } from 'node:os';
import path from 'node:path';

export const IS_WIN = platform() === 'win32';
export const IS_MAC = platform() === 'darwin';
export const OS_NAME = IS_WIN ? 'windows' : IS_MAC ? 'macos' : platform();

// Chrome 可执行文件候选（mac / win / linux 全覆盖）
export function chromeCandidates() {
  if (IS_WIN) {
    const pf = process.env['ProgramFiles'] || 'C:\\Program Files';
    const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const local = process.env['LOCALAPPDATA'] || path.join(homedir(), 'AppData', 'Local');
    return [
      path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    ];
  }
  if (IS_MAC) {
    return [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      path.join(homedir(), 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome'),
    ];
  }
  return ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge'];
}

export function findChrome() {
  for (const p of chromeCandidates()) if (existsSync(p)) return p;
  return null;
}

// 独立 profile 目录：不影响日常浏览器，登录一次长期复用
// Chrome 与 Edge 不能共用同一个 user-data-dir，按浏览器分开
export function profileDir(exe = '') {
  const tag = /edge/i.test(exe) ? 'chrome-profile-edge'
    : /chromium/i.test(exe) ? 'chrome-profile-chromium'
    : 'chrome-profile';
  const base = IS_WIN
    ? path.join(process.env['LOCALAPPDATA'] || path.join(homedir(), 'AppData', 'Local'), 'oj-solver', tag)
    : path.join(homedir(), 'Library', 'Application Support', 'oj-solver', tag);
  if (!existsSync(base)) mkdirSync(base, { recursive: true });
  return base;
}

// 按名字挑浏览器：chrome / edge / chromium / auto
export function findBrowserByKind(kind = 'auto') {
  const list = chromeCandidates();
  const match = (re) => list.find((p) => existsSync(p) && re.test(p));
  if (kind === 'edge') return match(/edge/i) || null;
  if (kind === 'chrome') return match(/google chrome|chrome\.exe/i) || null;
  if (kind === 'chromium') return match(/chromium/i) || null;
  return findChrome();
}

export function dataDir() {
  const base = IS_WIN
    ? path.join(process.env['LOCALAPPDATA'] || path.join(homedir(), 'AppData', 'Local'), 'oj-solver')
    : path.join(homedir(), 'Library', 'Application Support', 'oj-solver');
  if (!existsSync(base)) mkdirSync(base, { recursive: true });
  return base;
}

// 起一个带调试端口的 Chrome。独立 profile → 不会跟已开的 Chrome 抢单实例。
// 默认不预设考试站（about:blank），由你在里面自己登录、自己导航。
// 用 --disable-extensions 起：扩展开出的 background_page / service_worker / iframe
// 和 chrome-extension:// 页面不会被镜像层接上，也不占调试目标。
export function launchChrome({ port = 9222, url = 'about:blank', headless = false, bin = null } = {}) {
  const exe = bin || findChrome();
  if (!exe) throw new Error('未找到 Chrome / Edge。用 --chrome-bin 指定路径，或手动以 --remote-debugging-port=' + port + ' 启动');
  const args = [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profileDir(exe)}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-features=Translate',
    '--disable-extensions',
  ];
  if (headless) args.push('--headless=new');
  args.push(url);
  const child = spawn(exe, args, { detached: true, stdio: 'ignore' });
  child.unref();
  return { exe, pid: child.pid, port };
}

export function openBrowser(url) {
  if (IS_WIN) {
    spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref();
  } else if (IS_MAC) {
    spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
  } else {
    spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
  }
}

export function defaultOutDir() {
  return path.join(dataDir(), 'exports');
}

export function stampDir(prefix = 'run') {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return path.join(defaultOutDir(), `${prefix}-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`);
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export { tmpdir };
