/* 扩展端：长轮询本地桥 → 执行导出 → 回报
 * 桥在 http://127.0.0.1:9345（relay/bridge.js）
 */
const BRIDGE = 'http://127.0.0.1:9345';
const POLL_TIMEOUT = 30000;

let looping = false;

function log(...a) { console.log('[screen-exporter]', ...a); }

/* ---------- 保活：SW 被回收后靠 alarm 唤醒 ---------- */
chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create('keepalive', { periodInMinutes: 0.5 });
  loop();
});
chrome.runtime.onStartup.addListener(() => {
  chrome.alarms.create('keepalive', { periodInMinutes: 0.5 });
  loop();
});
chrome.alarms.onAlarm.addListener(() => loop());

/* ---------- 轮询 ---------- */
async function loop() {
  if (looping) return;
  looping = true;
  try {
    while (true) {
      let res;
      try {
        const snap = await tabSnapshot();
        res = await fetch(`${BRIDGE}/poll?tabs=${encodeURIComponent(JSON.stringify(snap))}`,
          { cache: 'no-store' });
      } catch (e) {
        /* 桥没起来：10s 后再试 */
        await new Promise(r => setTimeout(r, 10000));
        continue;
      }
      if (!res.ok) { await new Promise(r => setTimeout(r, 3000)); continue; }
      const data = await res.json();
      if (!data.task) continue;                     /* idle，立刻再挂起 */
      await runTask(data.task.id, data.task.spec);
    }
  } finally {
    looping = false;
  }
}

/* ---------- 执行一次导出 ---------- */
async function report(taskId, payload) {
  try {
    await fetch(`${BRIDGE}/event`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ taskId, ...payload })
    });
  } catch (e) { log('上报失败', e.message); }
}

async function pickTab(spec) {
  if (spec.tabId) return await chrome.tabs.get(Number(spec.tabId));
  const tabs = await chrome.tabs.query({});
  const usable = tabs.filter(t => t.url && /^https?:|^file:/.test(t.url));
  if (spec.match) {
    const hit = usable.find(t => t.url.includes(spec.match));
    if (hit) return hit;
  }
  if (spec.title) {
    const hit = usable.find(t => (t.title || '').includes(spec.title));
    if (hit) return hit;
  }
  if (!spec.match && !spec.title) {
    const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (active) return active;
  }
  throw new Error('找不到匹配的标签页（可先把它切到前台，或用 --tabId）');
}

async function execFunc(tabId, func, args) {
  const [r] = await chrome.scripting.executeScript({ target: { tabId }, func, args: args || [], world: 'MAIN' });
  return r ? r.result : undefined;
}

/* 结构化失败：Agent 靠 code 分支，hint 给下一步，message 给人看 */
function fail(code, message, hint) {
  const e = new Error(message);
  e.code = code; e.hint = hint || '';
  return e;
}

async function tabSnapshot() {
  const tabs = await chrome.tabs.query({});
  return tabs
    .filter(t => t.url && /^https?:|^file:/.test(t.url))
    .slice(0, 40)
    .map(t => ({ id: t.id, title: (t.title || '').slice(0, 80), url: t.url.slice(0, 200), active: !!t.active }));
}

async function runTask(taskId, spec) {
  const t0 = Date.now();
  const op = spec.op || 'export';
  spec.taskId = taskId;
  log('task', taskId, op, JSON.stringify(spec).slice(0, 200));
  try {
    const tab = await pickTab(spec);
    let out;
    if (op === 'detect') out = await opDetect(tab);
    else if (op === 'shot') out = await opShot(tab, spec, taskId);
    else if (op === 'record') out = await opRecord(tab, spec, taskId);
    else out = await opExport(tab, spec, taskId);
    await report(taskId, {
      phase: 'done', progress: 1, message: '完成',
      file: out.file, extra: out.extra
    });
    log('done', op, out.file, Date.now() - t0 + 'ms');
  } catch (e) {
    log('error', e.message);
    await report(taskId, {
      phase: 'error', error: e.message, code: e.code || 'TASK_FAILED',
      hint: e.hint || '', message: '失败'
    });
  }
}

/* ---------------- 各 op ---------------- */
async function opDetect(tab) {
  await injectCore(tab.id);
  const info = await execFunc(tab.id, () => window.__w2v.detect());
  if (!info) throw fail('INJECT_FAILED', '注入内核后拿不到 detect()', '页面可能禁止脚本注入（chrome:// 等）');
  return {
    file: null,
    extra: {
      ...info,
      url: tab.url, title: tab.title,
      suggestion: info.seek ? 'export' : (info.mode === 'video' ? 'export（无音轨）' : 'record（实时）')
    }
  };
}

