// Minimal headless-browser driver (Chrome DevTools Protocol) with no dependencies. Node >= 18.
// Browser: set BROWSER to a Chrome/Edge executable, or rely on the default Edge install path.
const { spawn } = require('child_process');
const net = require('net');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const BROWSER = process.env.BROWSER || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const sleep = ms => new Promise(r => setTimeout(r, ms));

function wsConnect(url) {
  const u = new URL(url);
  return new Promise((resolve, reject) => {
    const sock = net.connect(Number(u.port), u.hostname);
    const ws = { onmessage: () => {}, send, close: () => sock.destroy() };
    let buf = Buffer.alloc(0), open = false, parts = [];
    sock.on('error', reject);
    sock.on('connect', () => sock.write(
      `GET ${u.pathname} HTTP/1.1\r\nHost: ${u.host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
      `Sec-WebSocket-Key: ${crypto.randomBytes(16).toString('base64')}\r\nSec-WebSocket-Version: 13\r\n\r\n`));
    sock.on('data', d => {
      buf = Buffer.concat([buf, d]);
      if (!open) {
        const i = buf.indexOf('\r\n\r\n');
        if (i < 0) return;
        if (!buf.toString('latin1', 0, i).includes(' 101 ')) return reject(new Error('websocket refused'));
        buf = buf.subarray(i + 4); open = true; resolve(ws);
      }
      for (;;) {
        if (buf.length < 2) return;
        let len = buf[1] & 127, off = 2;
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
        else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
        if (buf.length < off + len) return;
        const fin = buf[0] & 128, op = buf[0] & 15;
        if (op <= 2) {
          parts.push(buf.subarray(off, off + len));
          if (fin) { const text = Buffer.concat(parts).toString(); parts = []; ws.onmessage(text); }
        }
        buf = buf.subarray(off + len);
      }
    });
    function send(text) {
      const data = Buffer.from(text), mask = crypto.randomBytes(4);
      let head;
      if (data.length < 126) head = Buffer.from([0x81, 128 | data.length]);
      else if (data.length < 65536) { head = Buffer.alloc(4); head[0] = 0x81; head[1] = 254; head.writeUInt16BE(data.length, 2); }
      else { head = Buffer.alloc(10); head[0] = 0x81; head[1] = 255; head.writeBigUInt64BE(BigInt(data.length), 2); }
      for (let i = 0; i < data.length; i++) data[i] ^= mask[i & 3];
      sock.write(Buffer.concat([head, mask, data]));
    }
  });
}

// Opens a page. Returns { goto, eval, shot, viewport, logs, send, close }.
async function openBrowser(profileDir) {
  fs.rmSync(profileDir, { recursive: true, force: true });
  fs.mkdirSync(profileDir, { recursive: true });
  const proc = spawn(BROWSER, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${path.resolve(profileDir)}`,
    '--no-first-run', '--no-default-browser-check', '--hide-scrollbars', 'about:blank'], { stdio: 'ignore' });
  const portFile = path.join(profileDir, 'DevToolsActivePort');
  for (let i = 0; i < 100 && !fs.existsSync(portFile); i++) await sleep(100);
  await sleep(200);
  const port = fs.readFileSync(portFile, 'utf8').split('\n')[0];
  const target = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find(t => t.type === 'page');
  const ws = await wsConnect(target.webSocketDebuggerUrl);
  let id = 0; const waiting = new Map(), logs = [];
  ws.onmessage = text => {
    const m = JSON.parse(text);
    if (m.id) { const w = waiting.get(m.id); waiting.delete(m.id); m.error ? w.reject(new Error(m.error.message)) : w.resolve(m.result); return; }
    if (m.method === 'Runtime.exceptionThrown') logs.push('exception: ' + (m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text));
    if (m.method === 'Runtime.consoleAPICalled' && ['error', 'warning'].includes(m.params.type)) logs.push(`console.${m.params.type}: ${m.params.args.map(a => a.value ?? a.description).join(' ')}`);
    if (m.method === 'Log.entryAdded' && ['error', 'warning'].includes(m.params.entry.level)) logs.push(`${m.params.entry.level}: ${m.params.entry.text} ${m.params.entry.url || ''}`);
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    waiting.set(++id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params }));
  });
  await send('Page.enable'); await send('Runtime.enable'); await send('Log.enable');
  const evaluate = async expression => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };
  return {
    send, logs, eval: evaluate,
    viewport: (width, height, deviceScaleFactor = 1, mobile = false) =>
      send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor, mobile }),
    goto: async (url, wait = 1200) => { await send('Page.navigate', { url }); await sleep(wait); },
    shot: async (file, full = false) => {
      const r = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: full });
      fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
    },
    close: async () => { await send('Browser.close').catch(() => {}); ws.close(); proc.kill(); },
  };
}

module.exports = { openBrowser, sleep };
