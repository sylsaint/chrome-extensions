#!/usr/bin/env node
/* 内容类型探针 v2：所有判读都在页面内算像素统计，避免 JPEG/PNG 压缩干扰 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const PORT = 9412;
const URL_ = 'file://' + require('path').join(__dirname, 'selftest-page.html');
const PROFILE = path.join(os.tmpdir(), 'probe-' + PORT);
const sleep = ms => new Promise(r => setTimeout(r, ms));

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
      const t = setTimeout(() => { this.pending.delete(id); rej(new Error('timeout ' + method)); }, 30000);
      this.pending.set(id, { res: v => { clearTimeout(t); res(v); }, rej: e => { clearTimeout(t); rej(e); } });
    });
  }
}

const HELPER = `
window.__imgStats = async function(dataUrl){
  const img = new Image();
  await new Promise((res, rej) => { img.onload = res; img.onerror = rej; img.src = dataUrl; });
  const c = document.createElement('canvas');
  c.width = img.width; c.height = img.height;
  const g = c.getContext('2d');
  g.drawImage(img, 0, 0);
  const d = g.getImageData(0, 0, c.width, c.height).data;
  let s = 0, s2 = 0, n = 0;
  const set = new Set();
  for (let i = 0; i < d.length; i += 4){
    const l = 0.299*d[i] + 0.587*d[i+1] + 0.114*d[i+2];
    s += l; s2 += l*l; n++;
    if (n % 13 === 0) set.add((d[i]>>3) + ':' + (d[i+1]>>3) + ':' + (d[i+2]>>3));
  }
  const mean = s/n;
  /* 像素哈希：用来判断两个 t 拿到的是不是同一帧 */
  let h = 2166136261;
  for (let i = 0; i < d.length; i += 4*7){ h ^= d[i]; h = Math.imul(h, 16777619); }
  return JSON.stringify({ w: c.width, h: c.height, mean: +mean.toFixed(1),
                          std: +Math.sqrt(s2/n - mean*mean).toFixed(1), colors: set.size,
                          hash: (h >>> 0).toString(16) });
};`;

async function main(){
  fs.rmSync(PROFILE, { recursive: true, force: true });
  const chrome = spawn(CHROME, ['--headless=new', '--hide-scrollbars',
    '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader',
    `--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`,
    '--window-size=1100,420', 'about:blank'], { stdio: 'ignore' });

  let list = null;
  for (let i = 0; i < 150; i++){
    try {
      list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      if (list.some(t => t.type === 'page')) break;
    } catch (e) {}
    await sleep(150);
  }
  const ws = new WebSocket((list || []).find(t => t.type === 'page').webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej); });
  const cdp = new CDP(ws);
  const ev = async (expr, awaitPromise) => {
    const r = await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: !!awaitPromise });
    if (r.exceptionDetails) return { error: (r.exceptionDetails.text + ' ' + ((r.exceptionDetails.exception || {}).description || '')).slice(0, 160) };
    return { value: r.result.value };
  };

  try {
    await cdp.send('Page.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1024, height: 320, deviceScaleFactor: 1, mobile: false });
    await cdp.send('Page.navigate', { url: URL_ });
    for (let i = 0; i < 100; i++){
      const r = await ev('typeof window.__seek');
      if (r.value === 'function') break;
      await sleep(100);
    }
    await ev(HELPER);

    const glOK = (await ev('!!document.getElementById("gl").getContext("webgl")')).value;
    console.log('WebGL 可用:', glOK);

    const rects = JSON.parse((await ev(`JSON.stringify({
      gl: document.getElementById('gl').getBoundingClientRect(),
      sv: document.getElementById('sv').getBoundingClientRect(),
      css: document.getElementById('cssbox').getBoundingClientRect()
    })`)).value);

    const rows = [];
    const push = (name, info) => rows.push({ name, ...(info.error ? { error: info.error } : JSON.parse(info.value)) });

    /* 1) canvas.toDataURL —— WebGL 未开 preserveDrawingBuffer */
    for (const t of [0, 2]){
      push(`WebGL canvas.toDataURL @${t}s`,
        await ev(`(async()=>{window.__seek(${t}); return __imgStats(document.getElementById('gl').toDataURL('image/png'));})()`, true));
    }

    /* 2) Page.captureScreenshot(clip) —— 合成器路径 */
    for (const [name, rect] of Object.entries(rects)){
      for (const t of [0, 2]){
        await ev(`window.__seek(${t})`);
        await sleep(80);
        const shot = await cdp.send('Page.captureScreenshot', {
          format: 'jpeg', quality: 92,
          clip: { x: rect.x, y: rect.y, width: rect.width, height: rect.height, scale: 1 }
        });
        const du = 'data:image/jpeg;base64,' + shot.data;
        const st = await ev(`__imgStats(${JSON.stringify(du)})`, true);
        push(`${name} captureScreenshot @${t}s`, st);
        if (name === 'gl' && t === 2) rows[rows.length - 1].kb = (shot.data.length * 0.75 / 1024).toFixed(0);
      }
    }

    /* 3) SVG 序列化 → canvas 栅格化 */
    push('SVG serialize→raster @2s', await ev(`(async()=>{
      window.__seek(2);
      const svg = document.getElementById('sv');
      const xml = new XMLSerializer().serializeToString(svg);
      const url = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(xml);
      const img = new Image();
      await new Promise((res, rej) => { img.onload = res; img.onerror = () => rej(new Error('svg load fail')); img.src = url; });
      const c = document.createElement('canvas');
      c.width = 320; c.height = 240;
      c.getContext('2d').drawImage(img, 0, 0);
      return __imgStats(c.toDataURL('image/png'));
    })()`, true));

    /* 同名（去掉 @ts）的两行比较 hash → 判断不同 t 是否真的拿到不同帧 */
    console.log('\n内容类型 × 抓取路径\n');
    const byBase = {};
    for (const r of rows){
      const base = r.name.replace(/@.*$/, '').trim();
      (byBase[base] = byBase[base] || []).push(r);
      const blank = !r.error && (r.std <= 3 || r.colors <= 4);
      const v = r.error ? 'ERROR ' + r.error
        : blank ? `✗ 空白/纯色 mean=${r.mean} std=${r.std}`
        : `画面 OK  ${r.w}x${r.h} mean=${r.mean} std=${r.std} colors=${r.colors} hash=${r.hash}`;
      console.log('  ' + r.name.padEnd(34) + v);
    }
    console.log('\n不同 t 是否为不同帧：');
    let bad = 0;
    for (const [base, list] of Object.entries(byBase)){
      if (list.length < 2 || list.some(r => r.error)) continue;
      const same = list[0].hash === list[1].hash;
      if (same) bad++;
      console.log(`  ${base.padEnd(32)} ${same ? '✗ 两帧相同（取到旧帧/静态内容）' : '✓ 帧确实在变'}`);
    }
    fs.writeFileSync(process.env.OUT_JSON || '/tmp/selftest-result.json', JSON.stringify(rows, null, 2));
  } finally {
    chrome.kill('SIGKILL');
  }
}
main().catch(e => { console.error('FAIL:', e.message); process.exit(1); });
