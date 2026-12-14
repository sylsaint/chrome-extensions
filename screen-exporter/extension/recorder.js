/* 离屏文档：真正执行 tabCapture 录制的地方（SW 里没有 MediaRecorder） */
let rec = null;      // MediaRecorder
let chunks = [];
let stream = null;
let audioCtx = null;
let bytes = 0;
let sink = null;        /* {taskId, url}：协议调用时录完直接推给桥写盘 */

/* 内存闸门：MediaRecorder 的分片只能攒在内存里，长录必须有个上限，
   否则 10 分钟 1080p 就是 600MB。到线自动停止并保存，钱不会白花。 */
const MAX_BYTES = 384 * 1048576;

chrome.runtime.onMessage.addListener((msg, _sender, respond) => {
  if (msg.type === 'offscreen:start') { start(msg).then(respond); return true; }
  if (msg.type === 'offscreen:stop') { stop().then(respond); return true; }
  if (msg.type === 'offscreen:stats') { respond({ ok: true, bytes, limit: MAX_BYTES, recording: !!(rec && rec.state !== 'inactive') }); return true; }
  return false;
});

async function start({ streamId, opts, sink: s }) {
  sink = s || null;
  try {
    if (rec && rec.state !== 'inactive') return { ok: false, error: '已经在录了' };
    chunks = []; bytes = 0;

    const constraints = {
      audio: opts.audio
        ? { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId } }
        : false,
      video: {
        mandatory: {
          chromeMediaSource: 'tab',
          chromeMediaSourceId: streamId,
          maxFrameRate: opts.fps || 30
        }
      }
    };
    stream = await navigator.mediaDevices.getUserMedia(constraints);

    /* 录标签页声音时，声音默认不再外放；接回扬声器，用户能同时听到 */
    if (opts.audio && stream.getAudioTracks().length) {
      audioCtx = new AudioContext();
      const src = audioCtx.createMediaStreamSource(stream);
      src.connect(audioCtx.destination);
    }

    const mime = opts.mime || 'video/webm';
    rec = new MediaRecorder(stream, {
      mimeType: mime,
      videoBitsPerSecond: opts.bitrate || 8000000
    });
    rec.ondataavailable = e => {
      if (!e.data || !e.data.size) return;
      chunks.push(e.data); bytes += e.data.size;
      if (bytes >= MAX_BYTES) {                     /* 触顶：收尾保存，而不是让标签页 OOM */
        capHit = true;
        stop().then(r => chrome.runtime.sendMessage({ type: 'rec:capped', file: r }).catch(() => {}));
      }
    };
    rec.start(1000);
    return { ok: true, mime };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

let capHit = false;

function stop() {
  const wasCapped = capHit;
  capHit = false;
  return new Promise(resolve => {
    if (!rec || rec.state === 'inactive') return resolve({ ok: false, error: '没在录' });
    rec.onstop = async () => {
      const type = rec.mimeType || 'video/webm';
      const blob = new Blob(chunks, { type });
      const url = URL.createObjectURL(blob);
      const ext = type.includes('mp4') ? 'mp4' : 'webm';
      const filename = `rec-${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)}.${ext}`;
      if (stream) stream.getTracks().forEach(t => t.stop());
      if (audioCtx) { audioCtx.close().catch(() => {}); audioCtx = null; }
      rec = null; stream = null;
      let uploaded = null;
      if (sink) {
        try {
          const r = await fetch(sink.url, {
            method: 'POST', headers: { 'content-type': type }, body: blob
          });
          const j = await r.json();
          if (j && j.ok) uploaded = { path: j.path, bytes: j.bytes };
        } catch (e) { /* 桥掉线：保留 blob URL 让 SW 兜底 */ }
        sink = null;
      }
      resolve({ ok: true, url, filename, size: blob.size, mime: type, capped: wasCapped, uploaded });
    };
    rec.stop();
  });
}
