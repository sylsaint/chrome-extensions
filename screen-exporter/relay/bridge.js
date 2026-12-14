#!/usr/bin/env node
/* screen-exporter 桥：扩展 ←长轮询→ 本地 HTTP 桥 ←CLI/Agent
 *
 *   node bridge.js serve                       # 前台起桥（扩展会自己连上来）
 *   node bridge.js status                      # 看扩展在不在线
 *   node bridge.js export --match index.html --seconds 5 --fps 24 --out /tmp/a.mp4
 *   node bridge.js stop
 *
 * 协议（全部 JSON，127.0.0.1:9345）：
 *   GET  /health          → {ok, waiting, queued}
 *   GET  /poll            → 长轮询 25s，有任务返回 {task:{id,spec}}，否则 {idle:true}
 *   POST /event           → 扩展上报 {taskId, phase, progress, message, file, error}
 *   POST /task            → CLI 投递任务 → {id}
 *   GET  /task/<id>       → {state, progress, message, file, error}
 *   GET  /shutdown        → 关桥
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const PORT = parseInt(process.env.BRIDGE_PORT || '9345', 10);
const VERSION = '2.0.0';
const STATE_FILE = path.join(require('os').tmpdir(), 'screen-exporter-bridge.json');

/* ---------------- 桥本体 ---------------- */
function serve() {
  const tasks = new Map();      // id → {spec, state, progress, message, file, error, t0}
  let waiter = null;            // 正在长轮询的扩展
  let lastSeen = 0;
  let lastTabs = [];            // 扩展每次轮询带上来的标签页快照

  const CORS = {
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'content-type',
    'access-control-allow-methods': 'GET,POST,OPTIONS'
  };
  const json = (res, code, obj) => {
    const s = JSON.stringify(obj);
    res.writeHead(code, Object.assign({ 'content-type': 'application/json', 'content-length': Buffer.byteLength(s) }, CORS));
    res.end(s);
  };
  const body = req => new Promise(r => {
    let b = '';
    req.on('data', c => { b += c; if (b.length > 5e6) req.destroy(); });
    req.on('end', () => { try { r(JSON.parse(b || '{}')); } catch (e) { r({}); } });
  });

  const nextQueued = () => [...tasks.values()].find(t => t.state === 'queued');

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const p = url.pathname;

    if (req.method === 'OPTIONS') { res.writeHead(204, CORS); return res.end(); }

    /* 页面直接把 MP4 字节 POST 过来：绕开浏览器下载，不弹保存框、路径精确 */
    if (p.startsWith('/upload/') && req.method === 'POST') {
      const taskId = p.slice(8);
      const t = tasks.get(taskId);
      const out = (t && t.spec && t.spec.out) ? t.spec.out
                : path.join(require('os').tmpdir(), `w2v-${taskId}.mp4`);
      try { fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true }); } catch (e) {}
      const ws = fs.createWriteStream(out);
      let bytes = 0;
      req.on('data', c => { bytes += c.length; });
      req.pipe(ws);
      ws.on('finish', () => {
        if (t) {
          t.state = 'done'; t.file = path.resolve(out); t.progress = 1;
          t.message = '已写入文件'; t.ms = Date.now() - t.t0;
        }
        const declared = (t && t.spec && t.spec.out) ? t.spec.out : out;
        json(res, 200, { ok: true, path: path.resolve(declared), bytes });
      });
      ws.on('error', e => json(res, 500, { ok: false, error: e.message }));
      return;
    }

    if (p === '/health') {
      lastSeen = waiter ? Date.now() : lastSeen;
      return json(res, 200, {
        ok: true, version: VERSION,
        waiting: waiter ? 1 : 0,
        online: waiter ? true : (Date.now() - lastSeen < 40000),
        queued: [...tasks.values()].filter(t => t.state === 'queued').length
      });
    }

    if (p === '/caps') {
      const online = waiter ? true : (Date.now() - lastSeen < 40000);
      return json(res, 200, {
        ok: true,
        bridge: { version: VERSION, port: PORT },
        extension: { online, lastSeen, tabs: lastTabs },
        ops: ['detect', 'shot', 'record', 'export'],
        notes: {
          detect: '问这个页面能不能确定性导出',
          shot: 'scope=viewport|full',
          record: '实时录制，需要用户手势授权 tabCapture',
          export: '确定性导出：动画页按 __seek，视频页按 currentTime（无音轨）'
        }
      });
    }

    if (p === '/poll') {
      lastSeen = Date.now();
      const raw = url.searchParams.get('tabs');
      if (raw) { try { lastTabs = JSON.parse(raw); } catch (e) {} }
      const t = nextQueued();
      if (t) {
        t.state = 'running'; t.t0 = Date.now();
        return json(res, 200, { task: { id: t.id, spec: t.spec } });
      }
      /* 挂起等任务，最多 25s —— 扩展 SW 有挂起请求就不会被回收 */
      if (waiter) { try { json(waiter.res, 200, { idle: true }); } catch (e) {} }
      waiter = { res, timer: null };
      waiter.timer = setTimeout(() => {
        if (waiter && waiter.res === res) { waiter = null; json(res, 200, { idle: true }); }
      }, 25000);
      res.on('close', () => { if (waiter && waiter.res === res) { clearTimeout(waiter.timer); waiter = null; } });
      return;
    }

    if (p === '/event' && req.method === 'POST') {
      const e = await body(req);
      const t = tasks.get(e.taskId);
      if (t) {
        t.state = e.phase === 'done' ? 'done' : e.phase === 'error' ? 'error' : 'running';
        if (typeof e.progress === 'number') t.progress = e.progress;
        if (e.message) t.message = e.message;
        if (e.file) t.file = e.file;
        if (e.error) t.error = e.error;
        if (e.extra) t.extra = e.extra;
        if (e.code) t.code = e.code;
        if (e.hint) t.hint = e.hint;
        if (t.state === 'done' || t.state === 'error') t.ms = Date.now() - t.t0;
      }
      return json(res, 200, { ok: true });
    }

    if (p === '/task' && req.method === 'POST') {
      const spec = await body(req);
      const id = 't' + Math.random().toString(36).slice(2, 9);
      tasks.set(id, { id, spec, state: 'queued', progress: 0, message: '排队中', t0: Date.now() });
      if (waiter) {
        const w = waiter; waiter = null; clearTimeout(w.timer);
        tasks.get(id).state = 'running';
        json(w.res, 200, { task: { id, spec } });
      }
      return json(res, 200, { id });
    }

    if (p.startsWith('/task/')) {
      const t = tasks.get(p.slice(6));
      if (!t) return json(res, 404, { error: 'no such task' });
      return json(res, 200, {
        state: t.state, progress: t.progress, message: t.message,
        file: t.file, error: t.error, code: t.code, hint: t.hint,
        extra: t.extra, ms: t.ms
      });
    }

    if (p === '/shutdown') { json(res, 200, { ok: true }); setTimeout(() => process.exit(0), 50); return; }

    json(res, 404, { error: 'not found' });
  });

  server.listen(PORT, '127.0.0.1', () => {
    console.log(`[bridge] 监听 http://127.0.0.1:${PORT}  (v${VERSION})`);
    try { fs.writeFileSync(STATE_FILE, JSON.stringify({ pid: process.pid, port: PORT })); } catch (e) {}
  });
  server.on('error', e => { console.error('[bridge] 端口占用？', e.message); process.exit(1); });
}

