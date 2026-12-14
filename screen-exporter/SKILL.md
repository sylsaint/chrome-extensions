---
name: screen-exporter
description: 用本地桥（127.0.0.1:9345）驱动 Chrome 扩展完成截图 / 录屏 / 网页动画确定性导出 MP4，不依赖 CDP 与 ffmpeg；含 Agent 可调用的 CLI 契约
when_to_use: 需要截取用户真实浏览器（保留登录态）的页面或整页、录制标签页、或把 Canvas 动画按帧精确导出成 MP4 时；或需要以协议/命令行驱动 Chrome 扩展时
user-invocable: true
context: inline
---

# Screen Exporter：通过协议调用浏览器扩展导出视频

给 agent 用的**「调用浏览器插件导视频」**技能。一句话：本地桥发指令 → 扩展长轮询接单 → 在页面里确定性逐帧导出 → MP4 落到磁盘。

不依赖 CDP、不依赖 ffmpeg、不需要重启浏览器。

```
agent / CLI
   │  HTTP  127.0.0.1:9345
   ▼
relay/bridge.js ── 长轮询 ──扩展 SW（sw.js）── executeScript ──页面 core.js── WebCodecs 编码
   ▲                                                                      │
   └──────────────── file: /Users/…/Downloads/w2v-xxx.mp4 ────────────────┘
```

## 快速开始

```bash
# 1. 装扩展（只需一次）
#    chrome://extensions → 开发者模式 → 加载已解压的扩展程序 → 选 extension/
#    装好后桥会显示“扩展 在线”

# 2. 起桥
node relay/bridge.js serve        # 前台；或让 export 自动拉起

# 3. 导出
node relay/bridge.js export --match index.html --seconds 5 --fps 24 --out ./out.mp4
```

`--match` 用 URL 片段匹配标签页；也可以 `--tabId 123` 或 `--title 片段`。不传三者则用当前活动标签页。


## 扩展的三块能力（popup 分三个 tab）

| Tab | 做什么 | 关键实现 | 配置项 |
|---|---|---|---|
| **截图** | 可视区域 / 整页 | `chrome.tabs.captureVisibleTab`；整页则滚动逐屏截图后在 popup 的 canvas 里缝合 | 范围、PNG/JPEG、JPEG 质量、延迟、存下载目录或复制到剪贴板 |
| **录屏** | 录当前标签页（含声音） | popup 拿 `tabCapture.getMediaStreamId` → SW → **离屏文档**里 `getUserMedia` + `MediaRecorder`；SW 用 `chrome.downloads` 落盘 | 帧率、码率、是否录声音、容器（自动/MP4/WebM） |
| **导出** | 页面动画逐帧导出 | 注入 `core.js`，`__seek(t)` 逐帧 → WebCodecs H.264 → 自写 MP4 | 帧率、时长、最长边、是否直传本地桥 |

### popup 的交互约定

- **记住上次停留的 tab**（`chrome.storage.local.lastTab`）；**只要还在录制就强制回到「录屏」页**——不然用户一打开弹窗看不到录制态，会以为已经录完。
- **录制状态条常驻在所有 tab 顶部**：红点在跳 + 计时 + 实时体积 / 384MB 上限，旁边直接给「停止」按钮，不用切页就能收工。
- 只把**每次都要改**的项放在外面（范围/格式/帧率/时长），其余收进「高级」，减少每次做决定的成本。
- `⌘↩`（或 `⌃↩`）触发当前面板的主操作。
- 配色按 **60-30-10**：暖白纸感打底（60%）+ 灰米色承托控件（30%）+ 低饱和「青蓝→靛蓝」渐变点缀（10%，取自 Skyline 但饱和度压到 50% 上下）。文字对比度：正文 14.9:1、次要 5.1:1、主按钮白字 ≥5.4:1、危险色 5.5:1——深浅两套都过 WCAG AA。

### 为什么录屏必须用离屏文档