async function injectCore(tabId) {
  await chrome.scripting.executeScript({ target: { tabId }, files: ['core.js'], world: 'MAIN' });
}

async function focusTab(tab) {
  if (tab.active) return;
  await chrome.tabs.update(tab.id, { active: true });
  try { await chrome.windows.update(tab.windowId, { focused: true }); } catch (e) {}
  await new Promise(r => setTimeout(r, 350));
}

/* 把 dataURL / blob 直接推给桥写盘：不经过浏览器下载，路径精确 */
async function uploadBytes(taskId, blob) {
  const r = await fetch(`${BRIDGE}/upload/${taskId}`, {
    method: 'POST', headers: { 'content-type': blob.type || 'application/octet-stream' }, body: blob
  });
  const j = await r.json();
  if (!j || !j.ok) throw fail('UPLOAD_FAILED', '写盘失败：' + ((j && j.error) || '未知'), '桥还在跑吗？node relay/bridge.js status');
  return { path: j.path, bytes: j.bytes };
}

async function opShot(tab, spec, taskId) {
  const format = spec.format === 'jpeg' ? 'jpeg' : 'png';
  const quality = Math.max(10, Math.min(100, spec.quality || 92));
  await focusTab(tab);
  const grab = () => chrome.tabs.captureVisibleTab(tab.windowId, {
    format, quality: format === 'jpeg' ? quality : undefined
  });

  if (spec.scope !== 'full') {
    const dataUrl = await grab();
    const up = await uploadBytes(taskId, await (await fetch(dataUrl)).blob());
    return { file: up.path, extra: { scope: 'viewport', bytes: up.bytes, format } };
  }

  /* 整页：SW 里用 OffscreenCanvas 缝合（Service Worker 有 OffscreenCanvas + createImageBitmap） */
  const m = await execFunc(tab.id, () => ({
    total: document.documentElement.scrollHeight,
    view: window.innerHeight,
    y: window.scrollY,
    dpr: window.devicePixelRatio || 1
  }));
  const steps = [];
  for (let y = 0; y < m.total; y += m.view) steps.push(y);

  const first = await (await fetch(await grab())).blob();
  const bmp0 = await createImageBitmap(first);
  const H = Math.round(bmp0.naturalHeight || bmp0.height) ;
  const fullH = Math.round((bmp0.height) * (m.total / m.view));
  if (fullH > 20000) {                        // 画布上限保护
    throw fail('TOO_TALL', `整页 ${m.total}px（${fullH}px 图）超出上限 20000px`,
      '用 --scope viewport 截可视区，或滚到目标位置再截');
  }
  const canvas = new OffscreenCanvas(bmp0.width, fullH);
  const ctx = canvas.getContext('2d');
  let drawn = 0;
  for (let i = 0; i < steps.length; i++) {
    const y = steps[i];
    await execFunc(tab.id, yy => window.scrollTo(0, yy), [y]);
    await new Promise(r => setTimeout(r, 520));      // captureVisibleTab 限速 2 次/秒
    const blob = await (await fetch(await grab())).blob();
    const bmp = await createImageBitmap(blob);
    const dy = Math.round((y / m.view) * bmp.height);
    ctx.drawImage(bmp, 0, dy);
    drawn = Math.max(drawn, dy + bmp.height);
    bmp.close();
    await report(taskId, { phase: 'progress', progress: (i + 1) / (steps.length + 1), message: `拼接 ${i + 1}/${steps.length}` });
  }
  await execFunc(tab.id, yy => window.scrollTo(0, yy), [m.y]);   // 还原滚动位置

  const full = new OffscreenCanvas(canvas.width, Math.min(fullH, drawn));
  full.getContext('2d').drawImage(canvas, 0, 0);
  const outBlob = await full.convertToBlob({ type: format === 'jpeg' ? 'image/jpeg' : 'image/png', quality: format === 'jpeg' ? quality / 100 : undefined });
  const up = await uploadBytes(taskId, outBlob);
  return { file: up.path, extra: { scope: 'full', bytes: up.bytes, w: full.width, h: full.height, pages: steps.length, format } };
}

