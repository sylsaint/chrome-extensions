#!/usr/bin/env node
/* 网页动画逐帧抓取（CDP）
 *
 * 用法：
 *   PAGE="file:///abs/index.html?still" FPS=24 SCALE=2 node grab.js
 *
 * 环境变量：
 *   PAGE    目标 URL（建议带 ?still，让页面只画一帧、不空转）   必填
 *   FPS     帧率，默认 24
 *   SCALE   deviceScaleFactor，默认 2（2560x1440 源，缩到 1080p 更锐）
 *   OUT     输出目录，默认 ./frames
 *   FMT     png | jpeg，默认 jpeg（PNG 的 data URL 会超过 2MB 挂死 CDP）
 *   Q       jpeg 质量，默认 0.96
 *   TEST    只抓前 N 帧做快速验证
 *   CANVAS  画布选择器，默认 #stage；不传则取页面里最大的 canvas
 *   PORT    调试端口，默认 9333
 *   GPU     1 = 用 SwiftShader 跑 WebGL（不加 --disable-gpu）；2D 内容留空即可
 *   ATTACH  1 = 不新起浏览器，接管已在运行的调试端口（如 chrome-devtools MCP 用的 9222）
 *           此时 PORT 默认 9222，PAGE 可留空（取第一个 page）
 *   MODE    canvas | screenshot，默认 canvas
 *           canvas     = 页面自绘 + element.toDataURL()（2D/WebGL canvas 首选）
 *           screenshot = 页面自绘 + Page.captureScreenshot(clip)
 *                        没有 canvas 时用它：SVG / HTML-CSS / iframe / 视频静止帧
 *   CLIP    screenshot 模式下的截图区域选择器（CSS 像素）；不传则整视口
 */
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const CHROME = process.env.CHROME ||
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const ATTACH = process.env.ATTACH === '1';
const PORT = parseInt(process.env.PORT || (ATTACH ? '9222' : '9333'), 10);
const PAGE_URL = process.env.PAGE;
const FPS = parseFloat(process.env.FPS || '24');
const SCALE = parseFloat(process.env.SCALE || '2');
const FMT = process.env.FMT || 'jpeg';
const Q = parseFloat(process.env.Q || '0.96');
const TEST = parseInt(process.env.TEST || '0', 10);
const OUT = process.env.OUT || path.join(process.cwd(), 'frames');
const CANVAS = process.env.CANVAS || '';
const MODE = process.env.MODE || 'canvas';
const CLIP = process.env.CLIP || '';
const PROFILE = path.join(require('os').tmpdir(), 'cdp-export-profile-' + PORT);

const sleep = ms => new Promise(r => setTimeout(r, ms));
if (!PAGE_URL){ console.error('PAGE is required'); process.exit(2); }

class CDP {
  constructor(ws){
    this.ws = ws; this.id = 0; this.pending = new Map();
    ws.addEventListener('message', ev => {
      const m = JSON.parse(ev.data);
      if (m.id && this.pending.has(m.id)){
        const { res, rej } = this.pending.get(m.id);
        this.pending.delete(m.id);
        m.error ? rej(new Error(m.error.message)) : res(m.result);
      }
    });
  }
  send(method, params){
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params: params || {} }));
    return new Promise((res, rej) => {
      /* 没有超时的话，坏帧会让脚本静默卡死，看起来像"跑得慢" */
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rej(new Error('CDP timeout: ' + method));
      }, 45000);
      this.pending.set(id, {
        res: v => { clearTimeout(timer); res(v); },
        rej: e => { clearTimeout(timer); rej(e); }
      });
    });
  }
}

async function attach(){
  let list = null;
  for (let i = 0; i < 60; i++){
    try {
      list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      if (list.some(t => t.type === 'page')) break;
    } catch (e) { /* 端口没开 */ }
    await sleep(200);
  }
  const pages = (list || []).filter(t => t.type === 'page');
  if (!pages.length){
    throw new Error(`端口 ${PORT} 上没有可用的 page。` +
      `请先在 chrome://inspect/#remote-debugging 打开远程调试（或让 MCP 拉起浏览器）`);
  }
  let page = pages[0];
  if (PAGE_URL){
    const hit = pages.find(p => p.url.startsWith(PAGE_URL.split('?')[0]));
    if (hit) page = hit;
  }
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    ws.addEventListener('open', res);
    ws.addEventListener('error', rej);
  });
  console.log(`attached: ${page.url.slice(0, 90)}`);
  return { chrome: null, cdp: new CDP(ws) };   // chrome=null → 结束时不去杀别人的浏览器
}