MV3 的 service worker **没有 `MediaRecorder`**，popup 一失焦就会被销毁（录制立刻中断）。所以：popup 只负责拿 `streamId`（`getMediaStreamId` 必须在用户手势的上下文里调用），真正的录音录像跑在 `chrome.offscreen` 文档里，关掉 popup 也不会停。

离屏文档同样**没有 `chrome.downloads`**，但它能 `URL.createObjectURL`（SW 不能）。所以分工是：离屏产出 `blob:` URL → 交给 SW → SW 调 `chrome.downloads.download({saveAs:false})`。

### 容器选择

Chrome 157 实测 `MediaRecorder.isTypeSupported`：`video/mp4;codecs=avc1.42E01E` = **true**，所以录屏可以直出 MP4，不用转码。产出的是 fMP4（`ftyp isom iso6`），AVFoundation/QuickTime 能正常解码（实测 `duration=2.576s / 640x360 / 29.11fps`）。不支持的浏览器自动回退 WebM/VP9。

### 已知限制

- **整页截图的拼接**：`captureVisibleTab` 有 2 次/秒限速，长页面很慢；固定顶栏/吸底元素会在拼接图里重复出现。要精确整页只能靠 CDP 的 `Page.captureScreenshot({captureBeyondViewport:true})`——扩展没有这个能力。
- **录屏范围**：只录当前标签页（`tabCapture` 的语义）。想录整个屏幕/其它应用，需要 `getDisplayMedia`（会弹系统选择器）。
- 截图不弹"保存位置"框是因为走了 `chrome.downloads.download({saveAs:false})`；页面自己的 `<a download>` 不受这个控制。

## Agent 契约（程序调用入口）

Agent **不要**点弹窗。一切走 CLI，一条命令 → 一行 JSON，成败由退出码判定：

```bash
node relay/bridge.js caps   --json                    # 能做什么 + 有哪些标签页
node relay/bridge.js detect --match <url片段> --json   # 这个页面能不能确定性导出
node relay/bridge.js shot   --match … [--scope full] --out a.png --verify --json
node relay/bridge.js rec    --match … --seconds 10 [--audio] --out a.webm --json
node relay/bridge.js export --match … [--seconds N] [--fps N] --out a.mp4 --verify --json
```

**推荐顺序**：`caps` 选目标 → `detect` 判能力 → 按 `mode` 选 `export`（anim/video）或 `rec`（live）。跳过 `detect` 直接导出，遇到不可导出的页面会拿到 `NOT_EXPORTABLE` + 下一步提示，也不算错。

| 退出码 | 含义 | 处理 |
|---|---|---|
| 0 | 成功 | 读 JSON 的 `file` / `bytes` / `probe` |
| 1 | 任务失败 | 看 `code` + `hint` |
| 2 | 用法错误 | 参数不对，看 stderr 的 USAGE |
| 3 | 超时 | 加大 `--timeout`（默认 240s，`rec` 自动 = seconds+90） |
| 4 | 扩展离线 | 提示用户加载/启用扩展 |

**错误码**（`code` 字段，稳定值）：`USAGE` `EXTENSION_OFFLINE` `TIMEOUT` `TASK_FAILED` `NOT_EXPORTABLE`（直播/不可寻址） `NO_CANVAS` `NEED_GESTURE`（录屏需用户手势） `NO_OUTPUT` `UPLOAD_FAILED` `TOO_TALL`（整页超 20000px） `INJECT_FAILED` `BRIDGE_DOWN`。

**自证**：加 `--verify` 会读回产物并给出 `probe`——PNG 给 `w/h`，MP4/WebM 用 AVFoundation 给 `duration/fps/w/h`。Agent 不必"相信"导出成功，可以直接断言 `probe.duration ≈ seconds`。

成功返回示例：

```json
{"ok":true,"op":"export","taskId":"t4794vv8","file":"/abs/a.mp4","bytes":1519879,
 "ms":1234,"mode":"video","probe":{"kind":"mp4","duration":5,"fps":24,"w":1920,"h":1080}}
```

> **版本门槛**：扩展 `≥2.3.0` 才认 `op` 字段。旧版会把 `op=detect` 当成 export 直接开导，所以升级前不要投递新 op；`caps` 的 `extension.online` 也不代表版本够新——保守做法是先让用户重载一次扩展。

