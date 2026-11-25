// test/mock-cdp.mjs —— 假 Chromium 调试端点，用于无会话端到端验证
// 手写 WS 服务端（Node 只有 WS 客户端）：握手 + 文本帧收发足够
import http from 'node:http';
import crypto from 'node:crypto';

const MOCK_PAPER = {
  code: 200,
  data: {
    id: 555, uid: 777, cid: 9, title: 'Mock 试卷 · 端到端',
    rated_end_time: Math.floor(Date.now() / 1000) + 3600,
    now_time: Math.floor(Date.now() / 1000),
    is_carema: 1, carema_type: 1, is_screenrecording: 0, is_screenshot: 1, is_jump: 1,
    question_type: 'objective', objective_status: 0, subjective_status: 0,
  },
};
const MOCK_CARD = {
  code: 200,
  data: [
    { qid: 101, question_type: 1, score: 5, status: 0 },
    { qid: 102, question_type: 2, score: 10, status: 0 },
    { qid: 103, question_type: 4, score: 20, status: 0 },
    { qid: 104, question_type: 5, score: 5, status: 0 },
  ],
};
const MOCK_Q = {
  101: {
    code: 200,
    data: {
      id: 101, question_type: 1,
      describe: '<p>以下哪个状态码表示资源不存在？</p>',
      answer: [{ id: 11, title: '200 成功' }, { id: 12, title: '404 资源不存在' }, { id: 13, title: '500 服务器错误' }],
    },
  },
  102: {
    code: 200,
    data: {
      id: 102, question_type: 2,
      describe: '<p>以下属于关系型数据库的有？</p>',
      answer: [{ id: 21, title: 'MySQL' }, { id: 22, title: 'Redis' }, { id: 23, title: 'PostgreSQL' }],
    },
  },
  103: {
    code: 200,
    data: {
      id: 103, question_type: 4, oj_id: 8801,
      describe: '给定 n，求 1..n 之和',
      answer: [],
      programming: {
        input_format: '一个整数 n', output_format: '一个整数', sample_1: '3\n6',
        sample_2: '100\n5050', prompt: '注意 n 可能很大，用 long long', single_time: 1000, single_memory: 256,
      },
    },
  },
  104: {
    code: 200,
    data: {
      id: 104, question_type: 5,
      describe: '<p>TCP 三次握手的第一步，客户端发送 ____ 报文。</p>',
      answer: [], blanks: ['SYN'],
    },
  },
};

function frame(text) {
  const payload = Buffer.from(text, 'utf8');
  const len = payload.length;
  let head;
  if (len < 126) { head = Buffer.from([0x81, len]); }
  else if (len < 65536) { head = Buffer.alloc(4); head[0] = 0x81; head[1] = 126; head.writeUInt16BE(len, 2); }
  else { head = Buffer.alloc(10); head[0] = 0x81; head[1] = 127; head.writeBigUInt64BE(BigInt(len), 2); }
  return Buffer.concat([head, payload]);
}

function decode(buf) {
  if (buf.length < 2) return null;
  const opcode = buf[0] & 0x0f;
  const masked = (buf[1] & 0x80) !== 0;
  let len = buf[1] & 0x7f;
  let off = 2;
  if (len === 126) { len = buf.readUInt16BE(2); off = 4; }
  else if (len === 127) { len = Number(buf.readBigUInt64BE(2)); off = 10; }
  let mask = null;
  if (masked) { mask = buf.slice(off, off + 4); off += 4; }
  const data = buf.slice(off, off + len);
  if (mask) for (let i = 0; i < data.length; i++) data[i] ^= mask[i % 4];
  return { opcode, text: data.toString('utf8') };
}

function handleEval(expression) {
  // 考试页探测：findExamTarget 靠这段表达式给页面打分
  if (expression.includes('hasQ') && expression.includes('answer_item')) {
    return { hasQ: true, hasCard: true, hasId: true, hasOverlay: true, kw: true, opts: 3,
      url: 'https://oj.52jingsai.com/exam_jts_program/answer_oj.html', title: 'Mock 答题页' };
  }
  let payload;
  if (expression.includes('/index/Exam/cardPaper')) payload = MOCK_CARD;
  else if (expression.includes('/index/Exam/questionInfo')) {
    const m = expression.match(/id=(\d+)/) || expression.match(/id\\?=(\d+)/);
    const qid = m ? Number(m[1]) : 0;
    payload = MOCK_Q[qid] || { code: 500, msg: 'no such question' };
  } else if (expression.includes('/index/Exam/paper')) payload = MOCK_PAPER;
  else payload = { code: 404 };
  return { status: 200, body: JSON.stringify(payload) };
}

export function startMock(port = 0) {
  const server = http.createServer((req, res) => {
    const real = server.address().port;
    if (req.url === '/json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify([{
        type: 'page', id: 'MOCK', title: 'Mock 答题页',
        url: 'https://oj.52jingsai.com/exam_jts_program/answer_oj.html',
        webSocketDebuggerUrl: `ws://127.0.0.1:${real}/devtools/page/MOCK`,
      }]));
    }
    if (req.url === '/json/version') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ Browser: 'MockCDP/1.0', 'Protocol-Version': '1.3' }));
    }
    res.writeHead(404); res.end();
  });

  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    const accept = crypto.createHash('sha1')
      .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\nConnection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    let buf = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 2) {
        const f = decode(buf);
        if (!f) break;
        const totalLen = buf.length;
        // 简化：一帧一处理，按帧头长度切
        const len0 = buf[1] & 0x7f;
        let hl = 2;
        if (len0 === 126) hl = 4; else if (len0 === 127) hl = 10;
        const masked = (buf[1] & 0x80) !== 0;
        let plen = len0 === 126 ? buf.readUInt16BE(2) : len0 === 127 ? Number(buf.readBigUInt64BE(2)) : len0;
        const full = hl + (masked ? 4 : 0) + plen;
        if (buf.length < full) break;
        buf = buf.slice(full);
        if (f.opcode === 0x8) { socket.end(); return; }
        if (f.opcode !== 0x1) continue;
        let msg;
        try { msg = JSON.parse(f.text); } catch { continue; }
        if (msg.method === 'Runtime.evaluate') {
          const value = handleEval(String(msg.params?.expression || ''));
          socket.write(frame(JSON.stringify({ id: msg.id, result: { result: { type: 'object', value } } })));
        } else if (msg.id) {
          socket.write(frame(JSON.stringify({ id: msg.id, result: {} })));
        }
      }
    });
    socket.on('error', () => {});
  });

  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => resolve({
      port: server.address().port,
      close: () => new Promise((r) => server.close(r)),
    }));
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const p = Number(process.argv[2] || 9333);
  const s = await startMock(p);
  console.log(`mock CDP 端点: http://127.0.0.1:${s.port}/json`);
  console.log('试: node cli.mjs --pull --port ' + s.port);
}
