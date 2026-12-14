/* Screen Exporter popup —— 三个面板：截图 / 录屏 / 动画导出 */
const $ = id => document.getElementById(id);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const BRIDGE = 'http://127.0.0.1:9345';

/* ---------------- 通用 ---------------- */
function setMsg(el, text, bad) {
  const node = $(el);
  if (!node) return;
  node.textContent = text || '';
  node.className = 'msg' + (bad ? ' bad' : '');
}
function setBar(pane, pct) {
  const bar = $(pane) && $(pane).querySelector('.bar > i');
  if (bar) bar.style.width = Math.max(0, Math.min(100, pct)) + '%';
}
async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) throw new Error('拿不到当前标签页');
  if (/^(chrome|edge|about|chrome-extension|devtools)/.test(tab.url || '')) {
    throw new Error('此页面不允许操作（chrome:// 等内部页面）');
  }
  return tab;
}
const stamp = () => new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);

/* 设置持久化 */
async function loadSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  return settings || {};
}
async function saveSetting(key, value) {
  const s = await loadSettings();
  s[key] = value;
  await chrome.storage.local.set({ settings: s });
}
function bindPersist(id, attr) {
  const el = $(id);
  if (!el) return;
  const v = el.value;
  const restore = async () => {
    const s = await loadSettings();
    if (s[id] !== undefined) {
      if (el.type === 'checkbox') el.checked = !!s[id];
      else el.value = s[id];
    }
  };
  restore();
  el.addEventListener('change', () => {
    const val = el.type === 'checkbox' ? el.checked : el.value;
    saveSetting(id, val);
    if (id === 'shot-format') toggleQuality();
  });
}

/* ---------------- 标签页切换 ---------------- */
const TABS = ['shot', 'rec', 'exp'];

/* 记住上次用的 tab；正在录屏时强制回到「录屏」——否则用户会以为已经录完了 */
function showTab(name, remember = true) {
  if (!TABS.includes(name)) name = 'shot';
  document.querySelectorAll('.tabs button').forEach(b => b.classList.toggle('active', b.dataset.tab === name));
  TABS.forEach(k => { $('pane-' + k).hidden = (k !== name); });
  if (remember) chrome.storage.local.set({ lastTab: name });
  if (name === 'exp') detectExportable();
  if (name === 'rec') refreshRecState();
  return name;
}

$('exp-torec').addEventListener('click', () => showTab('rec'));

document.querySelectorAll('.tabs button').forEach(btn => {
  btn.addEventListener('click', () => showTab(btn.dataset.tab));
});

/* ⌘↩ / ⌃↩ 触发当前面板的主操作 */
document.addEventListener('keydown', e => {
  if (e.key !== 'Enter' || !(e.metaKey || e.ctrlKey)) return;
  const pane = TABS.map(k => $('pane-' + k)).find(p => !p.hidden);
  const go = pane && pane.querySelector('button.go');
  if (go && !go.disabled) { e.preventDefault(); go.click(); }
});

/* ══════════════════ 1. 截图 ══════════════════ */
function toggleQuality() {
  $('row-quality').style.display = $('shot-format').value === 'jpeg' ? '' : 'none';
}

async function captureViewport(tab, format, quality) {
  return await chrome.tabs.captureVisibleTab(tab.windowId, {
    format,
    quality: format === 'jpeg' ? Number(quality) : undefined
  });
}

async function shotFullPage(tab, format, quality, onProgress) {
  /* 逐屏截图 + 在 popup 的画布里缝合 */
  const [{ result: metrics }] = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    func: () => ({
      total: document.documentElement.scrollHeight,
      view: window.innerHeight,
      y: window.scrollY,
      dpr: window.devicePixelRatio || 1,
      width: window.innerWidth
    })
  });

  const steps = [];
  for (let y = 0; y < metrics.total; y += metrics.view) steps.push(y);

  const canvas = document.createElement('canvas');
  const first = await captureViewport(tab, format, quality);
  const img0 = await loadImage(first);
  canvas.width = img0.naturalWidth;
  canvas.height = Math.round(img0.naturalHeight * (metrics.total / metrics.view));

  const ctx = canvas.getContext('2d');
  let drawn = 0;
  for (let i = 0; i < steps.length; i++) {
    const y = steps[i];
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: yy => window.scrollTo(0, yy), args: [y]
    });
    await sleep(520);                     // captureVisibleTab 限速 2 次/秒
    const url = await captureViewport(tab, format, quality);
    const img = await loadImage(url);
    const dy = Math.round((y / metrics.view) * img.naturalHeight);
    ctx.drawImage(img, 0, dy);
    drawn = Math.max(drawn, dy + img.naturalHeight);
    onProgress && onProgress((i + 1) / steps.length);
  }

  /* 收尾：裁掉多余空白 + 还原滚动位置 */
  await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    func: yy => window.scrollTo(0, yy), args: [metrics.y]
  });
  const out = document.createElement('canvas');
  out.width = canvas.width;
  out.height = Math.min(canvas.height, drawn);
  out.getContext('2d').drawImage(canvas, 0, 0);
  return out;
}

