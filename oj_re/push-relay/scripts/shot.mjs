// scripts/shot.mjs —— 用 CDP 驱动 headless Chrome 截图 + 检查 DOM（避免 SSE 卡住 --screenshot）
// 用法：node scripts/shot.mjs <url> <out.png> [宽] [高] [等待ms]
import { spawn } from 'node:child_process';
import { writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { CDP, listTargets, waitPort } from '../../oj-solver/core/cdp.mjs';
import { sleep, findChrome } from '../../oj-solver/core/platform.mjs';

const url = process.argv[2];
const out = process.argv[3] || '/tmp/shot.png';
const W = Number(process.argv[4] || 390);
const H = Number(process.argv[5] || 844);
const WAIT = Number(process.argv[6] || 2500);
const PORT = 9400 + Math.floor(Math.random() * 90);

const exe = findChrome();
if (!exe) { console.error('没找到 Chrome'); process.exit(1); }

const child = spawn(exe, [
  '--headless=new', '--disable-gpu', '--hide-scrollbars',
  `--remote-debugging-port=${PORT}`, `--window-size=${W},${H}`,
  '--user-data-dir=/tmp/chrome-shot-profile', 'about:blank',
], { detached: true, stdio: 'ignore' });
child.unref();

if (!(await waitPort(PORT, 40))) { console.error('调试端口没起来'); process.exit(1); }
const targets = await listTargets(PORT);
const cdp = await CDP.connect(targets[0].webSocketDebuggerUrl);

await cdp.send('Page.enable');
await cdp.send('Runtime.enable');
await cdp.send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 2, mobile: true });
await cdp.send('Page.navigate', { url });
await sleep(WAIT);

const probe = await cdp.eval(`(() => {
  const pill = document.getElementById('unread');
  const ms = [...document.querySelectorAll('#list .m')];
  const ts = [...document.querySelectorAll('#list .ts')];
  return {
    title: document.title,
    sub: (document.getElementById('sub')||{}).textContent,
    pillHidden: pill ? pill.hidden : null,
    pillText: pill ? pill.textContent : null,
    pillDisplay: pill ? getComputedStyle(pill).display : null,
    msgs: ms.length,
    unread: document.querySelectorAll('#list .m.unread').length,
    tsCount: ts.length,
    tsTexts: ts.map(x => x.textContent),
    firstTitle: ms[0] ? ms[0].querySelector('.t').textContent : null,
  };
})()`);
console.log(JSON.stringify(probe, null, 2));

const shot = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
writeFileSync(out, Buffer.from(shot.data, 'base64'));
console.log('截图 →', out, existsSync(out) ? '' : '(写入失败)');

cdp.close();
try { process.kill(child.pid); } catch {}
process.exit(0);
