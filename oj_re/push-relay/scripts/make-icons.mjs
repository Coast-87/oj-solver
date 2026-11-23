// scripts/make-icons.mjs —— 零依赖生成 PWA 图标（192 / 512 PNG）
// PWA 安装要求 PNG，SVG 在部分浏览器不被接受，所以这里直接写 PNG
import zlib from 'node:zlib';
import { writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const OUT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');

const crcTable = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const t = Buffer.from(type, 'ascii');
  const body = Buffer.concat([t, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

function png(size) {
  const w = size, h = size;
  const raw = Buffer.alloc(h * (1 + w * 4));
  // 圆角半径
  const R = Math.round(size * 0.22);
  const inRound = (x, y) => {
    const cx = Math.min(Math.max(x, R), w - 1 - R);
    const cy = Math.min(Math.max(y, R), h - 1 - R);
    const dx = x - cx, dy = y - cy;
    return dx * dx + dy * dy <= R * R;
  };
  for (let y = 0; y < h; y++) {
    const row = y * (1 + w * 4);
    raw[row] = 0; // filter none
    for (let x = 0; x < w; x++) {
      const o = row + 1 + x * 4;
      if (!inRound(x, y)) { raw[o] = raw[o + 1] = raw[o + 2] = raw[o + 3] = 0; continue; }
      // 背景：从 #9A8CFA 到 #6E5AE6 的对角渐变
      const t = (x / w + y / h) / 2;
      let r = Math.round(154 + (110 - 154) * t);
      let g = Math.round(140 + (90 - 140) * t);
      let b = Math.round(250 + (230 - 250) * t);
      // 中间画一个白色消息气泡（圆角矩形 + 小尾巴）
      const bx0 = w * 0.24, bx1 = w * 0.76, by0 = h * 0.3, by1 = h * 0.62;
      const br = w * 0.075;
      const insideBubble = (() => {
        if (x < bx0 || x > bx1 || y < by0 || y > by1) return false;
        const cx = Math.min(Math.max(x, bx0 + br), bx1 - br);
        const cy = Math.min(Math.max(y, by0 + br), by1 - br);
        return (x - cx) ** 2 + (y - cy) ** 2 <= br * br;
      })();
      // 尾巴：一个小三角
      const tail = (y > by1 && y < by1 + h * 0.09 && x > w * 0.3 && x < w * 0.3 + (by1 + h * 0.09 - y) * 2.2);
      if (insideBubble || tail) { r = 255; g = 255; b = 255; }
      raw[o] = r; raw[o + 1] = g; raw[o + 2] = b; raw[o + 3] = 255;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;   // bit depth
  ihdr[9] = 6;   // RGBA
  ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

mkdirSync(OUT, { recursive: true });
for (const s of [192, 512]) {
  const f = path.join(OUT, `icon-${s}.png`);
  writeFileSync(f, png(s));
  console.log('写出', f);
}
