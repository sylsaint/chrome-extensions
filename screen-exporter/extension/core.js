/* web-to-video core：页面内确定性抓帧 → WebCodecs H.264 → 自己封 MP4
 * 不依赖 ffmpeg / CDP；同一份代码既给扩展用，也能直接在页面里跑（自测）。
 *
 * 暴露：window.__w2v = { detect, run, state, muxTest }
 */
(function () {
  'use strict';
  if (window.__w2v) return;

  const state = { running: false, progress: 0, message: '', lastFile: null };

  /* ---------- 探测 ---------- */
  function largestCanvas() {
    let best = null, area = 0;
    for (const c of document.querySelectorAll('canvas')) {
      const a = c.width * c.height;
      if (a > area) { area = a; best = c; }
    }
    return best;
  }

  function largestVideo() {
    let best = null, area = 0;
    for (const v of document.querySelectorAll('video')) {
      const a = (v.videoWidth || 0) * (v.videoHeight || 0);
      if (a > area) { area = a; best = v; }
    }
    return best;
  }

  /* 能确定性导出 = 动画页（__seek）或视频页（<video> 可寻址）。
     直播流 duration 是 Infinity，寻不动，只能实时录屏。 */
  function detect() {
    const best = largestCanvas();
    const v = largestVideo();
    const finite = v && isFinite(v.duration) && v.duration > 0;
    const seek = typeof window.__seek === 'function';
    return {
      seek,
      mode: seek ? 'anim' : (finite ? 'video' : null),
      dur: seek
        ? (typeof window.__dur === 'number' ? window.__dur : null)
        : (finite ? v.duration : null),
      canvas: best ? { w: best.width, h: best.height } : null,
      video: v ? {
        w: v.videoWidth, h: v.videoHeight,
        dur: finite ? v.duration : null,
        at: v.currentTime || 0,
        live: !finite
      } : null,
      dpr: window.devicePixelRatio || 1,
      href: location.href
    };
  }

  /* 视频页寻帧：定位 currentTime 并等这一帧真正上屏 */
  function once(el, name, ms) {
    return new Promise(res => {
      let done = false;
      const fin = () => { if (done) return; done = true; el.removeEventListener(name, fin); clearTimeout(timer); res(); };
      const timer = setTimeout(fin, ms);
      el.addEventListener(name, fin, { once: true });
    });
  }

  async function seekVideo(v, t) {
    const end = Math.max(0, (v.duration || 0) - 1e-3);
    const target = Math.min(Math.max(0, t), end);
    if (Math.abs(v.currentTime - target) > 1e-3) {
      /* seeked = 定位完成且该帧已呈现，drawImage 拿到的就是这一帧。
         不要在这里等 requestVideoFrameCallback：暂停态下它不触发，每帧白等超时。 */
      const p = once(v, 'seeked', 4000);        // 缓冲没覆盖时会一直等，4s 兜底
      v.currentTime = target;
      await p;
    }
  }

  /* ---------- MP4 封装 ---------- */
  const U8 = n => new Uint8Array([n & 255]);
  const U16 = n => { const a = new Uint8Array(2); new DataView(a.buffer).setUint16(0, n); return a; };
  const U32 = n => { const a = new Uint8Array(4); new DataView(a.buffer).setUint32(0, n >>> 0); return a; };
  const ZERO = n => new Uint8Array(n);
  const fourcc = s => new Uint8Array([...s].map(c => c.charCodeAt(0)));
  const cat = parts => {
    let len = 0; for (const p of parts) len += p.length;
    const out = new Uint8Array(len); let o = 0;
    for (const p of parts) { out.set(p, o); o += p.length; }
    return out;
  };
  const box = (type, ...parts) => {
    const body = cat(parts);
    return cat([U32(body.length + 8), fourcc(type), body]);
  };
  const fullbox = (type, version, flags, ...parts) =>
    box(type, U8(version), U8((flags >> 16) & 255), U8((flags >> 8) & 255), U8(flags & 255), ...parts);

  /* avcC 已在 encoder 给的 description 里（AVCDecoderConfigurationRecord） */
  function avc1Box(w, h, avcC) {
    return box('avc1',
      ZERO(6), U16(1),                       // reserved, data_reference_index
      ZERO(16),                              // pre_defined / reserved
      U16(w), U16(h),
      U32(0x00480000), U32(0x00480000),      // 72 dpi
      U32(0), U16(1),                        // reserved, frame_count
      new Uint8Array(32),                    // compressor name
      U16(0x0018), new Uint8Array([0xff, 0xff]),  // depth, pre_defined=-1
      box('avcC', avcC)                      // description 是 config record，要自己包成 box
    );
  }

  function buildMP4({ samples, avcC, width, height, fps }) {
    const TIMESCALE = 90000;
    const dur = Math.max(1, Math.round(TIMESCALE / fps));
    const n = samples.length;

    const ftyp = box('ftyp', fourcc('isom'), U32(0x200),
      fourcc('isom'), fourcc('iso2'), fourcc('avc1'), fourcc('mp41'));

    let sampleBytes = 0;
    for (const s of samples) sampleBytes += s.data.length;
    const mdatHeader = cat([U32(sampleBytes + 8), fourcc('mdat')]);
    const dataOffset = ftyp.length + 8;   // mdat 负载在文件中的起点

    const totalDur = n * dur;

    const stts = fullbox('stts', 0, 0, U32(1), U32(n), U32(dur));
    const sync = samples.map((s, i) => (s.isKey ? i + 1 : 0)).filter(Boolean);
    const stss = sync.length ? fullbox('stss', 0, 0, U32(sync.length), ...sync.map(U32)) : null;
    const stsc = fullbox('stsc', 0, 0, U32(1), U32(1), U32(n), U32(1));
    const stsz = fullbox('stsz', 0, 0, U32(0), U32(n), ...samples.map(s => U32(s.data.length)));
    const stco = fullbox('stco', 0, 0, U32(1), U32(dataOffset));
    const stbl = box('stbl',
      fullbox('stsd', 0, 0, U32(1), avc1Box(width, height, avcC)),
      stts, stss || ZERO(0), stsc, stsz, stco);

    const dinf = box('dinf', fullbox('dref', 0, 0, U32(1), fullbox('url ', 0, 1)));
    const vmhd = fullbox('vmhd', 0, 1, U16(0), U16(0), U16(0), U16(0));
    const minf = box('minf', vmhd, dinf, stbl);

    const mdhd = fullbox('mdhd', 0, 0, U32(0), U32(0), U32(TIMESCALE), U32(totalDur),
      U16(0x55c4), U16(0));                                    // language = und
    const hdlr = fullbox('hdlr', 0, 0, U32(0), fourcc('vide'), ZERO(12),
      new Uint8Array([...fourcc('VideoHandler'), 0]));
    const mdia = box('mdia', mdhd, hdlr, minf);

    const matrix = cat([U32(0x00010000), U32(0), U32(0), U32(0), U32(0x00010000), U32(0), U32(0), U32(0), U32(0x40000000)]);
    const tkhd = fullbox('tkhd', 0, 3, U32(0), U32(0), U32(1), U32(0), U32(totalDur),
      ZERO(8), U16(0), U16(0), U16(0), U16(0), matrix, U32(width << 16), U32(height << 16));

    const trak = box('trak', tkhd, mdia);

    const mvhd = fullbox('mvhd', 0, 0, U32(0), U32(0), U32(1000),
      U32(Math.round(n / fps * 1000)), U32(0x00010000), U16(0x0100), U16(0), ZERO(8),
      matrix, ZERO(24), U32(2));

    const moov = box('moov', mvhd, trak);
    /* 不做 cat() 整体拼接：直接给 Blob 一串零件，省掉一整个文件的中间拷贝 */
    return [ftyp, mdatHeader, ...samples.map(s => s.data), moov];
  }

  /* ---------- 编码 ---------- */
  async function encodeFrames({ source, frameCount, seekTo, fps, width, height, onProgress }) {
    if (typeof VideoEncoder === 'undefined') throw new Error('此浏览器不支持 WebCodecs VideoEncoder');
    const samples = [];
    let avcC = null;

    const enc = new VideoEncoder({
      output(chunk, meta) {
        if (meta && meta.decoderConfig && meta.decoderConfig.description && !avcC) {
          avcC = new Uint8Array(meta.decoderConfig.description);
        }
        const buf = new Uint8Array(chunk.byteLength);
        chunk.copyTo(buf);
        samples.push({ data: buf, isKey: chunk.type === 'key' });
      },
      error(e) { console.error('[w2v] encoder', e); throw e; }
    });

    enc.configure({
      codec: 'avc1.4d0028',            // Main 4.0
      width, height,
      bitrate: Math.max(2_000_000, Math.round(width * height * fps * 0.12)),
      framerate: fps,
      avc: { format: 'avc' },          // 输出 AVCC（length-prefixed），MP4 直接可用
      latencyMode: 'quality'
    });

    /* 尺寸一致时直接拿源元素造 VideoFrame，省掉每帧一次全尺寸 drawImage 拷贝 */
    const sameSize = ((source.videoWidth || source.width) === width &&
                      (source.videoHeight || source.height) === height);
    let scratch = null, sctx = null;
    if (!sameSize) {
      scratch = document.createElement('canvas');
      scratch.width = width; scratch.height = height;
      sctx = scratch.getContext('2d', { alpha: false });
    }

    for (let i = 0; i < frameCount; i++) {
      await seekTo(i / fps);                          // 让页面渲染到第 i 帧
      let src = source;
      if (!sameSize) { sctx.drawImage(source, 0, 0, width, height); src = scratch; }
      let vf;
      try {
        vf = new VideoFrame(src, {
          timestamp: Math.round(i * 1e6 / fps),
          duration: Math.round(1e6 / fps)
        });
      } catch (e) {
        throw new Error(i === 0
          ? `取帧失败：${e.message}（跨域视频会污染画布，需要站点允许 CORS）`
          : `第 ${i} 帧取帧失败：${e.message}`);
      }
      enc.encode(vf, { keyFrame: i % (fps * 2) === 0 });
      vf.close();
      /* 背压：队列深度压到 3，别让 8 帧 1080p（≈66MB）同时挂在内存里 */
      while (enc.encodeQueueSize > 3) await new Promise(r => setTimeout(r, 0));
      if (onProgress) onProgress((i + 1) / frameCount);
    }
    await enc.flush();
    enc.close();
    if (!samples.length) throw new Error('编码没有产出任何帧');
    if (!avcC) throw new Error('拿不到 avcC（decoderConfig.description 缺失）');
    return buildMP4({ samples, avcC, width, height, fps });
  }

  /* ---------- 出口 ---------- */
  function fit(w, h, maxSide) {
    maxSide = maxSide || 1920;
    const ar = w / h;
    let W = w, H = h;
    if (Math.max(W, H) > maxSide) {
      if (W >= H) { W = maxSide; H = Math.round(maxSide / ar); }
      else { H = maxSide; W = Math.round(maxSide * ar); }
    }
    return [W - (W % 2), H - (H % 2)];
  }

  async function run({ fps = 30, seconds = null, maxSide = 1920, filename = null, uploadUrl = null } = {}) {
    if (state.running) throw new Error('已经在导出了');
    const info = detect();

    /* 两条确定性路径：动画页按 __seek 重绘，视频页按 currentTime 寻帧 */
    let source, seekTo, srcW, srcH, offset = 0, restore = () => {};
    if (info.seek) {
      if (!info.canvas) throw new Error('页面里没有 canvas');
      const canvas = largestCanvas();
      source = canvas; srcW = canvas.width; srcH = canvas.height;
      seekTo = t => window.__seek(t);
    } else if (info.mode === 'video') {
      const v = largestVideo();
      const was = { paused: v.paused, muted: v.muted, at: v.currentTime };
      offset = was.at;                       // 从当前播放位置往后导
      v.pause(); v.muted = true;             // 别一边导出一边外放
      restore = () => { try { v.muted = was.muted; v.currentTime = was.at; if (!was.paused) v.play(); } catch (e) {} };
      source = v; srcW = v.videoWidth; srcH = v.videoHeight;
      seekTo = t => seekVideo(v, offset + t);
      if (!srcW || !srcH) throw new Error('视频还没加载出画面，先点一下播放再导出');
    } else {
      throw new Error(info.video && info.video.live
        ? '直播流没有可寻址的时间轴，只能实时录屏'
        : '这个页面既没有 window.__seek，也没有可寻址的 <video>，只能实时录屏');
    }

    const dur = Math.min(seconds || info.dur || 0, (info.dur || Infinity) - offset);
    if (!dur) throw new Error('不知道时长：请手动填秒数');

    const total = Math.max(1, Math.round(dur * fps));
    const [W, H] = fit(srcW, srcH, maxSide);

    state.running = true; state.progress = 0;
    state.message = info.seek ? '抓帧 + 编码…' : '按时间轴寻帧 + 编码…';
    const t0 = performance.now();
    try {
      const parts = await encodeFrames({
        source, frameCount: total, seekTo,
        fps, width: W, height: H,
        onProgress: p => { state.progress = p; }
      });
      const blob = new Blob(parts, { type: 'video/mp4' });
      parts.length = 0;                       /* 甩掉引用，让 GC 尽快回收样本 */

      /* 优先直接交给本地桥写盘：不经过浏览器下载，不会弹保存框 */
      if (uploadUrl) {
        try {
          const r = await fetch(uploadUrl, {
            method: 'POST',
            headers: { 'content-type': 'video/mp4' },
            body: blob
          });
          const j = await r.json();
          if (j && j.ok) {
            state.lastFile = { name: j.path, bytes: j.bytes, seconds: total / fps, w: W, h: H, uploaded: true };
            state.message = `已写入 ${j.path}`;
            return { ...state.lastFile, ms: Math.round(performance.now() - t0) };
          }
        } catch (e) { /* 落到下面的下载兜底 */ }
      }

      const name = filename || `export-${Date.now()}.mp4`;
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = name;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
      state.lastFile = { name, bytes: blob.size, seconds: total / fps, w: W, h: H };
      state.message = `完成 ${(blob.size / 1048576).toFixed(1)}MB`;
      return { ...state.lastFile, ms: Math.round(performance.now() - t0) };
    } finally {
      state.running = false;
      restore();                       /* 视频页：还回播放位置和声音状态 */
    }
  }

  window.__w2v = { detect, run, state };
})();
