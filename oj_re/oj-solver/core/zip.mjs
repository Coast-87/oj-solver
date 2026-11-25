// core/zip.mjs —— 最小 zip 读取器（零依赖，靠 Node 内置 zlib）
// 只做两件事：列条目、取条目内容。够读 xlsx / docx / 题目附件包。
// 中文文件名在 Windows 打的包里通常是 GBK，且没设 UTF-8 标志位，这里靠 TextDecoder('gbk') 兜。
import { inflateRawSync } from 'node:zlib';

const EOCD_SIG = 0x06054b50;   // End of Central Directory
const CEN_SIG = 0x02014b50;    // Central Directory Entry
const LOC_SIG = 0x04034b50;    // Local File Header

// 文件名解码：优先 UTF-8 标志位，否则按 GBK 试，最后退回 latin1
function decodeName(buf, isUtf8) {
  if (isUtf8) {
    try { return new TextDecoder('utf-8').decode(buf); } catch {}
  }
  const gbk = (() => { try { return new TextDecoder('gbk'); } catch { return null; } })();
  if (gbk) {
    try { return gbk.decode(buf); } catch {}
  }
  try { return new TextDecoder('utf-8').decode(buf); } catch {}
  return buf.toString('latin1');
}

export function readZip(buf) {
  // 从尾部往前找 EOCD（最多扫 64KB，注释最长 65535）
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('不是 zip（找不到 EOCD）');

  const count = buf.readUInt16LE(eocd + 10);
  const cenOff = buf.readUInt32LE(eocd + 16);
  const entries = [];
  let p = cenOff;

  for (let i = 0; i < count; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== CEN_SIG) break;
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const compSize = buf.readUInt32LE(p + 20);
    const rawSize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const locOff = buf.readUInt32LE(p + 42);
    const nameBuf = buf.subarray(p + 46, p + 46 + nameLen);
    const name = decodeName(nameBuf, (flags & 0x800) !== 0);

    entries.push({
      name,
      isDir: name.endsWith('/'),
      method,
      crc,
      compSize,
      size: rawSize,
      locOff,
    });
    p += 46 + nameLen + extraLen + commentLen;
  }

  const read = (entry) => {
    const lh = entry.locOff;
    if (buf.readUInt32LE(lh) !== LOC_SIG) throw new Error('local header 损坏: ' + entry.name);
    const nameLen = buf.readUInt16LE(lh + 26);
    const extraLen = buf.readUInt16LE(lh + 28);
    const start = lh + 30 + nameLen + extraLen;
    const raw = buf.subarray(start, start + entry.compSize);
    if (entry.method === 0) return Buffer.from(raw);         // stored
    if (entry.method === 8) return inflateRawSync(raw);      // deflate
    throw new Error(`不支持的压缩方式 ${entry.method}: ${entry.name}`);
  };

  // 按名字取（忽略大小写，兼容路径分隔符）
  const find = (needle) => {
    const n = String(needle).replace(/\\/g, '/').toLowerCase();
    return entries.find((e) => !e.isDir && e.name.replace(/\\/g, '/').toLowerCase() === n);
  };

  return { entries, read, find };
}

// 从 zip Buffer 里按名字取文本
export function readTextFromZip(buf, name) {
  const z = readZip(buf);
  const e = z.find(name);
  if (!e) return null;
  return z.read(e).toString('utf8');
}