function loadImage(src) {
  return new Promise((res, rej) => {
    const img = new Image();
    img.onload = () => res(img);
    img.onerror = rej;
    img.src = src;
  });
}

async function doScreenshot() {
  const btn = $('shot-go');
  btn.disabled = true;
  setMsg('shot-msg', '准备…');
  setBar('pane-shot', 0);
  try {
    const tab = await activeTab();
    const format = $('shot-format').value;
    const quality = $('shot-quality').value;
    const delay = Number($('shot-delay').value) || 0;
    if (delay > 0) await sleep(delay * 1000);

    let dataUrl;
    if ($('shot-scope').value === 'full') {
      setMsg('shot-msg', '整页拼接中…');
      const canvas = await shotFullPage(tab, format, quality,
        p => { setBar('pane-shot', p * 100); setMsg('shot-msg', `拼接 ${Math.round(p * 100)}%`); });
      dataUrl = canvas.toDataURL(format === 'jpeg' ? 'image/jpeg' : 'image/png',
        format === 'jpeg' ? Number(quality) / 100 : undefined);
    } else {
      dataUrl = await captureViewport(tab, format, quality);
      setBar('pane-shot', 60);
    }

    if ($('shot-save').value === 'clipboard') {
      const img = await loadImage(dataUrl);
      const c = document.createElement('canvas');
      c.width = img.naturalWidth; c.height = img.naturalHeight;
      c.getContext('2d').drawImage(img, 0, 0);
      const blob = await new Promise(r => c.toBlob(r, 'image/png'));
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
      setMsg('shot-msg', `已复制到剪贴板（${c.width}×${c.height}）`);
    } else {
      const ext = format === 'jpeg' ? 'jpg' : 'png';
      await chrome.downloads.download({
        url: dataUrl,
        filename: `shot-${stamp()}.${ext}`,
        saveAs: false
      });
      setMsg('shot-msg', `已保存 shot-${stamp()}.${ext}`);
    }
    setBar('pane-shot', 100);
  } catch (e) {
    setMsg('shot-msg', '失败：' + e.message, true);
  } finally {
    btn.disabled = false;
  }
}

/* ══════════════════ 2. 录屏 ══════════════════ */
let recTimer = null;
const mmss = secs => String(Math.floor(secs / 60)).padStart(2, '0') + ':' + String(secs % 60).padStart(2, '0');

/* 状态条在任何 tab 都渲染：尼尔森「系统状态可见」的第一条 */
function renderBanner(st) {
  const on = !!(st && st.recording);
  $('rec-banner').classList.toggle('on', on);
  document.body.classList.toggle('rec', on);   /* 顶部渐变细线同时转为砖红 */
  if (!on) return;
  const secs = Math.max(0, Math.floor((Date.now() - st.startedAt) / 1000));
  const mb = (st.bytes || 0) / 1048576;
  $('rec-banner-time').textContent = mmss(secs);
  $('rec-banner-size').textContent =
    mb ? `${mb.toFixed(1)}MB / ${Math.round((st.limit || 384 * 1048576) / 1048576)}MB` : '';
}

function pickMime(pref) {
  const mp4 = ['video/mp4;codecs=avc1.42E01E', 'video/mp4'];
  const webm = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp9', 'video/webm'];
  const order = pref === 'mp4' ? mp4 : pref === 'webm' ? webm : [...mp4, ...webm];
  return order.find(m => MediaRecorder.isTypeSupported(m)) || '';
}