async function opRecord(tab, spec, taskId) {
  const secs = Math.min(Math.max(1, Number(spec.seconds) || 10), 600);
  await ensureOffscreen();
  let streamId;
  try {
    streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id });
  } catch (e) {
    throw fail('NEED_GESTURE', '协议里拿不到 tabCapture 授权：' + e.message,
      '录屏需要用户手势。让用户点扩展图标→录屏页开始；或把目标标签页切到前台后重试');
  }
  const opts = {
    fps: Number(spec.fps) || 30,
    bitrate: (Number(spec.bitrate) || 8) * 1e6,
    audio: !!spec.audio,
    mime: pickMime(spec.format)
  };
  /* sink：离屏文档录完直接把 blob 推给桥写盘（blob URL 跨上下文拿不到） */
  const start = await chrome.runtime.sendMessage({
    type: 'offscreen:start', streamId, opts,
    sink: { taskId, url: `${BRIDGE}/upload/${taskId}` }
  });
  if (!start || !start.ok) throw fail('REC_START_FAILED', (start && start.error) || '启动录制失败', '');
  recState = { recording: true, startedAt: Date.now(), bytes: 0, lastFile: recState.lastFile };
  await report(taskId, { phase: 'progress', progress: 0.05, message: `录制中 ${secs}s` });

  await new Promise(r => setTimeout(r, secs * 1000));
  const stop = await chrome.runtime.sendMessage({ type: 'offscreen:stop' });
  recState.recording = false;
  if (!stop || !stop.ok) throw fail('REC_STOP_FAILED', (stop && stop.error) || '停止失败', '');
  if (!stop.uploaded) throw fail('UPLOAD_FAILED', '录制完成但没写盘', '桥掉线了？');
  recState.lastFile = stop.uploaded.path; recState.bytes = stop.size || 0;
  return { file: stop.uploaded.path, extra: { seconds: secs, bytes: stop.size, mime: stop.mime } };
}

function pickMime(pref) {
  const mp4 = ['video/mp4;codecs=avc1.42E01E', 'video/mp4'];
  const webm = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp9', 'video/webm'];
  const order = pref === 'mp4' ? mp4 : pref === 'webm' ? webm : [...mp4, ...webm];
  return order.find(m => MediaRecorder.isTypeSupported(m)) || '';
}

/* ---------------- 导出 ---------------- */
async function opExport(tab, spec, taskId) {
  const t0 = Date.now();
  {
    await report(taskId, { phase: 'progress', progress: 0.02, message: `注入到「${(tab.title || tab.url).slice(0, 30)}」` });

    await injectCore(tab.id);

    const info = await execFunc(tab.id, () => window.__w2v.detect());
    if (!info || !info.mode) {
      throw fail('NOT_EXPORTABLE',
        info && info.video && info.video.live ? '直播流没有可寻址的时间轴' : '这个页面不能确定性导出',
        '改用 op=record 实时录制（node relay/bridge.js rec --match … --seconds N）');
    }
    if (info.mode === 'anim' && !info.canvas) throw fail('NO_CANVAS', '动画页里没有 canvas', '');

    const name = `w2v-${taskId}.mp4`;
    if (spec.seconds == null) spec.seconds = info.dur || null;

    await execFunc(tab.id, (opt) => {
      window.__w2v.run(opt).catch(e => {
        window.__w2v.state.running = false;
        window.__w2v.state.message = '失败：' + (e && e.message ? e.message : e);
      });
    }, [{
      fps: spec.fps || 30,
      seconds: spec.seconds,
      maxSide: spec.maxSide || 1920,
      filename: name,
      /* 默认走浏览器下载；只有 spec.direct 时才直传给桥（不经过浏览器） */
      uploadUrl: spec.direct ? `${BRIDGE}/upload/${spec.taskId}` : null
    }]);

    /* 轮询页面状态 */
    let last = null;
    for (let i = 0; i < 1800; i++) {
      await new Promise(r => setTimeout(r, 500));
      const st = await execFunc(tab.id, () => ({
        running: window.__w2v.state.running,
        progress: window.__w2v.state.progress,
        message: window.__w2v.state.message,
        lastFile: window.__w2v.state.lastFile
      })).catch(() => null);
      if (!st) continue;
      if (st.message !== last) {
        last = st.message;
        await report(taskId, { phase: 'progress', progress: st.progress || 0, message: st.message });
      } else {
        await report(taskId, { phase: 'progress', progress: st.progress || 0 });
      }
      if (!st.running) {
        if (!st.lastFile) throw fail('NO_OUTPUT', st.message || '导出没有产出文件', '');
        if (st.lastFile.uploaded) {
          return { file: st.lastFile.name, extra: { ...st.lastFile, mode: info.mode } };
        }
        break;
      }
    }

    /* 等下载落盘，拿到绝对路径 */
    await report(taskId, { phase: 'progress', progress: 0.99, message: '等待文件落盘…' });
    const file = await waitDownload(name, 20000);
    return { file, extra: { mode: info.mode, ms: Date.now() - t0 } };
  }
}