## 协议规范（要自己写客户端就看这段）

全部 JSON，`http://127.0.0.1:9345`，无需鉴权（仅监听 127.0.0.1）。

| 方法 | 路径 | 请求 | 响应 |
|---|---|---|---|
| GET | `/health` | — | `{ok, version, online, waiting, queued}` |
| GET | `/poll` | — | 长轮询 ≤25s：`{task:{id,spec}}` 或 `{idle:true}` |
| POST | `/event` | `{taskId, phase, progress, message, file, error}` | `{ok}` |
| POST | `/task` | `spec` | `{id}` |
| GET | `/task/<id>` | — | `{state, progress, message, file, error, ms}` |
| GET | `/shutdown` | — | `{ok}` |

`spec` 字段：

```jsonc
{
  "match": "index.html",   // 或 tabId / title；都不给则用活动标签
  "seconds": 5,            // 省略则用页面的 __dur（导全片）
  "fps": 24,
  "maxSide": 1920,
  "downloadName": null     // 扩展会自动生成 w2v-<taskId>.mp4
}
```

`phase`：`progress` → `done` | `error`。状态机：`queued → running → done|error`。

**为什么是长轮询而不是 WebSocket**：MV3 的 service worker 会被回收，但只要有一个挂起的 `fetch`，它就不会被判定为 idle。长轮询顺带解决了保活；再加一个 30s 的 `chrome.alarms` 兜底唤醒（SW 被强杀后最迟 30s 恢复）。Node 侧也因此不需要任何依赖（内置 `http`）。

## 扩展侧要求

| 项 | 值 |
|---|---|
| 权限 | `scripting` `downloads` `tabs` `alarms` |
| 宿主权限 | `<all_urls>`、`http://127.0.0.1:9345/*` |
| 注入 | `scripting.executeScript({world:'MAIN', files:['core.js']})` |

`<all_urls>` 是必须的：**它让 SW 不依赖用户手势就能注入**，这也是"协议唤醒"能成立的前提（`activeTab` 必须由真人点图标，脚本模拟不了）。

页面侧唯一要求，和命令行路径一样：

```js
window.__dur  = 82;
window.__seek = t => { clock = t; render(t); };   // 渲染必须是 t 的纯函数
```

## 下载方式

**默认**：页面 `<a download>` 下载 → 落进浏览器下载目录（`~/Downloads`）→ 扩展用 `chrome.downloads.search` 等到 `complete` 拿到绝对路径 → 桥按 `--out` 拷贝。用户浏览器"下载前询问保存位置"若开着，这里会弹原生保存框。

**`--direct`**：页面把字节 `POST` 到桥的 `/upload/<taskId>`，Node 直接写进 `--out`。不经过浏览器下载，**任何设置下都不会弹保存框**，路径完全可控，下载记录不留痕。

关于"能不能自动点保存按钮"：

- 原生保存对话框是 OS 级弹窗，**Chrome 没有任何 API 能点它**，扩展/CDP 都碰不到（安全边界）。
- "允许访问文件网址"（Access to file URLs）只是允许扩展注入 `file://` 页面，**与保存框无关**。
- 真正的杠杆是 `chrome.downloads.download({saveAs:false})`：显式压制"询问保存位置"，文件直接进下载目录。注意它只对**扩展自己发起的**下载有效，页面里的 `<a download>` 不受控。
- 最省事的等效做法：让用户在 `chrome://settings/downloads` 关掉"下载前询问每个文件的保存位置"，此后默认下载路径就不会弹框。

## 排错

| 现象 | 原因/处理 |
|---|---|
| `status` 显示扩展离线 | 扩展没装/没启用；SW 被回收（等 ≤30s，或点一下扩展图标唤醒） |
| `找不到匹配的标签页` | `--match` 片段和 URL 对不上；或标签是 `chrome://` 等不可注入页面 |
| `直播流不能逐帧导出` | 直播 `duration=Infinity`，时间轴不可寻址 → **改用「录屏」tab**（`tabCapture` 实时抓） |
| `等不到下载文件` | 浏览器把下载拦了，或下载目录被改；在 `chrome://downloads` 里看一眼 |
| 桥启动报端口占用 | 已有实例在跑；`node relay/bridge.js status` 确认，或 `BRIDGE_PORT=…` 换端口 |