async function launch(){
  fs.rmSync(PROFILE, { recursive: true, force: true });   // 残留配置目录会占锁
  const args = [
    '--headless=new', '--hide-scrollbars', '--mute-audio',
    '--no-first-run', '--no-default-browser-check',
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${PROFILE}`,
    '--window-size=1280,720', 'about:blank'
  ];
  if (process.env.GPU === '1'){
    /* WebGL 页面不能带 --disable-gpu：拿不到 context，页面的 __seek 都可能压根没定义 */
    args.splice(1, 0, '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader');
  } else {
    args.splice(1, 0, '--disable-gpu');
  }
  const chrome = spawn(CHROME, args, { stdio: 'ignore' });

  let list = null;
  for (let i = 0; i < 150; i++){
    try {
      list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      if (list.some(t => t.type === 'page')) break;
    } catch (e) { /* 还没起来 */ }
    await sleep(150);
  }
  const page = (list || []).find(t => t.type === 'page');
  if (!page) throw new Error('no page target (端口被占？先 pkill -f remote-debugging-port)');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    ws.addEventListener('open', res);
    ws.addEventListener('error', rej);
  });
  return { chrome, cdp: new CDP(ws) };
}

const canvasExpr = CANVAS
  ? `document.querySelector(${JSON.stringify(CANVAS)})`
  : `[...document.querySelectorAll('canvas')].sort((a,b)=>b.width*b.height-a.width*a.height)[0]`;

async function main(){
  const { chrome, cdp } = ATTACH ? await attach() : await launch();
  try {
    await cdp.send('Page.enable');
    if (!ATTACH){
      /* DPR 必须在导航前设置：页面在 load 时按 devicePixelRatio 决定 canvas 后备尺寸 */
      await cdp.send('Emulation.setDeviceMetricsOverride',
        { width: 1280, height: 720, deviceScaleFactor: SCALE, mobile: false });
      await cdp.send('Page.navigate', { url: PAGE_URL });
    }

    let ready = false;
    for (let i = 0; i < 300; i++){
      const r = await cdp.send('Runtime.evaluate',
        { expression: 'typeof window.__seek', returnByValue: true });
      if (r.result.value === 'function'){ ready = true; break; }
      await sleep(100);
    }
    if (!ready) throw new Error('页面没有暴露 window.__seek（见 SKILL.md 第 2 节）');

    const meta = await cdp.send('Runtime.evaluate', {
      expression: `JSON.stringify({dur: window.__dur, w: (${canvasExpr}).width, h: (${canvasExpr}).height, dpr: devicePixelRatio})`,
      returnByValue: true
    });
    const m = JSON.parse(meta.result.value);
    if (!m.dur) throw new Error('页面没有暴露 window.__dur');

    /* screenshot 模式：先量出截图区域（CSS 像素），scale 再放大到设备像素 */
    let clip = null;
    if (MODE === 'screenshot'){
      const sel = CLIP ? `document.querySelector(${JSON.stringify(CLIP)})` : 'null';
      const r = await cdp.send('Runtime.evaluate', {
        expression: 'JSON.stringify((function(){var e=' + sel + ';' +
          'var b=e?e.getBoundingClientRect():{x:0,y:0,width:innerWidth,height:innerHeight};' +
          'if(e&&!b.width) return null;' +
          'return {x:b.x,y:b.y,width:b.width,height:b.height};})())',
        returnByValue: true
      });
      clip = JSON.parse(r.result.value);
      if (!clip) throw new Error('CLIP 选择器没匹配到元素: ' + CLIP);
      clip.scale = SCALE;
      console.log(`page ok: duration=${m.dur}s dpr=${m.dpr} mode=screenshot ` +
                  `clip=${clip.width}x${clip.height}@${clip.x},${clip.y} x${SCALE}`);
    } else {
      console.log(`page ok: duration=${m.dur}s canvas=${m.w}x${m.h} dpr=${m.dpr}`);
    }

    fs.mkdirSync(OUT, { recursive: true });
    const total = TEST || Math.round(m.dur * FPS);
    const ext = FMT === 'jpeg' ? 'jpg' : 'png';
    const t0 = Date.now();
    let bytes = 0;

    for (let i = 0; i < total; i++){
      const t = (i / FPS).toFixed(4);
      let buf;
      if (MODE === 'screenshot'){
        /* 合成器路径：SVG / HTML-CSS / iframe / WebGL 兜底都走这里。
           clip 用 CSS 像素，scale 放大到设备像素；返回值同样受 2MB 限制，所以用 JPEG。 */
        await cdp.send('Runtime.evaluate', { expression: `window.__seek(${t})`, returnByValue: true });
        const shot = await cdp.send('Page.captureScreenshot', {
          format: FMT === 'jpeg' ? 'jpeg' : 'png',
          quality: FMT === 'jpeg' ? Math.round(Q * 100) : undefined,
          clip
        });
        buf = Buffer.from(shot.data, 'base64');
      } else {
        /* 绘制与取图必须在同一个同步执行块里：WebGL 未开 preserveDrawingBuffer 时，
           跨任务再取可能拿到空白或旧帧。 */
        const expr = `(function(){window.__seek(${t});` +
          `return (${canvasExpr}).toDataURL('image/${FMT}'` +
          (FMT === 'jpeg' ? `,${Q}` : '') + `);})()`;
        const r = await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true });
        if (!r.result || typeof r.result.value !== 'string'){
          throw new Error(`frame ${i}: unexpected result ` + JSON.stringify(r).slice(0, 200));
        }
        buf = Buffer.from(r.result.value.split(',')[1], 'base64');
      }
      bytes += buf.length;
      fs.writeFileSync(path.join(OUT, `f_${String(i).padStart(5, '0')}.${ext}`), buf);

      if (i && i % 96 === 0){
        const el = (Date.now() - t0) / 1000;
        console.log(`  ${i}/${total}  ${(el / i * 1000).toFixed(0)}ms/frame  eta ${(el / i * (total - i)).toFixed(0)}s`);
      }
    }
    const el = (Date.now() - t0) / 1000;
    console.log(`done ${total} frames in ${el.toFixed(1)}s ` +
      `(${(el / total * 1000).toFixed(0)}ms/frame, avg ${(bytes / total / 1024).toFixed(0)}KB)`);
  } finally {
    if (chrome) chrome.kill('SIGKILL');     // ATTACH 模式下不动别人的浏览器
  }
}

main().catch(e => { console.error('FAIL:', e.message); process.exit(1); });