async function refreshRecState() {
  let st = await chrome.runtime.sendMessage({ type: 'rec:status' }).catch(() => null);

  /* 状态里只有结束时的体积，录制中的实时体积得问离屏文档 */
  if (st && st.recording) {
    const live = await chrome.runtime.sendMessage({ type: 'rec:stats' }).catch(() => null);
    if (live && live.recording) st = { ...st, bytes: live.bytes, limit: live.limit };
  }
  const btn = $('rec-go');
  const on = !!(st && st.recording);

  renderBanner(st);

  if (on) {
    btn.textContent = '停止录制';
    btn.classList.add('stop');
    const secs = Math.max(0, Math.floor((Date.now() - st.startedAt) / 1000));
    const mb = (st.bytes || 0) / 1048576;
    setMsg('rec-msg', `录制中 ${mmss(secs)}` + (mb ? ` · ${mb.toFixed(1)}MB` : ' · 正在写入第一段…'));
    if (!recTimer) recTimer = setInterval(refreshRecState, 1000);
  } else {
    btn.textContent = '开始录制';
    btn.classList.remove('stop');
    if (recTimer) { clearInterval(recTimer); recTimer = null; }
    if (st && st.lastFile && !$('rec-msg').textContent.includes('已保存')) {
      setMsg('rec-msg', '已保存 ' + st.lastFile);
    }
  }
}

async function toggleRecording() {
  const btn = $('rec-go');
  btn.disabled = true;
  try {
    const st = await chrome.runtime.sendMessage({ type: 'rec:status' });
    if (st && st.recording) {
      setMsg('rec-msg', '正在保存…');
      const r = await chrome.runtime.sendMessage({ type: 'rec:stop' });
      if (r && r.ok) setMsg('rec-msg', '已保存 ' + r.file);
      else setMsg('rec-msg', '停止失败：' + (r && r.error || '未知'), true);
    } else {
      const tab = await activeTab();
      /* getMediaStreamId 必须在用户手势的上下文里调用，popup 正好是 */
      const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id });
      const opts = {
        fps: Number($('rec-fps').value),
        bitrate: Number($('rec-bitrate').value) * 1_000_000,
        audio: $('rec-audio').checked,
        mime: pickMime($('rec-format').value)
      };
      const r = await chrome.runtime.sendMessage({ type: 'rec:start', streamId, opts });
      if (!r || !r.ok) throw new Error((r && r.error) || '启动失败');
      setMsg('rec-msg', '录制中…');
    }
  } catch (e) {
    setMsg('rec-msg', '失败：' + e.message, true);
  } finally {
    btn.disabled = false;
    refreshRecState();
  }
}

/* ══════════════════ 3. 动画导出 ══════════════════ */
async function injectCore(tabId) {
  await chrome.scripting.executeScript({ target: { tabId }, files: ['core.js'], world: 'MAIN' });
}
async function callInPage(tabId, func, args) {
  const [r] = await chrome.scripting.executeScript({ target: { tabId }, func, args: args || [], world: 'MAIN' });
  return r ? r.result : undefined;
}

let expTabId = null;

async function detectExportable() {
  const cap = $('exp-cap');
  try {
    const tab = await activeTab();
    expTabId = tab.id;
    await injectCore(tab.id);
    const info = await callInPage(tab.id, () => window.__w2v.detect());

    /* 视频页：<video>.currentTime 是可寻址的，能按时间轴精确取帧（画面无声） */
    if (info.mode === 'video') {
      const v = info.video;
      cap.innerHTML = `视频 ${v.w}×${v.h} · 总长 ${mmss(Math.round(v.dur))} · `
        + `从当前 ${mmss(Math.round(v.at))} 起精确取帧（<b>无音轨</b>，要声音用「录屏」）`;
      $('exp-go').disabled = false;
      $('exp-go').textContent = '导出画面';
      $('exp-torec').hidden = false;
      if (!$('exp-secs').value) $('exp-secs').value = 10;   /* 别默认导整部片子 */
      return;
    }
    $('exp-go').textContent = '导出';

    if (!info.seek) {
      /* 直播流 duration 是 Infinity，寻不动 → 只能实时录 */
      cap.innerHTML = info.video && info.video.live
        ? '<b class="bad">直播流不能逐帧导出</b>：时间轴是无限的，没有可寻址的位置，只能实时录屏。'
        : '<b class="bad">不能逐帧导出</b>：页面既没有 <code>window.__seek(t)</code>，也没有可寻址的 <code>&lt;video&gt;</code>。';
      $('exp-go').disabled = true;
      $('exp-torec').hidden = false;
      return;
    }
    $('exp-torec').hidden = true;
    if (!info.canvas) {
      cap.innerHTML = '<b class="bad">页面里没有 canvas</b>';
      $('exp-go').disabled = true;
      $('exp-torec').hidden = false;
      return;
    }
    cap.textContent = `画布 ${info.canvas.w}×${info.canvas.h} · 时长 ${info.dur ?? '未知'}s · __seek 可用`;
    if (!$('exp-secs').value && info.dur) $('exp-secs').placeholder = String(Math.round(info.dur));
    $('exp-go').disabled = false;
  } catch (e) {
    cap.innerHTML = `<b class="bad">${e.message}</b>`;
    $('exp-go').disabled = true;
    $('exp-torec').hidden = false;
  }
}

