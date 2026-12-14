#!/usr/bin/env node
/* 一条命令出片：给 URL（+可选时长），自动判定用什么方式抓，抓完自动编码 + 自检。
 *
 *   node export.js <url> [seconds] [out.mp4]
 *
 * 环境变量：
 *   FPS      输出帧率，默认 30
 *   W/H      输出尺寸，默认按源宽高比缩到 1920 长边
 *   PORT     接管已有调试端口（默认 9222，即 chrome-devtools MCP 用的那个）；
 *            端口上没有页面时就自己起一个 headless
 *   FRAMES   帧目录，默认临时目录
 *   KEEP=1   保留帧
 *
 * 自动判定：
 *   有 __seek + __dur + canvas  → 逐帧 toDataURL（最快最稳）
 *   有 __seek + __dur + 无 canvas → 逐帧 Page.captureScreenshot(clip)
 *   两者都没有（视频/纯实时页）  → screencast 实时录 N 秒，再重采样
 */
const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const URL_ = process.argv[2];
const SECS = process.argv[3] ? parseFloat(process.argv[3]) : null;
const OUT = process.argv[4] || path.join(process.cwd(), 'export.mp4');
const FPS = parseInt(process.env.FPS || '30', 10);
const ATTACH_PORT = parseInt(process.env.PORT || '9222', 10);
const FRAMES = process.env.FRAMES || fs.mkdtempSync(path.join(os.tmpdir(), 'export-frames-'));
const SELF_DIR = __dirname;

if (!URL_){ console.error('usage: export.js <url> [seconds] [out.mp4]'); process.exit(2); }
const sleep = ms => new Promise(r => setTimeout(r, ms));

class CDP {
  constructor(ws){
    this.ws = ws; this.id = 0; this.pending = new Map(); this.handlers = new Map();
    ws.addEventListener('message', ev => {
      const m = JSON.parse(ev.data);
      if (m.id && this.pending.has(m.id)){
        const { res, rej } = this.pending.get(m.id);
        this.pending.delete(m.id);
        m.error ? rej(new Error(m.error.message)) : res(m.result);
        return;
      }
      if (m.method && this.handlers.has(m.method)) for (const h of this.handlers.get(m.method)) h(m.params);
    });
  }
  on(m, fn){ (this.handlers.get(m) || this.handlers.set(m, []).get(m)).push(fn); }
  send(method, params, sessionId){
    const id = ++this.id;
    const msg = { id, method, params: params || {} };
    if (sessionId) msg.sessionId = sessionId;
    this.ws.send(JSON.stringify(msg));
    return new Promise((res, rej) => {
      const t = setTimeout(() => { this.pending.delete(id); rej(new Error('CDP timeout: ' + method)); }, 45000);
      this.pending.set(id, { res: v => { clearTimeout(t); res(v); }, rej: e => { clearTimeout(t); rej(e); } });
    });
  }
}

function devtoolsPort(){
  const p = process.env.DEVTOOLS_FILE ||
    path.join(os.homedir(), 'Library/Application Support/Google/Chrome/DevToolsActivePort');
  try {
    const [port, wsPath] = fs.readFileSync(p, 'utf8').trim().split('\n');
    return { port: parseInt(port, 10), wsPath: wsPath.trim() };
  } catch (e) { return null; }
}

async function connect(){
  /* 首选：接管已在运行的 Chrome（含 chrome-devtools MCP 那个）。
     它的 HTTP /json/* 是关闭的，但浏览器级 WebSocket 可用 → 用 Target.createTarget 新开标签，
     绝不去导航用户已有的标签页。 */
  if (process.env.NO_ATTACH !== '1'){
    const d = devtoolsPort();
    if (d && d.wsPath){
      try {
        const ws = new WebSocket(`ws://127.0.0.1:${d.port}${d.wsPath}`);
        await new Promise((res, rej) => {
          const t = setTimeout(() => rej(new Error('ws timeout')), 3000);
          ws.addEventListener('open', () => { clearTimeout(t); res(); });
          ws.addEventListener('error', () => { clearTimeout(t); rej(new Error('ws error')); });
        });
        const browser = new CDP(ws);
        const { targetId } = await browser.send('Target.createTarget', { url: URL_ });
        const { sessionId } = await browser.send('Target.attachToTarget',
          { targetId, flatten: true });
        console.log(`[连接] 接管已在运行的 Chrome（新开标签，端口 ${d.port}）`);
        return { cdp: browser, chrome: null, sid: sessionId, targetId, reused: false };
      } catch (e) {
        console.log('[连接] 接管失败（' + e.message + '），改为自起 headless');
      }
    }
  }

  const port = 9444;
  const profile = path.join(os.tmpdir(), 'export-profile-' + port);
  fs.rmSync(profile, { recursive: true, force: true });
  const chrome = spawn(CHROME, ['--headless=new', '--hide-scrollbars', '--mute-audio',
    '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader',
    '--autoplay-policy=no-user-gesture-required',
    `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`,
    '--window-size=1280,720', 'about:blank'], { stdio: 'ignore' });
  let list = null;
  for (let i = 0; i < 150; i++){
    try {
      list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      if (list.some(t => t.type === 'page')) break;
    } catch (e) {}
    await sleep(150);
  }
  const ws = new WebSocket(list.find(t => t.type === 'page').webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej); });
  console.log('[连接] 自己起了 headless');
  return { cdp: new CDP(ws), chrome, sid: null, targetId: null, reused: false };
}

