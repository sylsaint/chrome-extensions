/* 视频播放页 10s 抓帧：CDP Page.startScreencast
 * 用法：node grab_stream.js <url> <outDir> <seconds> [startTime]
 */
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const PORT = 9388;
const URL_ = process.argv[2];
const OUT = process.argv[3] || '/tmp/bb/frames';
const SECS = parseFloat(process.argv[4] || '10');
const START = parseFloat(process.argv[5] || '60');
const PROFILE = path.join(os.tmpdir(), 'cdp-stream-' + PORT);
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
      if (m.method && this.handlers.has(m.method)){
        for (const h of this.handlers.get(m.method)) h(m.params);
      }
    });
  }
  on(method, fn){
    if (!this.handlers.has(method)) this.handlers.set(method, []);
    this.handlers.get(method).push(fn);
  }
  send(method, params){
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params: params || {} }));
    return new Promise((res, rej) => {
      const timer = setTimeout(() => { this.pending.delete(id); rej(new Error('CDP timeout: ' + method)); }, 60000);
      this.pending.set(id, { res: v => { clearTimeout(timer); res(v); }, rej: e => { clearTimeout(timer); rej(e); } });
    });
  }
}

async function main(){
  fs.rmSync(PROFILE, { recursive: true, force: true });
  const headless = process.env.HEADLESS !== '0';
  const args = [
    '--mute-audio', '--hide-scrollbars', '--no-first-run', '--disable-blink-features=AutomationControlled',
    '--no-default-browser-check', '--autoplay-policy=no-user-gesture-required',
    '--user-agent=Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
    `--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`,
    '--window-size=1300,820', 'about:blank'
  ];
  if (headless) args.unshift('--headless=new');
  const chrome = spawn(CHROME, args, { stdio: 'ignore' });

  let list = null;
  for (let i = 0; i < 150; i++){
    try {
      list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      if (list.some(t => t.type === 'page')) break;
    } catch (e) {}
    await sleep(150);
  }
  const page = (list || []).find(t => t.type === 'page');
  if (!page) throw new Error('no page target');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej); });
  const cdp = new CDP(ws);

  try {
    await cdp.send('Page.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 720, deviceScaleFactor: 1, mobile: false });
    await cdp.send('Page.navigate', { url: URL_ });

    /* 先给播放器初始化时间，再用真实鼠标点击触发加载（headless 下 playurl 常不自动拉流） */
    await sleep(6000);
    for (let click = 0; click < 4; click++){
      await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: 640, y: 400, button: 'left', clickCount: 1 });
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 640, y: 400, button: 'left', clickCount: 1 });
      const st = await cdp.send('Runtime.evaluate', {
        expression: `(()=>{const v=document.querySelector('video'); return v? String(v.readyState)+'/'+v.videoWidth : 'none';})()`,
        returnByValue: true
      });
      console.log('click', click, '->', st.result.value);
      if (st.result.value && parseInt(st.result.value) >= 2) break;
      await sleep(4000);
    }

    /* 等 <video> 出现并有数据 */
    let ok = false, info = null;
    for (let i = 0; i < 300; i++){
      const r = await cdp.send('Runtime.evaluate', {
        expression: `(()=>{const v=document.querySelector('video');
          if(!v) return 'no-video';
          return JSON.stringify({rs:v.readyState, d:v.duration, w:v.videoWidth, h:v.videoHeight});})()`,
        returnByValue: true
      });
      if (r.result.value && r.result.value !== 'no-video'){
        info = JSON.parse(r.result.value);
        if (info.rs >= 2 && info.w > 0){ ok = true; break; }
      }
      await sleep(250);
    }
    if (!ok) throw new Error('video not ready: ' + JSON.stringify(info));
    console.log('video ready:', JSON.stringify(info));

    /* 铺满视口 + 隐藏其余元素（visibility 继承技巧：祖先隐藏不影响子元素单独显示） */
    const prep = await cdp.send('Runtime.evaluate', {
      expression: `(()=>{
        const v = document.querySelector('video');
        v.muted = true;
        v.pause();
        v.currentTime = ${START};
        document.documentElement.style.setProperty('visibility','hidden','important');
        for (let e = v; e; e = e.parentElement) e.style.setProperty('visibility','visible','important');
        v.style.setProperty('position','fixed','important');
        v.style.setProperty('left','0','important');
        v.style.setProperty('top','0','important');
        v.style.setProperty('width','100vw','important');
        v.style.setProperty('height','100vh','important');
        v.style.setProperty('object-fit','contain','important');
        v.style.setProperty('background','#000','important');
        v.style.setProperty('z-index','2147483647','important');
        document.body.style.setProperty('overflow','hidden','important');
        window.scrollTo(0,0);
        return 'ok';
      })()`, returnByValue: true
    });
    console.log('prep:', prep.result.value);

    await sleep(1500);
    const started = await cdp.send('Runtime.evaluate', {
      expression: `(()=>{const v=document.querySelector('video');
        const p=v.play(); return JSON.stringify({t:v.currentTime, paused:v.paused, w:v.videoWidth});})()`,
      returnByValue: true
    });
    console.log('play:', started.result.value);

    /* 等真正解码出画面：currentTime 前进 + totalVideoFrames 增长 */
    let frames0 = 0, t0r = null;
    for (let i = 0; i < 120; i++){
      const r = await cdp.send('Runtime.evaluate', {
        expression: `(()=>{const v=document.querySelector('video');
          const q=v.getVideoPlaybackQuality?v.getVideoPlaybackQuality():{totalVideoFrames:-1};
          return JSON.stringify({t:v.currentTime, rs:v.readyState, seeking:v.seeking, f:q.totalVideoFrames, paused:v.paused});})()`,
        returnByValue: true
      });
      const s2 = JSON.parse(r.result.value);
      if (t0r === null && !s2.paused) t0r = s2.t;
      if (frames0 === 0) frames0 = s2.f;
      if (!s2.seeking && s2.rs >= 3 && s2.f > frames0 + 5 && t0r !== null && s2.t - t0r > 0.4){
        console.log('decoding confirmed:', JSON.stringify(s2));
        break;
      }
      await sleep(150);
    }

    fs.mkdirSync(OUT, { recursive: true });
    for (const f of fs.readdirSync(OUT)) fs.unlinkSync(path.join(OUT, f));

    const frames = [];
    let done = false;
    cdp.on('Page.screencastFrame', p => {
      if (done) return;
      frames.push({ data: p.data, ts: p.metadata.timestamp });
      cdp.send('Page.screencastFrameAck', { sessionId: p.sessionId }).catch(() => {});
    });

    await cdp.send('Page.startScreencast', {
      format: 'jpeg', quality: 92, maxWidth: 1280, maxHeight: 720, everyNthFrame: 1
    });
    const t0 = Date.now();
    while ((Date.now() - t0) / 1000 < SECS) await sleep(100);
    done = true;
    await cdp.send('Page.stopScreencast');

    const real = (frames[frames.length - 1].ts - frames[0].ts);
    console.log(`captured ${frames.length} frames over ${real.toFixed(2)}s ` +
                `(${(frames.length / real).toFixed(1)} fps)`);

    /* 去掉开头连续重复帧（页面空白/未解码） */
    let head = 0;
    while (head + 1 < frames.length && frames[head + 1].data === frames[head].data) head++;
    const body = frames.slice(head);
    console.log(`trimmed ${head} duplicate leading frames, ${body.length} left, ` +
                `${(body[body.length-1].ts - body[0].ts).toFixed(2)}s`);

    /* 按时间戳重采样到固定 30fps：每个栅格点取时间最近的帧 */
    const FPS = 30;
    const tStart = body[0].ts, tEnd = body[body.length - 1].ts;
    const nOut = Math.max(1, Math.round((tEnd - tStart) * FPS) + 1);
    let i = 0, cursor = 0;
    for (let k = 0; k < nOut; k++){
      const target = tStart + k / FPS;
      while (cursor + 1 < body.length &&
             Math.abs(body[cursor + 1].ts - target) <= Math.abs(body[cursor].ts - target)) cursor++;
      fs.writeFileSync(path.join(OUT, `f_${String(i++).padStart(5, '0')}.jpg`),
                       Buffer.from(body[cursor].data, 'base64'));
    }
    fs.writeFileSync(path.join(OUT, '_fps.txt'), String(FPS));
    console.log(`wrote ${i} frames resampled to ${FPS}fps = ${(i / FPS).toFixed(2)}s`);
  } finally {
    chrome.kill('SIGKILL');
  }
}

main().catch(e => { console.error('FAIL:', e.message); process.exit(1); });