async function doExport() {
  $('exp-go').disabled = true;
  setMsg('exp-msg', '开始…');
  setBar('pane-exp', 0);
  const spec = {
    fps: Math.max(1, Math.min(60, parseFloat($('exp-fps').value) || 30)),
    seconds: parseFloat($('exp-secs').value) || null,
    maxSide: Math.max(240, parseInt($('exp-max').value, 10) || 1920),
    filename: `anim-${stamp()}.mp4`
  };

  try {
    await injectCore(expTabId);

    let uploadUrl = null;
    if ($('exp-direct').checked) {
      const h = await fetch(`${BRIDGE}/health`).then(r => r.json()).catch(() => null);
      if (!h || !h.ok) throw new Error('本地桥没在跑（node relay/bridge.js serve）');
      const { id } = await fetch(`${BRIDGE}/task`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(spec)
      }).then(r => r.json());
      uploadUrl = `${BRIDGE}/upload/${id}`;
    }

    await callInPage(expTabId, opt => {
      window.__w2v.run(opt).catch(e => {
        window.__w2v.state.running = false;
        window.__w2v.state.message = '失败：' + (e && e.message ? e.message : e);
      });
    }, [{ ...spec, uploadUrl }]);

    const t0 = Date.now();
    while (Date.now() - t0 < 600000) {
      await sleep(400);
      const st = await callInPage(expTabId, () => ({
        running: window.__w2v.state.running,
        progress: window.__w2v.state.progress,
        message: window.__w2v.state.message,
        lastFile: window.__w2v.state.lastFile
      })).catch(() => null);
      if (!st) continue;
      setBar('pane-exp', (st.progress || 0) * 100);
      setMsg('exp-msg', st.message || '');
      if (!st.running) {
        if (st.lastFile) {
          setBar('pane-exp', 100);
          setMsg('exp-msg', `已保存 ${st.lastFile.name}（${(st.lastFile.bytes / 1048576).toFixed(1)}MB · ` +
            `${st.lastFile.seconds}s · ${st.lastFile.w}×${st.lastFile.h}）`);
        }
        break;
      }
    }
  } catch (e) {
    setMsg('exp-msg', '失败：' + e.message, true);
  } finally {
    $('exp-go').disabled = false;
  }
}

/* ---------------- 绑定 ---------------- */
['shot-scope', 'shot-format', 'shot-quality', 'shot-delay', 'shot-save',
 'rec-fps', 'rec-bitrate', 'rec-audio', 'rec-format',
 'exp-fps', 'exp-secs', 'exp-max', 'exp-direct'].forEach(id => bindPersist(id));

$('rec-banner-stop').addEventListener('click', toggleRecording);
$('shot-go').addEventListener('click', doScreenshot);
$('rec-go').addEventListener('click', toggleRecording);
$('exp-go').addEventListener('click', doExport);

/* ---------------- 启动 ---------------- */
(async () => {
  $('ver').textContent = 'v' + chrome.runtime.getManifest().version;
  toggleQuality();

  const st = await chrome.runtime.sendMessage({ type: 'rec:status' }).catch(() => null);
  const { lastTab } = await chrome.storage.local.get('lastTab');
  showTab(st && st.recording ? 'rec' : (lastTab || 'shot'), false);   // 不覆盖记忆值
  if (st && st.recording) refreshRecState();
})();