## 已验证 / 未验证

- ✅ **协议层**：模拟客户端跑通全链路 —— 投递任务 → 长轮询接单 → 进度推送 → 完成回报 → 文件按 `--out` 落地（8.44MB，1228ms）。
- ✅ **页面内核**：`core.js`（WebCodecs H.264 + 自写 MP4 封装）单独验证过，产出 `duration=4.000s / 1280×720 / 24fps` 且逐帧可解码。
- ✅ **真实扩展链路**已跑通（2025-11 实测）：`export --match "8777/index.html" --seconds 5 --fps 24 --out /tmp/ext-real.mp4`
  → 4150ms 出片，1.45MB，`duration=5.000s / 1920x1080 / 24.00fps`，box 结构 `ftyp/mdat/moov` 正常，逐帧可解码。
  链路每一环都走通了：SW 长轮询接单 → `executeScript` 注入 MAIN world → `__w2v.run` → 进度回报 2%/83%/99% → `chrome.downloads` 落盘 → 桥拷到 `--out`。

## 两条确定性导出路径

`core.js` 的 `detect()` 按以下顺序判定，`run()` 分派：

| 页面类型 | 判定 | 取帧方式 | 产出 |
|---|---|---|---|
| 动画页 | `window.__seek(t)` 存在 | 直接调 `__seek` 让页面重绘 | 画面 + 页面自身的绘制内容 |
| 视频页 | 有 `<video>` 且 `duration` 有限 | `video.currentTime = t`，等 `seeked` | **只有画面，无音轨**；从当前播放位置起算 |
| 直播 / 其它 | 都没有 | 无法确定性取帧 | 用「录屏」tab |

视频页要点：`seeked` 触发时该帧已呈现，`drawImage(video)` 拿到的就是新帧，**不需要**再等 `requestVideoFrameCallback`（暂停态下它不触发，会白等超时，实测从 13ms/帧劣化到 607ms/帧）。跨域未授权 CORS 的视频会污染画布，取帧阶段会明确报错。

## 性能与边界（M 系列 Mac / Retina / 输出 1920×1080 实测）

- **编码 5ms/帧，整机 ≈0.65 核**，与时长无关（硬件 H.264）。总耗时 = 编码 + 页面自己的 `__seek` 渲染开销，**后者通常才是大头**（82s 水墨页实测约 35ms/帧）；导出慢先优化页面，别优化这里。
- **内存 ≈ 5 × 产出体积**：1 分钟 1080p ≈ +130MB，10 分钟 ≈ +1.3GB。按片长估一遍再决定要不要一次导完。
- 数值怎么来的、改代码时要注意什么：见同目录 `PERFORMANCE.md`；复测用 `node perf/measure.js <页面URL> [秒] [fps] [maxSide] [dpr]`。
- **录屏有 384MB 硬上限**（`recorder.js` 的 `MAX_BYTES`）：分片只能攒在内存里，触顶自动停止并落盘，不会把标签页拖到 OOM。要录更长就调这个常量。

## 与其他技能的分工

> 本技能的 `scripts/` 是 CDP 路径的副本，应急可用；上游在 `web-to-video-export`。


| 场景 | 用哪个 |
|---|---|
| 页面能 `__seek`，想一句话出片 | **本技能**（扩展路径，无需任何外部进程） |
| 页面能 `__seek`，但扩展没装 / 要精确控制输出路径与分辨率 | `web-to-video-export`（CDP 路径：`export.js`） |
| SVG / HTML（无 canvas） | `web-to-video-export` 的 `MODE=screenshot`（扩展没有截图通道） |
| `<video>` 播放页 | `web-to-video-export` 的 `grab_stream.js`（需有头 Chrome） |
