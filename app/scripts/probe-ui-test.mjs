// Exercises the packaged WebView and both probe engines on a disposable Windows runner.
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID, X509Certificate } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer, connect } from 'node:net';
import { createServer as httpServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

if (!process.env.GITHUB_ACTIONS || process.platform !== 'win32') {
  throw new Error('This test starts a disposable native client on a Windows CI runner.');
}
const installDir = process.env.NINJA_TEST_INSTALL_DIR;
assert.ok(installDir, 'installer test directory is required');
const scratch = await mkdtemp(path.join(tmpdir(), 'ninja-probe-ui-'));
const profileDir = path.join(scratch, 'appdata');
await mkdir(profileDir);
const uuid = randomUUID();
const children = [];
const sockets = new Set();
let ws;
let tunnel;
let testThumbprint;
let inspectView;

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
const echo = createServer((socket) => { socket.on('error', () => {}); socket.pipe(socket); });
const directOrigin = httpServer((_req, res) => res.end('DIRECT'));
const remoteOrigin = httpServer((_req, res) => res.end('VPN'));
try {
  const directOriginPort = await listen(directOrigin);
  const remoteOriginPort = await listen(remoteOrigin);
  const silentPort = await listen(silent);
  const echoPort = await listen(echo);
  const serverPort = await newPort();
  const cdpPort = await newPort();
  const cfg = path.join(scratch, 'loopback-vless.json');
  const cert = path.join(scratch, 'loopback.pem');
  const key = path.join(scratch, 'loopback.key');
  // The one-use certificate lives on this disposable Windows VM.
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=ninja-probe-fixture', '-addext', 'subjectAltName=DNS:localhost',
    '-addext', 'extendedKeyUsage=serverAuth', '-keyout', key, '-out', cert], { stdio: 'pipe', timeout: 15000 });
  execFileSync('certutil', ['-f', '-addstore', 'Root', cert], { stdio: 'pipe', timeout: 15000 });
  testThumbprint = new X509Certificate(await readFile(cert)).fingerprint.replaceAll(':', '');
  console.log('Trusted the local TLS fixture on the disposable runner.');
  await writeFile(cfg, JSON.stringify({
    log: { disabled: true },
    inbounds: [{ type: 'vless', listen: '127.0.0.1', listen_port: serverPort, users: [{ uuid }],
      tls: { enabled: true, certificate_path: cert, key_path: key } }],
    outbounds: [{ type: 'direct', tag: 'local' }],
    route: { rules: [{ domain: ['ninja-ci-direct.ru', 'ninja-ci-foreign.test'], action: 'route', outbound: 'local',
      override_address: '127.0.0.1', override_port: remoteOriginPort }] },
  }));
  const serverExe = path.join(installDir, 'engines/bin/sing-box-1.14.2/sing-box-1.14.2-windows-amd64/sing-box.exe');
  start(serverExe, ['run', '-c', cfg]);
  await until(() => canConnect(serverPort), 'local VLESS fixture did not start');

  start(path.join(installDir, 'ninja-vpn.exe'), [], {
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
    let timer;
    try {
      const answer = new Promise((resolve, reject) => {
        pending.set(id, resolve);
        timer = setTimeout(() => reject(new Error('WebView response timed out')), 8000);
      });
      ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, returnByValue: true, awaitPromise: true } }));
      const msg = await answer;
      if (msg.error || msg.result.exceptionDetails) throw new Error(JSON.stringify(msg.error ?? msg.result.exceptionDetails));
      return msg.result.result.value;
    } finally {
      clearTimeout(timer);
      pending.delete(id);
    }
  }
  inspectView = () => evaluate("({ progress: document.querySelector('.probe-progress')?.innerText, rows: [...document.querySelectorAll('.latency')].map(e => [e.textContent, e.title]) })");
  await until(() => evaluate("!!document.querySelector('.panel') && !!window.__TAURI_INTERNALS__"), 'native profiles missing');
  const fixtures = [
    ['Fast', 'vless://' + uuid + '@ninja-probe.test:' + serverPort + '?type=tcp&security=tls&sni=localhost#Fast'],
    ['Silent', 'vless://' + uuid + '@ninja-probe.test:' + silentPort + '?type=xhttp&security=tls&sni=localhost#Silent'],
  ];
  for (const [name, link] of fixtures) {
    const added = await evaluate("window.__TAURI_INTERNALS__.invoke('add_source'," + JSON.stringify({ name, link }) + ')');
    assert.equal(added.servers[0]?.problem, null, name + ' must be eligible for the native probe');
  }
  await evaluate("localStorage.setItem('ninja.lang', JSON.stringify('ru')); setTimeout(() => location.reload(), 10); true");
  await until(() => evaluate("document.querySelectorAll('.source').length === 2"), 'fixture profiles missing');
  await evaluate("window.__TAURI_INTERNALS__.invoke('list_sources').then(s => window.__TAURI_INTERNALS__.invoke('connect_vpn', {keys:[s.find(x=>x.name==='Fast').servers[0].key], autoRecover:false, except:null}))");
  const session = await until(async () => {
    const state = await evaluate("window.__TAURI_INTERNALS__.invoke('status')");
    if (state.state === 'failed') throw new Error(state.message);
    return state.state === 'connected' && state;
  }, 'disposable proxy session did not connect', 45000);
  // One TCP stream through the actual session. It cannot reconnect between assertions.
  tunnel = connect(session.port, '127.0.0.1');
  tunnel.setTimeout(30000, () => tunnel.destroy());
  const lines = createInterface({ input: tunnel, crlfDelay: Infinity })[Symbol.asyncIterator]();
  tunnel.write('CONNECT 127.0.0.1:' + echoPort + ' HTTP/1.1\r\nHost: 127.0.0.1:' + echoPort + '\r\n\r\n');
  assert.match((await lines.next()).value ?? '', /^HTTP\/1\.[01] 200/);
  for (;;) {
    const header = await lines.next();
    assert.equal(header.done, false, 'tunnel closed during CONNECT');
    if (header.value === '') break;
  }
  async function heartbeat() {
    const marker = randomUUID();
    tunnel.write(marker + '\r\n');
    assert.equal((await lines.next()).value, marker, 'existing VPN stream was interrupted');
  }
  await heartbeat();
  await evaluate("document.querySelector('.panel-head button[title]').click()");
  await until(() => evaluate("document.querySelector('.probe-progress progress') && !!document.querySelector('.probe-active')"), 'active row missing');
  const partial = await until(() => evaluate("document.querySelector('progress')?.value === 1 && document.querySelector('.latency.good,.latency.ok,.latency.slow')?.textContent"), 'first latency never appeared during the run');
  const current = await evaluate("document.querySelector('.probe-current').innerText");
  assert.match(current, /Silent/);
  console.log('First live latency:', partial, '| current:', current);
  await heartbeat();
  await evaluate("document.querySelector('.panel-head button:last-child').click()");
  await evaluate("Array.from(document.querySelectorAll('nav button')).find(b=>b.textContent.includes('Профили')).click()");
  assert.equal(await evaluate("document.querySelector('.panel-head button[title]').disabled"), true);
  await until(() => evaluate("document.querySelector('.probe-count')?.textContent === 'Готово · ответили 1 из 2'"), 'unexpected final counts');
  assert.equal(await evaluate("document.querySelectorAll('.latency.fail').length"), 1);

  await evaluate("Array.from(document.querySelectorAll('.source')).find(s=>s.querySelector('.source-name').textContent==='Fast').querySelector('.source-head button.icon-btn').click()");
  await evaluate("Array.from(document.querySelectorAll('[role=menuitem]')).find(b=>b.textContent.includes('роверить')).click()");
  await until(() => evaluate("document.querySelector('.probe-count')?.textContent === 'Готово · ответили 1 из 1'"), 'single-source repeat failed');
  const legacy = await evaluate("window.__TAURI_INTERNALS__.invoke('list_sources').then(s => window.__TAURI_INTERNALS__.invoke('probe_source', {id:s.find(x=>x.name==='Fast').id}))");
  assert.equal(legacy.length, 1);
  assert.ok(typeof legacy[0].ms === 'number');
  await heartbeat();
  const after = await evaluate("window.__TAURI_INTERNALS__.invoke('status')");
  assert.equal(after.state, 'connected');
  assert.equal(after.port, session.port);
  assert.equal(after.key, session.key);
  if (process.env.NINJA_TEST_RU_DIRECT) {
    async function route(port, host) {
      const { stdout } = await promisify(execFile)('curl.exe', ['--silent', '--show-error', '--fail', '--max-time', '10', '--noproxy', 'nonexistent.invalid',
        '--proxy', 'socks5h://127.0.0.1:' + port, 'http://' + host + ':' + directOriginPort], { encoding: 'utf8' });
      return stdout;
    }
    assert.equal(await route(session.port, 'ninja-ci-direct.ru'), 'VPN');
    await evaluate("document.querySelectorAll('.bottom-nav button')[2].click()");
    assert.equal(await evaluate("document.querySelector('#region-title').innerText"), 'Российские сервисы без VPN');
    assert.equal(await evaluate("document.querySelector('.region-label input').checked"), false);
    await evaluate("document.querySelector('.region-label input').click()");
    await until(() => evaluate("document.querySelector('.region-rule [role=status]') && JSON.parse(localStorage.getItem('ninja.directRu'))"), 'staged change missing');
    assert.equal(await route(session.port, 'ninja-ci-direct.ru'), 'VPN');
    await heartbeat();
    await evaluate("document.querySelectorAll('.bottom-nav button')[0].click()");
    await until(() => evaluate("!!document.querySelector('.primary')"), 'connection view missing');
    await evaluate("document.querySelector('.primary').click()");
    await until(() => evaluate("document.querySelector('.app').dataset.state === 'disconnected'"), 'fixture did not disconnect');
    const beforeReload = await evaluate("performance.timeOrigin");
    await evaluate("localStorage.setItem('ninja.server', " + JSON.stringify(JSON.stringify(session.key)) + "); setTimeout(()=>location.reload(),20); true");
    await until(() => evaluate("performance.timeOrigin !== " + beforeReload + " && document.querySelector('.primary')?.disabled === false"), 'reloaded app did not restore its profile');
    await evaluate("document.querySelector('.primary').click()");
    const next = await until(async () => {
      const s = await evaluate("window.__TAURI_INTERNALS__.invoke('status')");
      if (s.state === 'failed') throw Error(s.message);
      return s.state === 'connected' && s;
    }, 'could not reconnect through the packaged UI', 45000);
    assert.equal(next.directRu, true);
    assert.equal(await route(next.port, 'ninja-ci-direct.ru'), 'DIRECT');
    assert.equal(await route(next.port, 'ninja-ci-foreign.test'), 'VPN');
    console.log('Packaged app: switch persisted, existing stream stayed up, domestic origin reached directly and foreign origin via VLESS.');
  }
  console.log('Installed UI passed: live status, partial latency, close/reopen, timeout, single-source repeat; the existing VPN stream carried all three heartbeats.');
} catch (error) {
  if (inspectView) console.error('Fixture window:', await inspectView().catch(String));
  throw error;
} finally {
  tunnel?.destroy();
  ws?.close();
  for (const child of children.reverse()) if (child.exitCode === null) child.kill();
  for (const socket of sockets) socket.destroy();
  silent.close();
  echo.close();
  directOrigin.close();
  remoteOrigin.close();
  if (testThumbprint) execFileSync('certutil', ['-delstore', 'Root', testThumbprint], { stdio: 'pipe', timeout: 15000 });
}
