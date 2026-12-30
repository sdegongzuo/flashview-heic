# flashview-heic 性能优化与正确性加固清单（基于 `2a57a52`）

> 仓库：`D:\Dev\flashview-heic`（基于 `2a57a52`，前置移动端灯箱 Modal 改动已提交为 `031a293`）
> 原则：逐项核实代码 → 单项修复并补充/更新测试 → 通过 `pnpm run check`（typecheck + lint + test + build）→ 一项一提交 → 整体 review 修复后推送。

## 总览

| # | 优先级 | 优化点 | 核心文件 | 核实状态 | 修复状态 | Commit |
|---|---|---|---|---|---|---|
| 1 | P0 | 修复 `webcodecs-worker` 因 `window` 报错导致整体失效 | `src/decode/webcodecs-heic.ts`, `src/workers/webcodecs-worker.ts` | 已核实（11 处 `window`） | 已修复 | `7909a1f` |
| 2 | P0 | 消除 `copyToBroken` 全局永久毒化与缩略图 `VideoFrame` 泄漏 | `src/decode/webcodecs-heic.ts` | 已核实（缺 `lumaBits === 8`、`pendingThumbFrame` 未在 `finally` 关闭） | 已修复 | `f5993a7` |
| 3 | P0 | 修正位图内存低估 8 倍问题并为 `revokeObjectURL` 加引用保护 | `src/main.ts` | 已核实（`0.5 bytes/px`、无引用保护、`filter` 重排） | 已修复 | `2634bc9` |
| 4 | P0 | 消除灯箱手势 Layout Thrashing + 修复移动端双指捏合锚点与模糊降级 | `src/lightbox.ts`, `src/features/compare-view.ts`, `styles.css` | 已核实（37 条 `backdrop-filter` 含 `-webkit-` 前缀） | 已修复 | `e0f3c4b` |
| 5 | P1 | 收紧 `0×0` 嵌入绕过 IO，补全 WASM 与灯箱预取的真实取消 | `src/main.ts`, `src/workers/wasm-worker.ts`, `src/lightbox.ts` | 已核实 | 已修复 | `a4ca3a9` |
| 6 | P1 | EXIF 缩略图改流式只读文件头，去除图库永久 Base64 驻留 | `src/main.ts` | 已核实 | 已修复 | `853aa12` |
| 7 | P1 | 图库/网格/胶片条虚拟化 + 搜索防抖 + 消除批量删图 `O(N × M)` 扫描 | `src/features/image-library.ts`, `src/features/gallery-grid.ts`, `src/lightbox.ts` | 已核实（搜索无防抖，`deleteSelected` 每图重建全库反链） | 已修复 | `ed7eaba` |
| 8 | P1 | 压降标注与批处理移动端 Canvas 峰值内存并显式释放显存 | `src/features/annotate-editor.ts`, `src/features/batch-utils.ts`, `src/features/batch-process.ts`, `src/features/image-paste.ts`, `src/lightbox.ts` | 已核实（`MAX_CANVAS_PIXELS = 64MP`，`image-paste.ts` 重复 `arrayBuffer()`） | 已修复 | `c5788e6` |
| 9 | P1 | 消除实况照片检测全文件双拷贝与 WASM 边缘 tile 抖动 / P3 丢色 | `src/features/live-photo.ts`, `src/workers/wasm-worker.ts` | 已核实（`slice().buffer` 双拷贝、`!==` 抖动、缺 `drawingBufferColorSpace`） | 已修复 | `d000ffb` |
| 10 | P1 | 加固链接重写器、P3 ICC 识别与卸载后残余回调守卫 | `src/features/vault-actions.ts`, `src/features/embed-width.ts`, `src/features/note-image-utils.ts`, `src/decode/webcodecs-heic.ts`, `src/main.ts` | 已核实（缺排除区间、暴力扫 `P3`、`auxC` 展开、`iloc` 缺边界检查、回调缺 `unloaded` 守卫） | 已修复 | `37a592e` |

## 核实备注与工作区状态

1. 当前仓库 `D:\Dev\flashview-heic` 基于 `2a57a52`，工作树存在**未提交修改**：
   - `src/lightbox.ts`（+112 / -21）：新增移动端 `LightboxModalHost`（将灯箱挂载进 Obsidian `Modal`）与紧凑工具栏调整。
   - `styles.css`（+93 / -5）：配套 `.heic-lightbox-modal-container` 及移动端顶栏布局调整。
   - 该部分改动与优化点 #4、#5、#7 文件重叠，需用户拍板处理方式后再改动这两个文件。