function encoderBin(){
  const bin = path.join(os.tmpdir(), 'w2v-encoder');
  const src = path.join(SELF_DIR, 'encoder.swift');
  let rebuild = true;
  try { rebuild = fs.statSync(bin).mtimeMs < fs.statSync(src).mtimeMs; } catch (e) {}
  if (rebuild){
    console.log('[编码] 编译 encoder.swift …');
    execFileSync('swiftc', ['-O', src, '-o', bin], { stdio: 'ignore' });
  }
  return bin;
}

function fitSize(srcW, srcH){
  const maxSide = parseInt(process.env.W || '1920', 10);
  const ar = srcW / srcH;
  let w = srcW, h = srcH;
  if (Math.max(w, h) > maxSide){
    if (w >= h){ w = maxSide; h = Math.round(maxSide / ar); } else { h = maxSide; w = Math.round(maxSide * ar); }
  }
  return [w - (w % 2), h - (h % 2)];
}

async function main(){
  const { cdp, chrome, sid, targetId, reused } = await connect();
  const raw = cdp.send.bind(cdp);
  cdp.send = (m, p) => raw(m, p, sid);   /* 页面命令统一带 sessionId */
  const ev = async (expr, awaitPromise) => {
    const r = await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: !!awaitPromise });
    if (r.exceptionDetails) throw new Error('页面脚本报错: ' + (r.exceptionDetails.text || '') + ' ' +
      ((r.exceptionDetails.exception || {}).description || '').slice(0, 120));
    return r.result.value;
  };

  try {
    await cdp.send('Page.enable');
    if (!chrome){
      if (!reused){ await sleep(1800); }
    } else {
      await cdp.send('Emulation.setDeviceMetricsOverride',
        { width: 1280, height: 720, deviceScaleFactor: 2, mobile: false });
      await cdp.send('Page.navigate', { url: URL_ });
      await sleep(1200);
    }

    /* ── 能力探测 ── */
    let probe = null;
    for (let i = 0; i < 120; i++){
      const raw = await ev(`JSON.stringify((function(){
        var cs = [].slice.call(document.querySelectorAll('canvas')).map(function(c){ return {w:c.width,h:c.height}; });
        var v = document.querySelector('video');
        return {
          seek: typeof window.__seek === 'function',
          dur: (typeof window.__dur === 'number') ? window.__dur : null,
          canvases: cs,
          video: v ? {w: v.videoWidth, h: v.videoHeight, rs: v.readyState, d: v.duration} : null,
          dpr: devicePixelRatio,
          vw: innerWidth, vh: innerHeight
        };
      })())`);
      probe = JSON.parse(raw);
      if (probe.seek || (probe.video && probe.video.w > 0) || probe.canvases.length) break;
      if (i > 20 && !probe.seek && !probe.video) break;   /* 静态页也能按视图截 */
      await sleep(250);
    }
    if (!probe.dur && SECS) probe.dur = SECS;
    if (!probe.dur) probe.dur = SECS || 10;

    const bigCanvas = probe.canvases.sort((a, b) => b.w * b.h - a.w * a.h)[0];
    const mode = (probe.seek && probe.canvases.length) ? 'canvas'
              : (probe.seek) ? 'screenshot'
              : 'realtime';
    console.log(`[判定] seek=${probe.seek} dur=${probe.dur} ` +
      `canvas=${bigCanvas ? bigCanvas.w + 'x' + bigCanvas.h : '无'} ` +
      `video=${probe.video ? probe.video.w + 'x' + probe.video.h : '无'} → 模式=${mode}`);

    const total = Math.max(1, Math.round((SECS || probe.dur) * FPS));
    fs.mkdirSync(FRAMES, { recursive: true });
    for (const f of fs.readdirSync(FRAMES)) fs.unlinkSync(path.join(FRAMES, f));

    let srcW, srcH;
    const t0 = Date.now();

    if (mode === 'canvas'){
      const sel = 'document.querySelectorAll("canvas")[0]';
      const idx = await ev(`[].slice.call(document.querySelectorAll('canvas'))
        .map(function(c,i){return i;}).sort(function(a,b){
          var ca=document.querySelectorAll('canvas');
          return ca[b].width*ca[b].height - ca[a].width*ca[a].height; })[0]`);
      const expr0 = `document.querySelectorAll('canvas')[${idx}]`;
      srcW = bigCanvas.w; srcH = bigCanvas.h;
      for (let i = 0; i < total; i++){
        const t = (i / FPS).toFixed(4);
        /* 绘制与取图必须在同一个同步块 */
        const du = await ev(`(function(){window.__seek(${t});return (${expr0}).toDataURL('image/jpeg',0.96);})()`);
        fs.writeFileSync(path.join(FRAMES, `f_${String(i).padStart(5, '0')}.jpg`),
          Buffer.from(du.split(',')[1], 'base64'));
      }
    } else if (mode === 'screenshot'){
      const clipRaw = await ev(`JSON.stringify((function(){
        var b = document.body.getBoundingClientRect();
        return {x:0, y:0, width: innerWidth, height: innerHeight};
      })())`);
      const clip = Object.assign(JSON.parse(clipRaw), { scale: Math.min(2, probe.dpr || 1) });
      srcW = Math.round(clip.width * clip.scale); srcH = Math.round(clip.height * clip.scale);
      for (let i = 0; i < total; i++){
        const t = (i / FPS).toFixed(4);
        await ev(`window.__seek(${t})`);
        const shot = await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 95, clip });
        fs.writeFileSync(path.join(FRAMES, `f_${String(i).padStart(5, '0')}.jpg`),
          Buffer.from(shot.data, 'base64'));
      }
    } else {
      /* 实时：screencast 采 N 秒，再按时间戳重采样 */
      srcW = Math.round(probe.vw * (probe.dpr || 1));
      srcH = Math.round(probe.vh * (probe.dpr || 1));
      await ev(`(function(){var v=document.querySelector('video');
        if(v){v.muted=true; var p=v.play(); if(p&&p.catch)p.catch(function(){});}
        else if(window.__play){window.__play();}})()`);
      await sleep(1200);
      const frames = [];
      let stop = false;
      cdp.on('Page.screencastFrame', p => {
        if (stop) return;
        frames.push({ d: p.data, ts: p.metadata.timestamp });
        cdp.send('Page.screencastFrameAck', { sessionId: p.sessionId }).catch(() => {});
      });
      await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 92, maxWidth: srcW, maxHeight: srcH, everyNthFrame: 1 });
      await sleep(Math.round((SECS || probe.dur) * 1000));
      stop = true;
      await cdp.send('Page.stopScreencast');
      if (!frames.length) throw new Error('screencast 没拿到任何帧');
      let head = 0;
      while (head + 1 < frames.length && frames[head + 1].d === frames[head].d) head++;
      const body = frames.slice(head);
      const span = body[body.length - 1].ts - body[0].ts;
      const nOut = Math.max(1, Math.round(span * FPS));
      for (let k = 0; k < nOut; k++){
        const target = body[0].ts + k / FPS;
        let best = 0;
        for (let j = 0; j < body.length; j++){
          if (Math.abs(body[j].ts - target) < Math.abs(body[best].ts - target)) best = j;
        }
        fs.writeFileSync(path.join(FRAMES, `f_${String(k).padStart(5, '0')}.jpg`),
          Buffer.from(body[best].d, 'base64'));
      }
      console.log(`[抓帧] 实时 ${frames.length} 帧/${span.toFixed(2)}s，重采样为 ${nOut} 帧`);
    }

    if (mode !== 'realtime') console.log(`[抓帧] ${total} 帧，${((Date.now() - t0) / total).toFixed(0)}ms/帧`);

    const files = fs.readdirSync(FRAMES).filter(f => f.endsWith('.jpg')).sort();
    if (!files.length) throw new Error('没有抓到帧');
    if (files.length > 1 && fs.readFileSync(path.join(FRAMES, files[0])).equals(
        fs.readFileSync(path.join(FRAMES, files[files.length - 1])))){
      console.log('[警告] 首末帧完全相同，画面可能没动（检查 seek 是否真的改变了画面）');
    }

    const [ow, oh] = fitSize(srcW, srcH);
    console.log(`[编码] ${files.length} 帧 → ${ow}x${oh} @${FPS}fps`);
    execFileSync(encoderBin(), ['encode', FRAMES, OUT, String(FPS), String(ow), String(oh)], { stdio: 'inherit' });

    const st = fs.statSync(OUT);
    console.log(`\n[完成] ${OUT}  ${(st.size / 1048576).toFixed(1)}MB  ` +
      `${files.length / FPS}s  ${ow}x${oh}@${FPS}fps`);
    console.log(`[自检] 帧数=${files.length} 时长=${(files.length / FPS).toFixed(2)}s 帧目录=${FRAMES}`);
    if (!process.env.KEEP) { /* 默认保留，方便复查 */ }
  } finally {
    if (chrome) chrome.kill('SIGKILL');
    else if (targetId){ try { await raw('Target.closeTarget', { targetId }); } catch (e) {} }
  }
}

main().catch(e => { console.error('FAIL:', e.message); process.exit(1); });
