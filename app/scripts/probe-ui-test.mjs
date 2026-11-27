// Exercises the packaged WebView and both probe engines on a disposable Windows runner.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { createServer, connect } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

if (!process.env.GITHUB_ACTIONS || process.platform !== 'win32') {
  throw new Error('This test starts a disposable native client on a Windows CI runner.');
}
const root = path.resolve(import.meta.dirname, '../..');
const scratch = await mkdtemp(path.join(tmpdir(), 'ninja-probe-ui-'));
const profileDir = path.join(scratch, 'appdata');
await mkdir(profileDir);
const uuid = randomUUID();
const children = [];
const sockets = new Set();
let ws;

async function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}
async function newPort() {
  const server = createServer();
  const port = await listen(server);
  await new Promise((resolve) => server.close(resolve));
  return port;
}
async function until(fn, label, timeout = 20000) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try { const value = await fn(); if (value) return value; } catch (error) { last = error; }
    await delay(60);
  }
  throw new Error(label + (last ? ' (' + last + ')' : ''));
}
function start(exe, args, env = {}) {
  const child = spawn(exe, args, { windowsHide: true, stdio: 'inherit', env: { ...process.env, ...env } });
  children.push(child);
  return child;
}
function canConnect(port) {
  return new Promise((resolve) => {
    const socket = connect(port, '127.0.0.1');
    socket.once('connect', () => { socket.end(); resolve(true); });
    socket.once('error', () => resolve(false));
  });
}
const silent = createServer((socket) => {
  sockets.add(socket);
  socket.on('error', () => {});
  socket.on('close', () => sockets.delete(socket));
});
try {
  const silentPort = await listen(silent);
  const serverPort = await newPort();
  const cdpPort = await newPort();
  const cfg = path.join(scratch, 'loopback-vless.json');
  await writeFile(cfg, JSON.stringify({
    log: { disabled: true },
    inbounds: [{ type: 'vless', listen: '127.0.0.1', listen_port: serverPort, users: [{ uuid }] }],
    outbounds: [{ type: 'direct' }],
  }));
  const serverExe = path.join(root, 'engines/bin/sing-box-1.14.2/sing-box-1.14.2-windows-amd64/sing-box.exe');
  start(serverExe, ['run', '-c', cfg]);
  await until(() => canConnect(serverPort), 'local VLESS fixture did not start');

  start(path.join(root, 'target/release/ninja-vpn.exe'), [], {
    APPDATA: profileDir, LOCALAPPDATA: profileDir, WEBVIEW2_USER_DATA_FOLDER: path.join(scratch, 'webview'),
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--remote-debugging-port=' + cdpPort,
  });
  const page = await until(async () => {
    const pages = await (await fetch('http://127.0.0.1:' + cdpPort + '/json/list')).json();
    return pages.find((p) => p.type === 'page' && p.url.includes('tauri.localhost'));
  }, 'no packaged WebView', 45000);
  ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  const pending = new Map();
  let next = 0;
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  };
  async function evaluate(expression) {
    const id = ++next;
    const answer = new Promise((resolve) => pending.set(id, resolve));
    ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, returnByValue: true, awaitPromise: true } }));
    const msg = await answer;
    if (msg.error || msg.result.exceptionDetails) throw new Error(JSON.stringify(msg.error ?? msg.result.exceptionDetails));
    return msg.result.result.value;
  }
  await until(() => evaluate("!!document.querySelector('.panel') && !!window.__TAURI_INTERNALS__"), 'native profiles missing');
  const fixtures = [
    ['Fast', 'vless://' + uuid + '@127.0.0.1:' + serverPort + '?type=tcp&security=none#Fast'],
    ['Silent', 'vless://' + uuid + '@127.0.0.1:' + silentPort + '?type=xhttp&security=tls&sni=localhost#Silent'],
  ];
  for (const [name, link] of fixtures) {
    await evaluate("window.__TAURI_INTERNALS__.invoke('add_source'," + JSON.stringify({ name, link }) + ').then(() => true)');
  }
  await evaluate("localStorage.setItem('ninja.lang', JSON.stringify('ru')); setTimeout(() => location.reload(), 10); true");
  await until(() => evaluate("document.querySelectorAll('.source').length === 2"), 'fixture profiles missing');
  await evaluate("document.querySelector('.panel-head button[title]').click()");
  await until(() => evaluate("document.querySelector('.probe-progress progress') && !!document.querySelector('.probe-active')"), 'active row missing');
  const partial = await until(() => evaluate("document.querySelector('progress')?.value === 1 && document.querySelector('.latency.good,.latency.ok,.latency.slow')?.textContent"), 'first latency never appeared during the run');
  const current = await evaluate("document.querySelector('.probe-current').innerText");
  assert.match(current, /Silent/);
  console.log('First live latency:', partial, '| current:', current);
  await evaluate("document.querySelector('.panel-head button:last-child').click()");
  await evaluate("Array.from(document.querySelectorAll('nav button')).find(b=>b.textContent.includes('Профили')).click()");
  assert.equal(await evaluate("document.querySelector('.panel-head button[title]').disabled"), true);
  await until(() => evaluate("document.querySelector('.probe-count')?.textContent === 'Готово · ответили 1 из 2'"), 'unexpected final counts');
  assert.equal(await evaluate("document.querySelectorAll('.latency.fail').length"), 1);

  await evaluate("Array.from(document.querySelectorAll('.source')).find(s=>s.querySelector('.source-name').textContent==='Fast').querySelector('.source-head button.icon-btn').click()");
  await evaluate("Array.from(document.querySelectorAll('[role=menuitem]')).find(b=>b.textContent.includes('роверить')).click()");
  await until(() => evaluate("document.querySelector('.probe-count')?.textContent === 'Готово · ответили 1 из 1'"), 'single-source repeat failed');
  assert.equal(await evaluate("window.__TAURI_INTERNALS__.invoke('status').then(s => s.state)"), 'disconnected');
  console.log('Packaged UI passed: live status, partial latency, close/reopen, timeout, single-source repeat.');
} finally {
  ws?.close();
  for (const child of children.reverse()) if (child.exitCode === null) child.kill();
  for (const socket of sockets) socket.destroy();
  silent.close();
}