/* ---------------- CLI（面向 Agent：一行 JSON、明确退出码、可自证） ---------------- */
const EXIT = { ok: 0, failed: 1, usage: 2, timeout: 3, offline: 4 };

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function get(p) {
  const r = await fetch(`http://127.0.0.1:${PORT}${p}`);
  return r.json();
}
async function post(p, obj) {
  const r = await fetch(`http://127.0.0.1:${PORT}${p}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(obj)
  });
  return r.json();
}
async function ensureServer() {
  try { const h = await get('/health'); if (h.ok) return h; } catch (e) {}
  const child = spawn(process.execPath, [__filename, 'serve'], { detached: true, stdio: 'ignore' });
  child.unref();
  for (let i = 0; i < 40; i++) {
    await sleep(150);
    try { const h = await get('/health'); if (h.ok) return h; } catch (e) {}
  }
  throw new Error('桥没起来');
}

const argv = process.argv.slice(2);
const has = name => argv.includes('--' + name);
const flag = (name, def) => {
  const i = argv.indexOf('--' + name);
  if (i < 0) return def;
  const v = argv[i + 1];
  return (v === undefined || v.startsWith('--')) ? true : v;
};
const JSON_OUT = has('json');
const QUIET = JSON_OUT || has('quiet');

function emit(obj, human) {
  if (JSON_OUT) process.stdout.write(JSON.stringify(obj) + '\n');
  else if (human) console.log(human);
}
function die(code, message, hint, exitCode = EXIT.failed, extra) {
  emit({ ok: false, code, error: message, hint: hint || '', ...(extra || {}) },
    `✗ ${code}: ${message}` + (hint ? `\n  → ${hint}` : ''));
  process.exit(exitCode);
}
function progress(pct, msg) {
  if (QUIET) return;
  process.stderr.write(`\r  ${String(Math.round(pct)).padStart(3)}%  ${(msg || '').slice(0, 56)}          `);
}

/* ---- 目标 ---- */
function target() {
  const t = {
    match: flag('match', null),
    tabId: flag('tabId', null),
    title: flag('title', null)
  };
  if (!t.match && !t.tabId && !t.title) {
    die('USAGE', '需要一个页面标识',
      '--match <url片段> 或 --tabId <id> 或 --title <标题片段>；先跑 caps 看有哪些标签页',
      EXIT.usage);
  }
  return t;
}

/* ---- 自证：读回产物确认真的是能用的文件 ---- */
function probePng(file) {
  const b = fs.readFileSync(file);
  if (b.length < 24 || b.toString('binary', 1, 4) !== 'PNG') throw new Error('不是 PNG');
  return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) };
}
function probeVideo(file) {
  const swift = path.join(__dirname, '..', 'scripts', 'encoder.swift');
  const bin = path.join(require('os').tmpdir(), 'w2v-encoder');
  if (!fs.existsSync(bin)) {
    if (!fs.existsSync(swift)) throw new Error('找不到 scripts/encoder.swift');
    require('child_process').execFileSync('swiftc', ['-O', swift, '-o', bin], { stdio: 'ignore' });
  }
  const out = require('child_process').execFileSync(bin, ['probe', file], { encoding: 'utf8' });
  const num = re => { const m = out.match(re); return m ? Number(m[1]) : null; };
  return {
    duration: num(/duration=([\d.]+)s/),
    fps: num(/fps=([\d.]+)/),
    w: num(/size=(\d+)x/),
    h: num(/size=\d+x(\d+)/)
  };
}
function verify(file) {
  if (!file || !fs.existsSync(file)) return null;
  const ext = path.extname(file).toLowerCase();
  try {
    if (ext === '.png') return { kind: 'png', ...probePng(file) };
    if (ext === '.jpg' || ext === '.jpeg') return { kind: 'jpeg', bytes: fs.statSync(file).size };
    if (ext === '.mp4' || ext === '.webm' || ext === '.mov') {
      return { kind: ext.slice(1), ...probeVideo(file), bytes: fs.statSync(file).size };
    }
  } catch (e) { return { kind: ext.slice(1), verifyError: e.message }; }
  return null;
}

/* ---- 投递并等待 ---- */
async function runTask(spec, opts = {}) {
  const health = await ensureServer();
  const waitOnline = Number(flag('waitOnline', 35));
  if (!health.online) {
    progress(0, '等待扩展上线…');
    const t0 = Date.now();
    let ok = false;
    while (Date.now() - t0 < waitOnline * 1000) {
      await sleep(700);
      const h = await get('/health').catch(() => null);
      if (h && h.online) { ok = true; break; }
    }
    if (!ok) die('EXTENSION_OFFLINE', `扩展 ${waitOnline}s 内没上线`,
      '确认扩展已加载并启用；或在浏览器里点一下扩展图标唤醒 SW', EXIT.offline);
  }

  const timeout = Number(opts.timeout || flag('timeout', 240)) * 1000;
  if (opts.out) spec.out = path.resolve(opts.out);

  const { id } = await post('/task', spec);
  const t0 = Date.now();
  let lastMsg = '';
  while (Date.now() - t0 < timeout) {
    const st = await get('/task/' + id).catch(() => null);
    if (!st || st.state === 'queued' || st.state === 'running') {
      if (st && st.message && st.message !== lastMsg) { lastMsg = st.message; progress((st.progress || 0) * 100, st.message); }
      await sleep(300);
      continue;
    }
    if (!QUIET) process.stderr.write('\n');
    if (st.state === 'error') {
      die(st.code || 'TASK_FAILED', st.error || '任务失败', st.hint, EXIT.failed, { taskId: id });
    }
    let file = st.file;
    /* 桥没写 out（走浏览器下载的路径）时，按 --out 归一 */
    if (opts.out && file && path.resolve(file) !== path.resolve(opts.out)) {
      fs.mkdirSync(path.dirname(path.resolve(opts.out)), { recursive: true });
      try { fs.copyFileSync(file, opts.out); file = path.resolve(opts.out); } catch (e) {}
    }
    const result = {
      ok: true, op: spec.op || 'export', taskId: id, file,
      bytes: file && fs.existsSync(file) ? fs.statSync(file).size : null,
      ms: st.ms, ...(st.extra || {})
    };
    if (has('verify')) result.probe = verify(file);
    emit(result, `✓ ${result.op} → ${file}` +
      (result.bytes ? `  ${(result.bytes / 1048576).toFixed(2)}MB` : '') +
      (result.ms ? `  ${result.ms}ms` : '') +
      (result.probe ? `\n  probe: ${JSON.stringify(result.probe)}` : ''));
    process.exit(EXIT.ok);
  }
  if (!QUIET) process.stderr.write('\n');
  die('TIMEOUT', `扩展没有在 ${timeout / 1000}s 内完成`, '加大 --timeout，或先 detect 看看页面是否支持', EXIT.timeout, { taskId: id });
}

/* ---- 具体命令 ---- */
async function cmdCaps() {
  const h = await ensureServer();
  const caps = await get('/caps').catch(() => null);
  if (!caps) die('BRIDGE_DOWN', '桥没有响应 /caps', 'node relay/bridge.js serve', EXIT.offline);
  const ext = caps.extension || {};
  emit(caps, [
    `桥 v${caps.bridge.version} :${caps.bridge.port} · 扩展 ${ext.online ? '在线' : '离线'} · ${(ext.tabs || []).length} 个可用标签页`,
    ...(ext.tabs || []).map(t => `  ${String(t.id).padStart(4)}  ${t.title.slice(0, 40)}  ${t.url.slice(0, 60)}`),
    `支持的 op: ${caps.ops.join(', ')}`
  ].join('\n'));
}

async function cmdDetect() {
  const t = target();
  await runTask({ op: 'detect', ...t }, { out: null });
}

async function cmdShot() {
  const t = target();
  const scope = flag('scope', 'viewport');
  const format = flag('format', 'png');
  const out = flag('out', `shot-${Date.now()}.${format === 'jpeg' ? 'jpg' : 'png'}`);
  await runTask({ op: 'shot', ...t, scope, format, quality: Number(flag('quality', 92)) }, { out, timeout: 120 });
}

async function cmdRec() {
  const t = target();
  const seconds = Number(flag('seconds', 10));
  const format = flag('format', 'auto');
  const out = flag('out', `rec-${Date.now()}.${format === 'mp4' ? 'mp4' : 'webm'}`);
  await runTask({
    op: 'record', ...t, seconds, format,
    fps: Number(flag('fps', 30)), audio: has('audio'),
    bitrate: Number(flag('bitrate', 8))
  }, { out, timeout: seconds + 90 });
}

async function cmdExport() {
  const t = target();
  const spec = {
    op: 'export', ...t,
    seconds: flag('seconds', null) ? Number(flag('seconds')) : null,
    fps: Number(flag('fps', 30)),
    maxSide: Number(flag('maxSide', 1920)),
    direct: true                           /* Agent 场景一律直传：路径精确、不弹保存框 */
  };
  const out = flag('out', `export-${Date.now()}.mp4`);
  await runTask(spec, { out });
}

async function cmdStatus() {
  const h = await get('/health').catch(() => null);
  if (!h || !h.ok) {
    emit({ ok: false, code: 'BRIDGE_DOWN' }, '桥未运行');
    process.exit(EXIT.offline);
  }
  emit({ ok: true, ...h, port: PORT }, `桥 v${h.version} · 端口 ${PORT} · 扩展 ${h.online ? '在线' : '离线'} · 排队 ${h.queued}`);
}

/* ---------------- 入口 ---------------- */
const USAGE = `用法（每项都支持 --json / --verify / --timeout N）
  node bridge.js serve                                   起桥
  node bridge.js caps                                   扩展能力 + 可用标签页
  node bridge.js detect --match <url片段>               页面是否可确定性导出
  node bridge.js shot   --match … [--scope full] [--out a.png]
  node bridge.js rec    --match … --seconds 10 [--audio] [--out a.webm]
  node bridge.js export --match … [--seconds N] [--fps N] [--maxSide N] [--out a.mp4]
  node bridge.js status | stop

退出码：0 成功 / 1 任务失败 / 2 用法错误 / 3 超时 / 4 扩展离线`;

(async () => {
  const cmd = argv[0];
  if (cmd === 'serve') return serve();
  if (cmd === 'caps') return cmdCaps();
  if (cmd === 'detect') return cmdDetect();
  if (cmd === 'shot') return cmdShot();
  if (cmd === 'rec') return cmdRec();
  if (cmd === 'export') return cmdExport();
  if (cmd === 'status') return cmdStatus();
  if (cmd === 'stop') {
    await get('/shutdown').catch(() => {});
    emit({ ok: true }, '已请求关闭');
    return;
  }
  emit({ ok: false, code: 'USAGE' }, USAGE);
  process.exit(EXIT.usage);
})();