async function waitDownload(name, timeoutMs) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const items = await chrome.downloads.search({ query: [name], limit: 5 });
    const hit = items.find(i => (i.filename || '').endsWith(name));
    if (hit && hit.state === 'complete') return hit.filename;
    if (hit && hit.state === 'interrupted') throw new Error('下载被中断：' + (hit.error || ''));
    await new Promise(r => setTimeout(r, 400));
  }
  throw new Error('等不到下载文件');
}

/* 收到 popup 的消息也走同一套（可选） */
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg && msg.type === 'ping') { sendResponse({ ok: true, looping }); return true; }
});

loop();


/* ══════════════ 录屏：popup → SW → 离屏文档 ══════════════ */
let recState = { recording: false, startedAt: 0, bytes: 0, lastFile: null };

async function ensureOffscreen() {
  const ctxs = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
  if (ctxs && ctxs.length) return;
  try {
    await chrome.offscreen.createDocument({
      url: 'offscreen.html',
      reasons: ['USER_MEDIA'],
      justification: '录制标签页画面与声音'
    });
  } catch (e) {
    if (!/single offscreen/i.test(e.message)) throw e;   // 已存在则忽略
  }
}

function withTimeout(p, ms, label) {
  return Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(label + ' 超时')), ms))]);
}

async function waitDownloadComplete(id, timeoutMs) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const [item] = await chrome.downloads.search({ id });
    if (item && item.state === 'complete') return item.filename;
    if (item && item.state === 'interrupted') throw new Error('下载被中断：' + (item.error || ''));
    await new Promise(r => setTimeout(r, 300));
  }
  return null;
}

chrome.runtime.onMessage.addListener((msg, _sender, respond) => {
  if (!msg || !String(msg.type || '').startsWith('rec:')) return false;

  /* 录制中的实时体积：popup 要显示进度，SW 自己不知道，转发给离屏文档 */
  if (msg.type === 'rec:stats') {
    chrome.runtime.sendMessage({ type: 'offscreen:stats' })
      .then(r => respond(r || { ok: false }))
      .catch(() => respond({ ok: false }));
    return true;
  }

  if (msg.type === 'rec:status') {
    respond({ ...recState, bytes: recState.bytes });
    return true;
  }

  if (msg.type === 'rec:start') {
    (async () => {
      try {
        await ensureOffscreen();
        const r = await withTimeout(
          chrome.runtime.sendMessage({ type: 'offscreen:start', streamId: msg.streamId, opts: msg.opts }),
          15000, '启动录制');
        if (!r || !r.ok) throw new Error((r && r.error) || '离屏文档启动失败');
        recState = { recording: true, startedAt: Date.now(), bytes: 0, lastFile: recState.lastFile };
        respond({ ok: true, mime: r.mime });
      } catch (e) {
        recState.recording = false;
        respond({ ok: false, error: e.message });
      }
    })();
    return true;
  }

  /* 离屏文档触到内存上限后自己收尾，这里只负责落盘 */
  if (msg.type === 'rec:capped') {
    (async () => {
      const r = (msg.file || {});
      recState.recording = false;
      if (!r.url) return;
      try {
        recState.bytes = r.size || 0;
        const dlId = await chrome.downloads.download({ url: r.url, filename: r.filename, saveAs: false });
        recState.lastFile = (await waitDownloadComplete(dlId, 30000)) || r.filename;
        recState.capped = true;
        chrome.notifications && chrome.notifications.create({
          type: 'basic', iconUrl: 'icon128.png', title: '录屏已达内存上限',
          message: `已自动停止并保存：${recState.lastFile}`
        });
      } catch (e) { recState.error = e.message; }
      setTimeout(() => { try { URL.revokeObjectURL(r.url); } catch (e) {} }, 5000);
    })();
    return false;
  }

  if (msg.type === 'rec:stop') {
    (async () => {
      try {
        const r = await withTimeout(
          chrome.runtime.sendMessage({ type: 'offscreen:stop' }), 30000, '停止录制');
        if (!r || !r.ok) throw new Error((r && r.error) || '停止失败');
        recState.recording = false;
        recState.bytes = r.size;
        const dlId = await chrome.downloads.download({
          url: r.url, filename: r.filename, saveAs: false
        });
        const path = await waitDownloadComplete(dlId, 30000);
        recState.lastFile = path || r.filename;
        setTimeout(() => { try { URL.revokeObjectURL(r.url); } catch (e) {} }, 5000);
        respond({ ok: true, file: recState.lastFile });
      } catch (e) {
        recState.recording = false;
        respond({ ok: false, error: e.message });
      }
    })();
    return true;
  }
  return false;
});
