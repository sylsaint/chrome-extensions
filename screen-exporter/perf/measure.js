/* 导出内核性能测量：墙钟 / CPU / 进程 RSS / 每帧耗时
 *
 * 用法：node measure.js <页面URL> [秒数] [fps] [maxSide] [dpr]
 *   node measure.js 'http://127.0.0.1:8777/index.html?still' 45 30 1920 2
 *   CORE=/path/to/other/core.js node measure.js ...   # 对比另一版内核
 *
 * 页面必须支持 ?still 与 window.__seek(t)（见 SKILL.md）。
 */
const { spawn, execSync } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const PORT = Number(process.env.PORT || 9501), PROFILE = path.join(os.tmpdir(), 'perf-measure');
const URL_ = process.argv[2] || 'http://127.0.0.1:8777/index.html?still';
const SECS = Number(process.argv[3] || process.env.SECS || 45);
const FPS = Number(process.argv[4] || process.env.FPS || 30);
const MAXSIDE = Number(process.argv[5] || process.env.MAXSIDE || 1920);
const DPR_ = Number(process.argv[6] || process.env.DPR || 2);
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  fs.rmSync(PROFILE, { recursive: true, force: true });
  const chrome = spawn(CHROME, ['--headless=new', '--hide-scrollbars', '--mute-audio',
    `--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`,
    '--window-size=1280,720', URL_], { stdio: 'ignore' });

  let list;
  for (let i = 0; i < 150; i++) {
    try { list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json(); if (list.some(t => t.type === 'page')) break; } catch (e) {}
    await sleep(150);
  }
  const ws = new WebSocket(list.find(t => t.type === 'page').webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.addEventListener('open', r); ws.addEventListener('error', j); });
  let id = 0; const pend = new Map();
  ws.addEventListener('message', e => {
    const m = JSON.parse(e.data);
    if (m.id && pend.has(m.id)) { const p = pend.get(m.id); pend.delete(m.id); m.error ? p.j(new Error(m.error.message)) : p.r(m.result); }
  });
  const send = (m, p = {}) => { const i = ++id; ws.send(JSON.stringify({ id: i, method: m, params: p })); return new Promise((r, j) => pend.set(i, { r, j })); };
  const ev = async (e, aw) => {
    const r = await send('Runtime.evaluate', { expression: e, returnByValue: true, awaitPromise: !!aw });
    if (r.exceptionDetails) return { err: (r.exceptionDetails.text + ' ' + ((r.exceptionDetails.exception || {}).description || '')).slice(0, 300) };
    return { v: r.result.value };
  };

  await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride',
    { width: 1280, height: 720, deviceScaleFactor: DPR_, mobile: false });
  await send('Page.navigate', { url: URL_ });
  await send('Performance.enable');
  await sleep(1500);

  const core = fs.readFileSync(process.env.CORE ||
    path.join(__dirname, '..', 'extension', 'core.js'), 'utf8');
  const inj = await ev(core);
  if (inj.err) { console.log('inject err', inj.err); process.exit(1); }

  const metrics = async () => {
    const m = await send('Performance.getMetrics');
    const o = {}; for (const x of m.metrics) o[x.name] = x.value; return o;
  };
  const heap = async () => {
    const h = await send('Runtime.getHeapUsage');
    return h.usedSize;
  };

  const m0 = await metrics();
  const h0 = await heap();
  await ev('window.__peakJs = 0; window.__mon = setInterval(()=>{ if (performance.memory) window.__peakJs = Math.max(window.__peakJs, performance.memory.usedJSHeapSize); }, 100)');

  /* 只统计本次启动的这个 Chrome 实例的进程（避免把用户自己的标签页算进来） */
  const ver = await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json();
  const bws = new WebSocket(ver.webSocketDebuggerUrl);
  await new Promise((r, j) => { bws.addEventListener('open', r); bws.addEventListener('error', j); });
  let bid = 0; const bpend = new Map();
  bws.addEventListener('message', e => {
    const m = JSON.parse(e.data);
    if (m.id && bpend.has(m.id)) { const p = bpend.get(m.id); bpend.delete(m.id); m.error ? p.j(new Error(m.error.message)) : p.r(m.result); }
  });
  const bsend = (m, p = {}) => { const i = ++bid; bws.send(JSON.stringify({ id: i, method: m, params: p })); return new Promise((r, j) => bpend.set(i, { r, j })); };
  const myPids = (await bsend('SystemInfo.getProcessInfo')).processInfo.map(p => p.id).filter(Boolean);

  const rssAll = () => {
    try {
      const out = execSync(`ps -o rss= -p ${myPids.join(',')}`, { encoding: 'utf8' });
      return out.trim().split('\n').reduce((s, l) => s + (parseInt(l.trim(), 10) || 0), 0) * 1024;
    } catch (e) { return 0; }
  };
  const rss0 = rssAll();
  const cpu0 = execSync(`ps -o time= -p ${myPids.join(',')}`, { encoding: 'utf8' })
    .trim().split('\n').reduce((s, l) => { const m = l.trim().split(':').map(Number); return s + (m.length === 3 ? m[0] * 3600 + m[1] * 60 + m[2] : m[0] * 60 + m[1]); }, 0);
  let rssPeak = rss0;
  const sampler = setInterval(() => { rssPeak = Math.max(rssPeak, rssAll()); }, 250);

  const t0 = Date.now();
  const res = await ev(`__w2v.run({fps:${FPS}, seconds:${SECS}, maxSide:${MAXSIDE}, filename:'perf.mp4'})`, true);
  const wall = Date.now() - t0;
  await sleep(400);
  clearInterval(sampler);
  const rss1 = rssAll();
  const cpu1 = execSync(`ps -o time= -p ${myPids.join(',')}`, { encoding: 'utf8' })
    .trim().split('\n').reduce((s, l) => { const m = l.trim().split(':').map(Number); return s + (m.length === 3 ? m[0] * 3600 + m[1] * 60 + m[2] : m[0] * 60 + m[1]); }, 0);

  await ev('clearInterval(window.__mon)');
  const peakJs = (await ev('window.__peakJs')).v;
  const m1 = await metrics();
  const h1 = await heap();

  const frames = Math.round(SECS * FPS);
  const d = k => (m1[k] - m0[k]);

  console.log(JSON.stringify({
    result: res.v || res.err,
    frames,
    wallMs: wall,
    msPerFrame: +(wall / frames).toFixed(1),
    taskDurationMs: +(d('TaskDuration') * 1000).toFixed(0),
    scriptDurationMs: +(d('ScriptDuration') * 1000).toFixed(0),
    scriptPct: +(d('ScriptDuration') / d('TaskDuration') * 100).toFixed(1),
    heapBeforeMB: +(h0 / 1048576).toFixed(1),
    heapAfterMB: +(h1 / 1048576).toFixed(1),
    peakJsHeapMB: +(peakJs / 1048576).toFixed(1),
    outMB: +((res.v && res.v.bytes || 0) / 1048576).toFixed(1),
    rssBeforeMB: +(rss0 / 1048576).toFixed(0),
    rssPeakMB: +(rssPeak / 1048576).toFixed(0),
    rssAfterMB: +(rss1 / 1048576).toFixed(0),
    rssDeltaPeakMB: +((rssPeak - rss0) / 1048576).toFixed(0),
    cpuSeconds: cpu1 - cpu0,
    cpuCores: +(((cpu1 - cpu0) / (wall / 1000))).toFixed(2),
    peakPerOutputByte: +(((rssPeak - rss0) / (res.v && res.v.bytes || 1))).toFixed(2)
  }, null, 2));

  chrome.kill('SIGKILL');
  process.exit(0);
})();
