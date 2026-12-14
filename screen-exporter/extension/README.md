# Screen Exporter 扩展（agent bridge 版）

由本地桥（`../relay/bridge.js`，127.0.0.1:9345）通过**长轮询**驱动，导出页面动画为 MP4。
也可以点工具栏图标手动导出（popup）。

## 装

`chrome://extensions` → 开发者模式 → 加载已解压的扩展程序 → 选本目录。

权限说明（都会在安装时显示）：

- `scripting` + `<all_urls>`：注入 `core.js` 到页面 MAIN world。**`<all_urls>` 是必须的**——没有它就只能靠用户点图标授予 activeTab，协议唤醒就无法成立。
- `downloads`：把导出的 MP4 落盘，并把绝对路径回报给桥。
- `tabs`：按 URL/标题找到要导出的标签页。
- `alarms`：service worker 被回收后 30s 内自唤醒。

## 工作方式

1. `sw.js` 一启动就 `GET /poll` 长轮询（挂起 25s），有挂起请求 SW 就不会被判定 idle。
2. 收到任务 → `chrome.tabs` 找到标签 → `executeScript(files:['core.js'], world:'MAIN')`。
3. 调 `window.__w2v.run({fps, seconds, maxSide, filename})`，每 500ms 读一次 `__w2v.state` 回报进度。
4. 页面用 `<a download>` 落盘为 `w2v-<taskId>.mp4`；SW 用 `chrome.downloads.search` 等到 `state==='complete'`，拿绝对路径 `POST /event {phase:'done', file}`。
5. 桥按 `--out` 把文件拷到指定位置。

## 失败常见原因

- 页面没有 `window.__seek` → 该页面不是确定性可导出的（视频页/纯 CSS 动画）。
- `chrome://` 等内部页面无法注入。
- 下载被拦（安全设置）→ `chrome://downloads` 查看。
