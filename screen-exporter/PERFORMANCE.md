# 性能优化记录（设计取舍，不属于 SKILL 能力面）

> SKILL.md 只回答"能不能用、边界在哪"。这份文档记录**为什么这么做**、**量出来的代价**、以及**哪些方案被否掉了**，改 `core.js` / `recorder.js` 之前先读这一页。

## 1. 怎么量（两个坑，踩过）

**(a) `performance.memory` 测不到主要内存。** 导出时样本字节都在 `ArrayBuffer` / Blob / Chrome 媒体管线里，`usedJSHeapSize` 只报 JS 堆。第一次测得 35MB，实际进程涨了 400MB——差一个数量级。**内存必须看进程 RSS。**

**(b) 不能把所有 `Chrome Helper` 的 RSS 加起来。** 开发机上还开着用户自己的浏览器窗口，几十个 helper 进程的波动会把信号整个淹掉（测出 409MB，其中大半是别人的标签页）。正确做法：连 Browser 端点的 `SystemInfo.getProcessInfo` 拿到**本次启动实例**的 pid 列表，只对这些 pid 求和。

CPU 同理不用估算：`ps -o time=` 取进程 CPU 时间差，除以墙钟得到"占用几个核"。

现成工具：`perf/measure.js`

```bash
node perf/measure.js 'http://127.0.0.1:8777/index.html?still' 45 30 1920 2
CORE=/path/to/old/core.js node perf/measure.js ...   # A/B 对比两版内核
```

输出：`msPerFrame` / `cpuCores` / `rssDeltaPeakMB` / `peakPerOutputByte` / `peakJsHeapMB`。

## 2. 基线（优化前，M 系列 Mac / DPR=2 / 输出 1920×1080）

| 片长 | 产出 | 墙钟 | 每帧 | CPU | RSS 峰值 |
|---|---|---|---|---|---|
| 45s | 26.1MB | 6.8s | 5.1ms | — | **+137MB（5.24×）** |
| 60s | 33.2MB | 9.1s | 5.0ms | — | +409MB（含他人进程，噪声） |

结论先行：**CPU 从来不是问题**（硬件 H.264），**内存是唯一随规模恶化的量**，且近似正比于产出体积——也就是说，出问题的永远是"长片"，不是"长运算"。

## 3. 三处实际改动

### 3.1 去掉 `cat()` 整体拼接

- **问题**：`buildMP4` 先用 `cat(samples)` 拼出一个完整文件的 `Uint8Array`，再 `new Blob([mp4])`。产出 26MB 的文件，峰值要同时存在"样本总和 + 拼接结果 + Blob"。
- **改法**：`buildMP4` 返回零件数组 `[ftyp, mdatHeader, ...samples.map(s => s.data), moov]`，直接 `new Blob(parts)`；用完 `parts.length = 0` 甩掉引用，让 GC 尽早回收。
- **效果**：省掉一次全文件拷贝。

### 3.2 编码队列深度 8 → 3

- **问题**：`if (enc.encodeQueueSize > 8)` 才背压。每帧 1080p 的 `VideoFrame` ≈ 8MB，8 帧积压就是约 66MB 悬在内存里，且逐帧新建 `setInterval` 做轮询。
- **改法**：`while (enc.encodeQueueSize > 3) await new Promise(r => setTimeout(r, 0))`。
- **效果**：削掉约 40MB 的帧积压；少了每帧一个定时器。

### 3.3 免拷贝快路径

- **问题**：无论尺寸是否相同，每帧都 `sctx.drawImage(canvas, 0, 0, W, H)` 到 scratch canvas，再拿 scratch 造 `VideoFrame`。
- **改法**：`canvas.width/height === W/H` 时直接 `new VideoFrame(canvas)`，只有需要缩放才建 scratch。
- **效果**：每帧省一次全尺寸像素拷贝（1080p ≈ 8MB 的读写）。

### 3.4 诚实的效果评价

`45s/1080p` 从 **137MB → 126MB（-8%）**，墙钟与 CPU 基本不变（5.05 → 5.0ms/帧）。

**为什么只有 8%**：剩下的峰值大头不在 JS 里——是 Chrome 的媒体管线、Blob 存储和编码器自己的缓冲（JS 堆峰值仅 29MB，其余几百 MB 都是进程级的）。这三处改动的价值主要在于**去掉了三份可避免的拷贝**和**一个悬空的 66MB 窗口**，而不是把总量砍半。想做数量级改善，只有下面 4 那条路。

## 4. 未采纳的方案：分片流式写盘

**思路**：`POST /upload/<id>?append=1` 追加模式，离屏文档/导出内核每 N 帧（或每 MB）把字节推给本地桥并立即释放，最后只补一个 `moov`（元数据只有几 KB）。内存变 **O(1)**，与片长无关。

**为什么没做**：

- 依赖桥在线，离线（纯扩展 `chrome.downloads` 路径）无法回退，等于维护两条内存模型不同的代码路径。
- 现测边界内（≤2 分钟）峰值 130–270MB，对现代机器不构成风险；SKILL.md 已经把这条账写清楚，用户按 `5 × 文件大小` 自行估算即可。
- 真正需要它的是"10 分钟以上连续导出/录制"，目前没有这个需求。

**触发条件**：出现单次 5 分钟以上的导出/录制需求时再实现，届时 `record` 与 `export` 两条路径应共用同一个 sink 抽象。

## 5. 录屏的 384MB 闸门

`MediaRecorder` 的 `ondataavailable` 分片只能攒在内存里（WebM/fMP4 分片必须顺序拼接才成文件），这是**唯一会无上限增长**的地方：10 分钟 1080p @8Mbps ≈ 600MB。

`recorder.js` 的 `MAX_BYTES = 384MB` 到线后：置 `capHit` → `stop()` 收尾 → `chrome.runtime.sendMessage({type:'rec:capped'})` → SW 落盘并通知。用"到线保存"换"不 OOM"，用户已录的部分不丢。

## 6. 顺手记下的坑

- 抓帧走 CDP 时 `Runtime.evaluate` 返回值 >2MB 会**永久挂起**（不报错、不超时）——这就是导出内核必须跑在页面里、用 WebCodecs 自己编码的原因之一。
- `--disable-gpu` 会让 WebGL 页面的 `__seek` 整段未定义；需要软件渲染就切 SwiftShader 而不是关 GPU。