2. 逐项核实补充：
   - **#1**：`src/decode/webcodecs-heic.ts` 共 11 处 `window`（L1357 `getWebCodecsCtors()`，L2093/2097、L2389/2396/2413/2417、L2649/2654/2677/2681）。替换为 `globalThis`；`webcodecs-worker.ts` 中 WebGL 输出直转 `ImageBitmap` 需先确认 `WebGLTileCompositor` 共享画布与并发安全，避免引入竞争。
   - **#2**：`copyToBroken` 仅在单实例 boolean 上置 `true`（L1895/2160/2254/2285/2292/2356），且 L2160 缺 `parsed.lumaBits === 8` 判断。`decodeThumbnailToCanvas()` 中 `pendingThumbFrame` 仅在正常路径 close，超时/异常路径会泄漏。
   - **#3**：`estimateCachedEntryBytes()` 按 `blobSize + width * height * 0.5` 计算；`evictCacheIfNeeded()` 直接 `revokeObjectURL` 无引用保护；`remember()` 使用 `cacheOrder.filter()`。
   - **#4**：`styles.css` 共 37 条 `backdrop-filter` / `-webkit-backdrop-filter` 声明（约 19–20 个规则块），移动端未降级；`src/lightbox.ts` 因工作树未提交修改行号整体偏移约 +80 行。
   - **#5**：`ensureRendered()` 将 `0×0` 当作 `layoutPending` 同步启动解码；`decodeFullResolution()` 四处 `isCancelled` 硬编码；`wasm-worker.ts` 无 `cancel` 分支；`schedulePrefetchNeighbors()` 需保存句柄并校验 `loadToken`。
   - **#6**：`extractQuickHeicThumbDataUrl()` 调用 `readFileBinaryOnce()` 读整文件并用 `toDataURL('image/jpeg', 0.72)`；`resolveLibraryThumb()` 调 `blobUrlToDataUrl()` 转永久 Base64；`readBinaryPrefetched()` 使用未追踪定时器驻留原始缓冲。
   - **#7**：`image-library.ts` 的 `searchInput` 无防抖；`deleteSelected()` 中 `refreshIndex` 在每张图循环内全量重建 `resolvedLinks` 计数；图库/网格/胶片条均全量挂载 DOM。
   - **#8**：`annotate-editor.ts` `MAX_CANVAS_EDGE = 4096`、`baseImageData` 全图驻留；`batch-utils.ts` `MAX_CANVAS_PIXELS = 64MP`；`image-paste.ts` 在 `outBlob === file` 时重复调用 `arrayBuffer()`。
   - **#9**：`live-photo.ts` L217/227/236/251 `bytes.slice(...)` + L297 `mp4.slice().buffer` 连续拷贝；`wasm-worker.ts` L433/1077/1116 严格 `!==` 触发重分配，`readNclxInfo()` 未按文件缓存，WebGL2 忽略 `req.colorSpace`。
   - **#10**：`vault-actions.ts` 与 `embed-width.ts` 未跳过 frontmatter/代码块/行内代码/注释，正则会截断带括号文件名；`note-image-utils.ts` 缩进代码块误伤嵌套列表；`webcodecs-heic.ts` `iccBytesLookLikeP3()` 暴力扫 `"P3"`、`iloc` 缺边界检查、`auxC` 使用 `...subarray`；`main.ts` 的 `scheduleIdle` / `scheduleScan` 缺 `unloaded` 守卫，`scanRoot()` 无条件全量查 `img`，`handleEmbedResizeHover()` 缺 rAF 节流。

## 逐项实施细节

### P0-1：`webcodecs-worker` 恢复可用
- 将 `src/decode/webcodecs-heic.ts` 全部 11 处 `window` 替换为 `globalThis`。
- 核实 `webcodecs-worker.ts` 并发与画布路径：仅在确保不与并发任务共享可变画布冲突时直转 `ImageBitmap`，并消除不必要的同步停顿。
- 增加单元测试验证在无 `window` 的 Worker 环境中 `isAvailable()`、`decodeToCanvas()` 超时逻辑不抛 `ReferenceError`。

### P0-2：`copyToBroken` 维度隔离 + 缩略图 `VideoFrame` 释放
- `decodeToCanvas()` 的 WebGL2 前置条件增加 `parsed.lumaBits === 8`。
- 将全局永久 `copyToBroken` 改为按 `(codec, format)` 记录失败次数，单次偶发失败不毒化后续普通 8-bit HEIC，连续失败（或能力缺失）仅降级对应键；并保留 `dispose()` 重置。
- 将 `pendingThumbFrame` 提升到 `try` 外，在 `finally` 中安全 `close()` 并置空。
- 增加单元测试覆盖 10-bit SDR 不走 WebGL2、单次 `copyTo` 失败不永久毒化、缩略图超时释放 `VideoFrame`。

### P0-3：真实内存预算 + `Map` LRU + `revokeObjectURL` 引用保护
- 重新校准 `estimateCachedEntryBytes()`（考虑实际解码位图与 blob 占用），并对 `fullUrl` 数量设明确上限。
- 用原生 `Map` 维护 LRU 顺序（`delete` + `set`），移除 O(n) `cacheOrder.filter()`。
- 引入轻量 `retainUrl` / `releaseUrl` 引用计数（并在灯箱、当前笔记 `<img>`、视图挂载/卸载处正确配对）；淘汰或替换条目时若引用数 > 0，移入待回收集合，待计数归零后再 `URL.revokeObjectURL()`。

### P0-4：灯箱手势 rAF 合批 + 捏合锚点 + 移动端模糊降级
- `src/lightbox.ts`：用 rAF 合批指针/滚轮变换，缓存尺寸，交互中跳过顶栏遮挡与 1:1 按钮刷新并在 `pointerup` 结算；双指捏合传入中点作为缩放锚点并处理松开一指后的单指拖拽衔接。
- `src/features/compare-view.ts`：补全双指捏合缩放与锚点。
- `styles.css`：在 `.is-mobile` 和 `@media (prefers-reduced-transparency: reduce)` 下将重度 `backdrop-filter: blur(...)` 降级为高不透明度纯色背景。

### P1-5：收紧 `0×0` 嵌入 + WASM/灯箱真实取消
- `src/main.ts`：收紧 `ensureRendered()` 对 `0×0` 元素的处理（区分隐藏/折叠祖先 vs 真实待排版首屏），交回 `IntersectionObserver`；`popBestJob()` 每轮 `pump()` 快照一次 rect；为 `decodeFullResolution()` 接入 `AbortController` 取消信号。
- `src/workers/wasm-worker.ts`：支持 `{ type: 'cancel', id }` 并在 tile 循环顶部检查 `cancelledIds`。
- `src/lightbox.ts`：`schedulePrefetchNeighbors()` 保存并清理定时器，回调内校验 `this.loadToken === token`。

### P1-6：流式只读文件头 + 有界缩略图 LRU
- `src/main.ts`：新增 `readFileHeadOnce(file, 131072)`，读满即 `reader.cancel()`；图库/胶片条缩略图改用有界 `blob:` URL LRU，移除 `canvas.toDataURL` 与 `blobUrlToDataUrl`；解码完成及时释放 `readBinaryPrefetched` 缓冲。

### P1-7：图库/网格/胶片条虚拟化 + 防抖 + 批量删图优化
- `src/features/image-library.ts`：搜索输入 120–150ms 防抖；列表/网格按视口虚拟化或分批渲染；批量删图按变更事件/目标路径做定向反链检查，消除 `O(N × M)` 扫描。
- `src/features/gallery-grid.ts`：虚拟化/分批渲染 + 缩略图并发限流队列。
- `src/lightbox.ts`：胶片条虚拟化，避免 vault 范围一次性挂载全库按钮。

### P1-8：移动端 Canvas 峰值内存与显存释放
- `src/features/annotate-editor.ts`：移动端 `MAX_CANVAS_EDGE = 2048`；`displayCanvas` 按视口 CSS 尺寸 × DPR 渲染，导出再全分辨率合成；马赛克改为局部 `getImageData` + 点距节流；关闭/重建时清零宽高。
- `src/features/batch-utils.ts` & `src/features/batch-process.ts`：移动端限制像素上限至 16–24MP；临时画布 `finally` 中 `width = height = 0`。
- `src/features/image-paste.ts`：复用已有 `sourceBytes`，避免 `outBlob === file` 重复调用 `arrayBuffer()`。
- `src/lightbox.ts`：导出临时画布在 `finally` 中清零宽高。

### P1-9：实况照片零拷贝 + WASM 边缘 tile 高水位复用与 P3
- `src/features/live-photo.ts`：`extractEmbeddedMotionPhotoMp4()` 返回 `subarray`；直接基于子视图构建 `Blob`；HEIC 先查 `getHeicPrimaryEndOffset()` 再决定是否扫描。
- `src/workers/wasm-worker.ts`：`reusableTileRgba` 与 `reusableTileCanvas` 改为高水位复用；按文件缓存 `readNclxInfo()`；WebGL2 同步配置 `drawingBufferColorSpace = 'display-p3'`。

### P1-10：链接重写器、P3 ICC 精准识别与卸载守卫
- 抽离共享的 Markdown 排除区间（含 Frontmatter、围栏代码、行内代码、注释、正确区分缩进代码块与嵌套列表）与平衡括号目标解析器，供 `vault-actions.ts`、`embed-width.ts`、`note-image-utils.ts` 共用。
- `src/decode/webcodecs-heic.ts`：`iccBytesLookLikeP3()` 改为解析 ICC tag directory 的 `desc`（及 `mluc`/`text`）标签；补齐 `iloc` 循环越界检查与防御；修复 `auxC` 解码避免 `...subarray` 爆栈。
- `src/main.ts`：`finalizeCanvasToCache()` / `scheduleScan()` 增加 `unloaded` 守卫与取消句柄；`scanRoot()` 仅在开启 `autoInvertWhiteInDark` 或需清理时扫描，`isMostlyLightSource()` 按 `src` 缓存；`handleEmbedResizeHover()` 增加 rAF 节流。

## 总体 Review 清单
- [x] 全量 `git diff 2a57a52..HEAD` 审查，确认无遗漏、无回归、无多余改动。
- [x] 核查所有修改的单元测试覆盖与边界条件（新增 19 条测试，总计 95/95 通过）。
- [x] 跑通 `pnpm run check`（`typecheck` + `lint` 0 error + `test` 95/95 + `build`）。
- [x] Review 发现的 13 处问题已全部修复并补充回归测试，随后推送 `origin/main`。
