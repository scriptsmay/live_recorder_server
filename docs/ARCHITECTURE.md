# 直播录制自动化流程架构

## 部署架构

项目支持两种正式部署方式：

| 方式   | 进程管理                          | 数据服务                        | 适用场景            |
| ------ | --------------------------------- | ------------------------------- | ------------------- |
| PM2    | `pm2` 管理 `server/app.js`        | 外部 PostgreSQL / Redis         | 现有本地或 NAS 环境 |
| Docker | 容器直接运行 `node server/app.js` | Compose 编排 PostgreSQL / Redis | 新部署、迁移和回滚  |

Docker 架构：

```text
                ┌────────────────────────────┐
                │        Docker Compose       │
                │                            │
Chrome 扩展 ───▶│ app: node server/app.js + ffmpeg │──▶ /data/video_downloads
                │      + uv/biliup           │──▶ /data/biliup
                │             │              │──▶ /app/logs
                │             ├── postgres   │──▶ postgres_data
                │             └── redis      │──▶ redis_data
                └────────────────────────────┘
```

- Docker 推荐使用 `DATABASE_URL` 与 `REDIS_URL`，同时保留旧的拆分变量。
- `APP_DATA_DIR` 默认 `/data`，录制文件默认 `/data/video_downloads`，回放工作目录默认 `/data/replay`。
- `BILIUP_WORK_DIR` 默认 `/data/biliup`，cookie 可放在
  `/data/biliup/cookies.json`。
- `/api/health` 用于 Docker healthcheck 和外部监控。

### 前端 SPA 路由回退

前端为 Vue Router history 模式，直接刷新任意页面路径时由后端 `server/router/spa.js` 兜底回退到
`public/frontend/index.html`。该文件内维护一份 `spaRoutes` 白名单——**新增前端页面路由时必须同步
加入该白名单**，否则直接刷新该路径会返回 404（前端构建产物与路由本身均正常，仅服务端未回退）。
`test/spa-routes.test.js` 会自动比对 `frontend/src/router/index.ts` 的静态路由与后端白名单，
缺失或存在死条目都会让测试失败。

### 前端主题系统

前端采用 Tailwind CSS v4 与 CSS 变量实现亮色（默认暖橙 + 暖白）与深色（近黑与微光玻璃拟态）双主题架构：

- **状态与持久化**：主题状态由 Pinia Store（`frontend/src/stores/theme.ts`）管理，持久化在 `localStorage`，向 `<html>` 注入 `data-theme="light|dark"`。
- **首屏防白闪**：`frontend/index.html` 包含内联脚本，在 DOM 渲染前提前读取主题偏好设置。
- **样式换肤**：配色通过 `frontend/src/style.css` 在 `html[data-theme='dark']` 作用域覆盖设计 token（中性色反转与语义色亮化），无需侵入式改写业务页面的 Tailwind 类名。
- **侧边栏配色 token**：侧边栏（`frontend/src/components/Sidebar.vue`，移动端抽屉与 PC 侧栏为同一元素，仅靠 `lg:` 断点切换显隐）不自持硬编码色值，改用 `--sidebar-*` 一族变量（`bg`/`hairline`/`ink`/`muted`/`sub`/`dim`/`hover`/`active`/`accent`/`inset-shadow`），在 `:root` 定义亮色、`html[data-theme='dark']` 覆盖深色。位于侧边栏底部的用户菜单（`frontend/src/components/UserMenu.vue`）同样走这族变量，故也可在深色侧栏顶栏（`Navbar.vue`）中复用。
- **上下文相关的共享组件**：`UserMenu` 这类同时挂在侧栏与顶栏的组件，配色取所在容器的 token（侧栏里用 `--sidebar-*`），**弹层例外**——其下拉气泡脱离容器、直接叠在页面内容上，必须用可换肤的全局 token（`bg-surface-alt` / `border-gray-200` / `text-gray-*`），否则会在亮色主题下渲染出深色气泡。

## 环境变量加载

环境变量统一由 `server/config/env.js` 初始化：

1. 先静默加载项目根目录 `.env`。
2. `NODE_ENV=development` 时再加载 `.env.dev`，并覆盖 `.env` 中同名配置。
3. 最后应用派生默认值：`APP_DATA_DIR`、`VIDEO_DOWNLOAD_DIR`、
   `REPLAY_WORK_DIR`、`BILIUP_WORK_DIR`，以及从 `DATABASE_URL` / `REDIS_URL` 拆分出的兼容变量。

应用入口、数据库连接、Redis 工具和维护脚本都应调用
`require('./server/config/env').initEnv()` 或按相对路径引入同一方法；不要在业务模块中直接
`require('dotenv').config()`。开发清理脚本固定以 development 模式调用该入口，确保使用
`.env.dev` 隔离配置。

## 整体流程

```text
[Chrome 扩展 / 轮询检测]               [Server API]                 [FFmpeg]                [Transcode Queue]      [Upload]
     │                                       │                            │                         │                    │
     │  POST /notify/live_download           │     spawn pipe stderr      │                         │                    │
     │  (Chrome 扩展)                        │                            │                         │                    │
     │ ────────────────────────────────────>│───────────────────────────>│                         │                    │
     │                                       │   stderr tee ──→ log       │    持续写入 .part        │                    │
     │                                       │                            │<────────────────────────│                    │
     │                                       │                            │                         │                    │
     │  pollingManager                       │                            │                         │                    │
     │  (轮询检测到开播 → 自动调用)          │                            │                         │                    │
     │ ────────────────────────────────────>│                            │                         │                    │
     │                                       │                            │                         │                    │
     │                                       │   ─── 看门狗 (每 30s) ─── │                         │                    │
     │                               │   ① mtime 僵死检查         │                         │                    │
     │                               │   ② 同步 fs 扫描分片       │                         │                    │
     │                               │   ③ 碎片文件清理           │                         │                    │
     │                               │                            │                         │                    │
     │                               │   进程退出 (stop/崩溃/断流)│                         │                    │
     │                               │<───────────────────────────│                         │                    │
     │                               │   close handler            │                         │                    │
     │                               │   (exitCode 安全兜底)      │                         │                    │
     │                               │                            │                         │                    │
     │                               │   FLV分片入队 ─────────────────────────────────────>│                    │
     │                               │   findAndAutoUpload()       ─────────────────────────────────────────────>│
     │                               │                            │   异步转码 (并发3)      │   biliup upload    │
```

### 弹幕数据流（Chrome 扩展 → 后端）

Chrome 扩展在快手与小红书直播间页面注入 `inject.js` 拦截弹幕（快手采用 WebSocket protobuf/JSON 双模式；小红书采用 RWP WebSocket `t=4` SYNC 帧 Base64 解码 + DOM `MutationObserver` 评论区虚拟列表双保险去重模式），经 `content.js` 转发给 `background.js`，批量推送到后端 `POST /api/danmaku/batch`。**扩展侧弹幕发送与后端录制状态联动**：仅在录制中时才推送弹幕数据，未录制时事件保留在内存缓冲区（上限 5000 条）。此外，针对开启了房间级 `rooms.extension_danmaku_enabled = true` 的快手/小红书直播间，服务端在录制期间通过 `GET /api/notify/status?active=true` 下发活跃任务，驱动 Chrome 扩展自动在后台打开对应直播间标签页采集弹幕，并在录制结束或开关关闭后自动关闭后台标签页。

```text
[Chrome Extension]                                                    [Server]
     │                                                                    │
     │  inject.js hook WebSocket → 弹幕事件                               │
     │  ──────────────────────────>│ content.js (5s 缓冲)                 │
     │                              │                                     │
     │  danmakuReady                │ background.js                       │
     │  (会话创建, isSending=false) │                                     │
     │                              │                                     │
     │  GET /api/notify/status      │  检查录制状态 (立即 + 每10s)        │
     │  ──────────────────────────────────────────────────────────────────>│
     │                              │  ◄── recording ──                   │
     │                              │  isSending=true                     │
     │                              │                                     │
     │  POST /api/danmaku/batch     │  每 5s flush（仅 isSending=true）   │
     │  ──────────────────────────────────────────────────────────────────>│
     │                              │                                     │  DanmakuRecorder
     │                              │                                     │  → VIDEO_DOWNLOAD_DIR/danmaku/[sessionId].jsonl
     │  录制结束 → flush → 停止发送 │                                     │
```

### 弹幕服务端处理流程

弹幕压制（ASS 生成 + 硬字幕烧录）已于 v1.7.0 迁出至独立的 [danmaku-tool](https://github.com/scriptsmay/danmaku-tool) 项目。本服务只负责**弹幕采集与查询**，录制结束后不再做任何字幕生成。

```text
录制会话结束
    │
    ▼
_handleDanmakuFinish()
    │
    ├── DanmakuRecorder.stopCapture()   停止采集，返回 captureId / eventCount（累计总数）
    └── 更新 danmaku_capture_records     status → completed，写入 ended_at / event_count

续播（同一 session 再次 startCapture）
    │
    └── 复用同 session_id + raw_path 的既有记录：status → recording、ended_at 清空，
        eventCount 继承既有值，ts_ms 基准锚定 recording_sessions.started_at 初始值

弹幕数据的后续消费
    │
    ├── GET /api/danmaku/search              搜索 JSONL 内容
    ├── GET /api/sessions/:id/danmaku-page   会话弹幕详情
    ├── GET /api/danmaku/sessions/:id/raw    下载原始 JSONL
    ├── AI 弹幕分析（v1.13.0）                  统计高光 + LLM 总结 → HTML/JSON 报告
    └── danmaku-tool（外部项目）              批量压制，直接读取 JSONL 路径
```

**目录结构**：

```text
VIDEO_DOWNLOAD_DIR/
  ├── danmaku/                          ← 弹幕数据集中目录（v1.8.0）
  │   └── [sessionId].jsonl             ← 弹幕原始数据（JSONL，扁平命名）
  └── [sessionId]/
      └── *.mp4 / *.ts                  ← 录制分段（纯净）
```

**关键设计决策**：

- 弹幕采集与录制流程完全解耦，录制模块只负责「采集 + 落 JSONL」
- 新录制目录结构为 `VIDEO_DOWNLOAD_DIR/[sessionId]/`；历史的 `VIDEO_DOWNLOAD_DIR/[roomId]/[sessionId]/` 不迁移，继续通过 `recording_sessions.output_dir` 兼容读取
- 弹幕 JSONL 集中扁平存放于 `VIDEO_DOWNLOAD_DIR/danmaku/[sessionId].jsonl`（v1.8.0）；路径由 `server/lib/utils/tool.js` 的 `getDanmakuJsonlPath(sessionId)` 唯一推导，读取与写入均走该函数，不再兼容会话子目录旧路径（历史数据由 `scripts/migrate-danmaku-paths.js` 一次性迁移）
- **danmaku-tool 的批量压制直接依赖上述 JSONL 路径**，本服务变更弹幕路径时必须同步改造 danmaku-tool
- 已于 v1.8.0 DROP：`danmaku_burn_records`、`danmaku_free_burn_records` 表与 `recording_files.danmaku_ass_path`、`danmaku_capture_records.ass_path` 列；废弃环境变量 `DANMAKU_OUTPUT_DIR` 一并移除。`DANMAKU_ARCHIVE_DIR` 未废弃 —— 仍在生产挂载（`/data/danmaku_archive`），file-manage 以 `file_type=danmaku_archive` 索引归档文件并标记不可自动清理

### AI 弹幕分析（v1.13.0）

对快手会话做「确定性统计高光 + LLM 语义总结」，算法为离线批量回算脚本 analyze.py 的逐分支移植（回归口径以 golden 单测锁死）。

```text
下播（watchdog checkSessionAnalysis，双开关门控）      手动 POST /api/danmaku-analysis/:sessionId
    │  只入队不等待，NOT EXISTS 排重                        │
    └──────────────┬────────────────────────────────────────┘
                   ▼
      DanmakuAnalysisService.requestAnalysis()   进程内 Promise 池（并发 2）+ _inFlight 防重入
                   ▼
      analyzeSession()  读 danmaku/{sid}.jsonl
        ├── 统计层  三层降级阈值（mean×2.5 → mean×1.5 → 绝对峰值）+ 不足 5 段按加权补足
        │           （score=区间均值加权；系统事件双分支剔除；统计口径与加权检测口径分离）
        ├── LLM 层  llm-client.completeWithFallback()：每模型普通+strict 两试、
        │           每试 3 次 HTTP 线性退避、temperature 拒收自愈、回退链；
        │           缺 key/全链失败 → 纯统计报告照出（llm_ok=false）
        └── 产物    danmaku_analysis/{sid}.html（自包含，零 JS 零外链）+ {sid}.json → 落 danmaku_analysis_records
                   ▼
      notify danmaku_analysis_complete（ai_analysis_notify_enabled + 房间通知开关）
```

**关键设计决策**：

- **API Key 页面配置优先**：base_url/model 走 settings 表；Key 由设置页双状态输入框单项 PUT 写入 `ai_analysis_api_key`（AES-256-GCM 密文，模块 `server/lib/utils/secret-crypto.js`，主密钥 `SECRET_ENCRYPTION_KEY` 必填 64 位 hex）；GET 只返回脱敏串、留空 PUT 表示不修改、全量 PUT 跳过该键；运行时读取顺序为「页面解密值 > 环境变量 `AI_ANALYSIS_API_KEY` > 空」，解密失败跳过 LLM；Key 明文绝不落库/落日志/进 API 响应。注意：生产环境遗留的 `AI_ANALYSIS_API_BASE` / `AI_ANALYSIS_MODEL` 环境变量代码不读取（base/model 实际来自 settings 表），可在下次调整 env 时清理
- 报告读取端点由数字 sessionId 经 `getDanmakuAnalysisHtmlPath()` 唯一推导，不信任库内 `report_path` 列（对齐路径唯一推导惯例）
- **报告排版**：`danmaku_analysis/{sid}.html` 为自包含静态 HTML（零 JS 零外链），采用人话化排版（整场总结与氛围标签、四项概览卡、高光时间轴、表情与刷屏词独立分桶、原生 details 折叠专家指标与密度曲线），结合 LLM 语义标签（氛围/昵称/关心的事）展现
- 轻量原则：不引入 Redis 队列/chokidar，进程内 Promise 池即可；watchdog 崩溃遗留的 `running` 僵尸行只会永久挡住该场自动重算，人工 force 可解
- 历史批量产出经 `scripts/import-danmaku-analysis.js`（默认 dry-run，`--apply` 落库）导入后，watchdog 经表排重天然不重算

## 1. 会话生命周期

**会话的文件列表以 `recording_files` 表为唯一数据源**。`recordings` 表已废弃，数据已迁移到 `recording_files` 表。

> **录制进行中的列表滞后**：分段行由 ffmpeg 的 `segment` 事件触发 INSERT，watchdog 的
> `scanActiveSegments()` 另有 20 秒 mtime 稳定期兜底，正在写入的分段因此可能尚未入表；
> `finishSession()` 结束时增量补录并校准 `total_segments` 后，表与磁盘才完全一致。
> 前端「会话详情 / 录制文件」页在会话 `status = recording` 时会提示这一点，不应把
> 列表条数当作磁盘实时文件数。

```text
                      ┌── 新录制请求 ──────────────────┐
                      │                                │
                      ▼                                │
              ┌──────────────┐                         │
              │  Session     │   在 delay 窗口内        │
              │  (recording) │◄────────────────────────┘
              │              │
              │  看门狗实时   │── 每 30s ──→ scanActiveSegments()
              │  追踪分片     │             写入 recording_files
              │              │
              │  GET /api    │── 会话详情直接查询 recording_files
              │  /sessions   │
              └──────┬───────┘
                     │
        ┌────────────┼────────────┐
        ▼            ▼            ▼
   completed    interrupted    recording
   (正常结束)   (异常中断)    (进行中)
```

### 状态定义

| 状态          | 含义     | 触发条件                                                                                     |
| ------------- | -------- | -------------------------------------------------------------------------------------------- |
| `recording`   | 录制中   | POST /notify/live_download 成功                                                              |
| `completed`   | 正常完成 | close handler 判定为正常退出（exit code 0 / SIGTERM / 人工停止，含停止超时后的兜底 SIGKILL） |
| `interrupted` | 异常中断 | close handler 判定为非预期退出（非零退出码、外部 SIGKILL、崩溃等）/ 看门狗清理               |

> 退出判定由 `server/lib/utils/exit-status.js` 的 `isUnexpectedExit({ code, signal, isManualStop })` 统一完成。
>
> **主动停止链路**（均写入 `_manualStopped = true`，close 回调按 `completed` 处理）：
>
> - `RoomService.stopRecording()` / `deleteRoom()`：经 `live-processes` 登记表命中进程后调用
>   `RecordingManager.stopRecordingProcess()`（SIGTERM → 10s → SIGKILL）；未登记（如服务重启后的
>   残留 PID）时回退为直接 SIGTERM。
> - `watchdog.checkStaleRecordings()`：判定僵死后同样先打标记再优雅停止。看门狗是**有意终止**，
>   不是平台侧异常断开，因此不开启续播等待窗口。
>
> 非预期退出时，`finishSession()` 把有效文件写为 `interrupted` 并**跳过即时转码**；
> `finalizeInterruptedSessions()` 在 `delay` 窗口超时后于同一事务将会话与其 `interrupted` 文件
> 一并切为 `completed`，随后由看门狗轮次进入转码、HLS 与自动投稿流程。若窗口内续播，
> `checkReuseSession()` 将会话改回 `recording`，最终正常结束时按完成路径入队。
>
> **单一写者**：会话/文件状态与转码入队只在 close 回调（`finishSession`）收敛。
> `checkStaleRecordings` 仅负责停进程与房间复位；只有在进程已不存在、close 回调不会再执行时，
> 才兜底把会话与文件置为 `interrupted`。这保证 `recording`（或 `interrupted`）会话下的文件
> 不会在 delay 窗口内被标记 `completed` 或进入转码。
>
> **终态必达**：`finishSession` 在 `finally` 中兜底（`_ensureSessionTerminal`），会话不会因中途异常
> 永久停留在 `recording`；兜底同时把该会话遗留的 `recording` 文件收敛到同一终态（`completed`
> 立即入队转码，`interrupted` 等待 delay 窗口），否则这些文件既不满足 `checkSessionTranscode`
> 的 `rf.status='completed'`，也不会被只扫 `interrupted` 文件的 `finalizeInterruptedSessions()` 接管。
> `watchdog.reapOrphanedRecordingSessions()` 每个扫描周期回收「房间已非 recording、会话仍 recording」
> 的悬挂行（置 `interrupted`，随后走延迟完成），避免同房间自动投稿的
> `NOT EXISTS (rs2.status='recording')` 守卫被永久占位。
>
> **reaper 的 paused 例外**：判定谓词是 `r.status NOT IN ('recording', 'paused')`。`paused` 只表示
> `SIGSTOP`、会话仍是 `recording` 且 FFmpeg 仍持有文件；把它当作「已停止」会在一个看门狗周期后
> 误收口活跃会话并转码仍在写入的文件。会话侧的自动投稿守卫仍按 `rs2.status='recording'` 生效，
> 暂停期间同样正确阻断投稿。

### 延迟续播

- 读取 `settings.delay`（默认 60 秒）
- 新录制请求时查询最近一次会话 `ended_at > NOW() - delay`
- 匹配 `status IN ('completed', 'interrupted')`
- 复用会话 ID，不清 zero totals，close handler 累加
- **注意**：续播不 append 到旧文件。FLV/MP4 容器无文件级 append 机制，每次启动录制均使用文件名模板生成新文件。
- **增量补录**：`finishSession()` 结束时始终扫描 `output_dir`，只 INSERT 尚未在 `recording_files`
  中登记的视频文件（不再以 `recording_files.length === 0` 为前置条件），因此续播产生的新文件
  不会在会话结束时漏记。
- **弹幕时间轴**：同一 `session_id` + `raw_path` 只保留一条 `danmaku_capture_records`
  （续播复用并继承 `event_count`），`ts_ms` 基准固定为 `recording_sessions.started_at`
  的初始值，跨续播保持单调递增。
- **弹幕 start/stop 串行**：`DanmakuRecorder` 对每个 `roomUrl` 维护串行队列，
  `stopCapture(roomUrl, { sessionId })` 先按**录制会话 ID**校验活跃采集记录身份（不是采集记录
  主键 `captureId`——两者取值不同），不匹配（房间已被新会话接管）时不做任何写入，避免旧 stop
  关闭新 fd / 用旧计数覆盖复用记录 / 驱逐新会话。
- **并发收敛**：`finishSession` 的终态写入使用 `UPDATE ... WHERE status='recording' RETURNING status`，
  转码入队推迟到状态落库之后；若写入落空（reaper 抢先置 `interrupted`），本次把已写过的文件
  对齐回 `interrupted` 并放弃入队。最终效果是「会话状态 = 文件状态 = 是否转码」三者一致。

---

## 2. 文件追踪

### 文件路径结构

录制文件采用层级目录结构存储：

```text
VIDEO_DOWNLOAD_DIR/
├── danmaku/                     # 弹幕 JSONL 集中目录（v1.8.0，扫描时跳过）
│   └── [sessionId].jsonl        # 弹幕原始数据（扁平命名）
├── [sessionId]/                 # 会话ID目录（新结构）
│   ├── {room_name}_{datetime}.ts      # 非分段录制
│   └── {room_name}_%Y%m%d_%H%M%S.ts  # 分段录制
```

历史录制可能仍位于 `VIDEO_DOWNLOAD_DIR/[roomId]/[sessionId]/`。代码不得再从 `room_id` 推导历史路径，应始终以 `recording_sessions.output_dir` 和 `recording_files.file_path` 为准。

- 录制输出固定为 TS 格式(经 ffmpeg 录制)，容错性更强
- 转码后输出 MP4 格式(通过 TranscodeQueue 异步处理)
- 续播时（非分段 + delay 内）复用上一次的 outputFilePattern

**优势**：

- 避免文件名冲突：每个会话有独立的目录
- 目录更浅：会话 ID 全局唯一，去掉 roomId 层不会引入覆盖风险
- 便于管理：文件管理、投稿、弹幕数据都直接围绕 session 组织
- 扫描效率提升：看门狗可以只扫描特定会话目录
- 投稿简化：直接从会话目录获取文件

### recording_files 表状态流转

**`started_at` 口径**：分段录制启用 `-strftime 1` 后，文件名含该分段打开时刻的
`YYYYMMDD_HHmmss`。所有写入路径（`recordSegment()` 事件登记、`watchdog`
`scanActiveSegments()` 补登记、`finishSession()` 增量补录、`scanRecordingFiles()`
孤儿关联）统一经 `parseSegmentStartFromFilename()` 从文件名解析 `started_at`；
无时间戳的固定文件名（不分段录制、自定义模板）回退到会话 `started_at`。
不要用 `NOW()` 或「发现文件的时刻」作为分段起点，否则时间轴会整体右移。

```text
                 ┌──────────────┐
     未跟踪      │  (无记录)    │
     磁盘扫描    └──────┬───────┘
         发现新文件      │ 活跃录制目录？
          │         ┌───┴───┐
          │  是     │  否   │
          │         │       │
          ▼         ▼       ▼
    (跳过, wait   orphaned  ──→ close handler 或
      close handler)             启动清理时追踪
```

### HLS 生命周期与保留期清理

HLS 使用独立于原始录制文件 `status` 的 `recording_files.hls_status`：

```text
pending -> generating -> ready -> deleting -> expired / deleted
                         -> missing
generating -> failed
```

- 看门狗仅为 `pending` 自动生成；播放列表意外缺失时标记 `missing`，不自动重建。
- 手动生成可将 `expired`、`deleted`、`missing`、`failed` 恢复为 `ready`。
- **HEVC 输入切片时转 H.264**：生成前用 `ffprobe` 探测输入视频编码，HEVC/H.265 走 `libx264 -preset veryfast -crf 23` + `aac` 重编码，其余编码保持 `-c copy`。否则 HEVC 会被无损 copy 进 ts 分片，浏览器 hls.js 无法解码导致播放黑屏。探测失败回退 copy。
- `HLSCleanupService` 在启动 5 分钟后首次运行，之后每 24 小时读取一次
  `hls_cleanup_days`；`0` 表示禁用，且不受 `file_cleanup_enabled` 控制。
- 用户删除和保留期删除使用同一服务：advisory lock → `deleting` → 递归统计大小 →
  删除目录 → 事务同步 `recording_files`、`managed_files` 和审计日志。
- 每个录制分段的 HLS 目录独立索引，`managed_files.source_id` 精确指向
  `recording_files.id`，同一会话可对应多条 HLS 记录。

### 文件自动清理与空目录回收

- `FileCleanupScheduler` 每日扫描文件索引并执行可安全删除文件的保留期规则。
- `file_cleanup_empty_dirs_enabled` 是独立开关；开启后同一调度周期自底向上扫描
  `VIDEO_DOWNLOAD_DIR` 和 `REPLAY_WORK_DIR`，只用非递归 `rmdir` 回收空目录，不会连带开启视频文件删除。
- 清理服务保护录制中的会话、HLS 生命周期目录和非终态回放工作目录；符号链接、根目录、
  非空目录和竞争写入目录均跳过。成功、跳过和失败结果写入 `file_delete_audit_logs`。
- 文件管理删除单个文件成功后会尝试回收其父目录；回收失败不回滚文件删除。

### 分片追踪时序

```text
FFmpeg 写入分段文件(.flv)
        │
        │  分段边界(segment)
        │  直接输出 .flv
        │
        ▼
  [1] scanActiveSegments (看门狗 30s 周期)
      → 发现新 .flv，写入 recording_files (completed)
      → 更新 session total_segments + 1

  [2] close handler (进程退出时)
      → 扫描目录
      → 跳过已在 recording_files 中的文件
      → 处理剩余未追踪文件
      → FLV文件逐个入队 TranscodeQueue
      → 更新 session 状态

  [3] TranscodeQueue (异步转码)
      → 从 Redis 队列取出任务(并发3)
      → ffmpeg -i input.flv -c copy output.mp4
      → 更新 recording_files 表路径
      → 删除原 FLV 文件(如果配置了 transcode_delete_originals=true)
```

**注意**：FFmpeg 在收到 SIGTERM 时会正常关闭分段文件。rooms.js stop 处理和启动清理包含 `.part` 文件的兜底重命名。

### 文件扫描 (scanRecordingFiles)

- 支持强制扫描和冷却（5 分钟冷却）
- 遍历 VIDEO_DOWNLOAD_DIR，匹配 `\\.(mp4|flv|ts|mkv|avi|mov)$`
- 跳过活跃录制房间（`status = 'recording'`）的输出目录下的文件
- 未追踪文件 → `orphaned`
- DB 有但磁盘无 → `missing`

---

## 3. 下载引擎

### FFmpegDownloader (唯一引擎)

- spawn `ffmpeg` 子进程，`stdio: ['ignore', 'ignore', 'pipe']`, `detached: false`
- 参数：`-c copy -fflags +genpts+igndts+discardcorrupt -reconnect ...`
- 分段模式：`-f segment -segment_time N -segment_format mpegts`
- 扩展名：`.ts` (录制输出，容错性更强) → `.mp4` (转码后)
- 停止信号：SIGTERM → 进程正常退出 → close handler
- stderr pipe → 上层 tee 到日志文件
- 支持网络重连：标准无限流（FLV）使用 `-reconnect 1 -reconnect_at_eof 1 -reconnect_streamed 1`；HLS（`.m3u8`）使用 `-reconnect 1 -reconnect_streamed 1`（不传 `-reconnect_at_eof 1`，避免有限长度的 m3u8 播放列表在正常 EOF 处触发 26s 重连等待导致首个 ts 分片过期）
- 用户代理伪装：通过 `server/lib/core/config/userAgents.js` 配置化，避免被 CDN 403 拦截
- 协议白名单：`-protocol_whitelist rtmp,crypto,file,http,https,tcp,tls,udp,rtp,httpproxy`
- **流类型自动检测**：支持 FLV 和 HLS/m3u8 两种流格式
  - URL 特征检测（`.m3u8`、`.flv`、`/hls/`、`/flv/` 路径）
  - HTTP 头检测（Content-Type + 响应体 `#EXTM3U` 标记）
  - `detectStreamType(url)` 异步方法供外部预检
  - `buildArgs()` 根据 `streamType` 选项选择参数策略
- **HLS 专用参数**：更长超时（60s）、`-live_start_index -1`、`-avoid_negative_ts make_zero`、协议白名单含 `hls`、禁用 `-reconnect_at_eof`

---

## 4. 流式转码架构

### TranscodeQueue (`server/lib/core/TranscodeQueue.js`)

**设计理念**: 将集中式转码改为异步队列处理,结合边下边转码,最大化分散CPU压力,提升用户体验。

**工作流程**:

```text
[FFmpeg 录制中]                          [转码流程]
     │                                      │
     │  新分段打开 (stderr 日志)             │
     │  [segment @ ...] Opening 'x.flv'     │
     │─────────────────────────────────────>│
     │                                      │
     │  当前正在写入 segment 2.flv          │
     │  (上一个 segment 1.flv 已完成)      │
     │                                      │
     │  ───────────────────────────────────>│  segment 1.flv 入队
     │                                      │  TranscodeQueue.processQueue()
     │  segment 3.flv 打开...               │  ├─ 检查并发数
     │─────────────────────────────────────>│  ├─ 取出任务
     │                                      │  ├─ ffmpeg -i 1.flv -c copy 1.mp4
     │                                      │  ├─ 更新 DB 路径
     │  ... 继续录制...                    │  └─ 删除原文件
     │                                      │
     │  录制结束                            │
     │─────────────────────────────────────>│  最后一个分段入队
     │  finishSession 兜底                  │
```

**关键特性**:

- **边下边转码**: 监听 FFmpeg stderr 日志,新分段打开时入队上一个已完成的分段,避免对正在写入文件的错误处理
- **Redis队列**: 使用 `transcode_queue` List存储任务,支持服务重启后恢复
- **并发控制**: 通过 `transcode_concurrency` 设置(默认3),使用Redis计数器 `transcode_processing_count` 跟踪
- **异步处理**: 在主进程内非阻塞执行,不阻塞录制和API响应
- **智能去重**: `finishSession` 中会跳过已通过边下边转码处理过的文件,避免重复入队
- **双重保障**: 边下边转码为主,`finishSession` 批量处理为兜底,确保无遗漏
- **错误容忍**: 单个分片转码失败不影响其他分片
- **HEVC 重编码**: 转码前用 `ffprobe` 探测首个视频流编码，HEVC/H.265 输入自动重编码为 H.264（`libx264 -preset veryfast -crf 23` + `aac`），保证浏览器可播、B 站可投稿；其余编码保持 `-c copy` 无损重封装。可用 `transcode_hevc_to_h264=false` 关闭回退到 copy。重编码是 CPU 密集操作，超时上限（6 小时）远大于 copy 转码（120 秒）。生产镜像内置 `mwader/static-ffmpeg:9.0.2`（支持 FLV `0x0c` HEVC 解复用），同时保留录制前 `probeVideoTrack` 防御性预检与备份流降级兜底，兼容旧版 FFmpeg（如 7.1.x）环境。

**配置项**:

| 设置项                       | 默认值 | 说明                                                  |
| ---------------------------- | ------ | ----------------------------------------------------- |
| `auto_transcode`             | `true` | 是否启用自动转码                                      |
| `transcode_concurrency`      | `3`    | 转码并发数                                            |
| `transcode_delete_originals` | `true` | 转码后是否删除原文件                                  |
| `transcode_hevc_to_h264`     | `true` | HEVC 输入是否重编码为 H.264（浏览器可播、B 站可投稿） |

**监控API** (可选扩展):

```javascript
// 获取队列长度
await transcodeQueue.getQueueLength();

// 获取当前处理中任务数
await transcodeQueue.getCurrentProcessingCount();
```

**收益对比**:

| 指标          | 旧方案(集中转码)      | 新方案(边下边转码)     |
| ------------- | --------------------- | ---------------------- |
| 4小时直播转码 | 8-20分钟(集中处理)    | 录制期间并行完成       |
| CPU峰值       | 高(一次性转码240分片) | 低(并发3,持续均衡处理) |
| 用户体验      | 录制结束后需等待      | 立即可操作已完成分段   |
| 失败影响      | 一个失败整体失败      | 单个失败不影响其他     |

**日志输出**:

- `[分段录制] 检测到新分段: ...` - 新分段文件打开
- `[边下边转码] 入队: ... → ...` - 已完成的分段入队转码
- `[finishSession] 入队转码: ... → ...` - 最后一个分段入队

---

## 5. 看门狗 (`server/lib/core/watchdog.js`)

看门狗是独立模块，单实例运行。职责边界如下：

### 运行周期

- `watchdog.start()` → 100ms 后首次执行 → 之后每 `watchdog_interval`（默认 30s）循环
- 最少 10 秒，防止设置错误
- 同一时间只有 1 个定时器在跑（模块级 `watchdogTimer` 变量控制）

### 属于看门狗（`server/lib/core/watchdog.js`）

| 函数                      | 触发        | 职责                                                                                                           |
| ------------------------- | ----------- | -------------------------------------------------------------------------------------------------------------- |
| `checkStaleRecordings()`  | 每周期      | 检查进程是否存活 + mtime 文件僵死检查，清理死录制                                                              |
| `scanActiveSegments()`    | 每周期      | 追踪已完成的分段（mtime 稳定 2 分钟以上才标记 `completed`）                                                    |
| `cleanupFragmentFiles()`  | 每周期      | 同步 fs 遍历下载目录，删除小于阈值的碎片文件                                                                   |
| `syncMissingFiles()`      | 每周期      | 检测 DB 中有但磁盘已删除的文件 → 标记 `missing`                                                                |
| `scanPendingAutoUpload()` | 每周期      | 已完成且转码就绪的会话，按直播间模板尝试自动投稿（见 `UploadService`）                                         |
| `checkSessionAnalysis()`  | 每周期      | 近 7 天已完成快手会话且无分析记录的，入队 AI 弹幕分析（双开关门控，只入队不等待，见 `DanmakuAnalysisService`） |
| `runFileScan()`           | 启动 + 手动 | 调用 `scanRecordingFiles()` 扫描下载目录，标记孤文件 / 缺失文件                                                |

### 不属于看门狗（但在 `server/app.js` 启动时通过 `lifecycle.js` 运行）

| 函数                       | 所在文件                             | 触发       | 职责                                                            |
| -------------------------- | ------------------------------------ | ---------- | --------------------------------------------------------------- |
| `cleanupStaleRecordings()` | `server/lib/core/lifecycle.js`       | 启动       | 重命名 `.part`、追踪遗留文件、尝试恢复会话                      |
| `cleanupStaleUploads()`    | `server/services/RecorderService.js` | 启动       | 把进程重启遗留的孤儿 `uploading` 投稿标为 `failed`              |
| `resumePending()`          | `server/services/SeasonService.js`   | 启动       | 非阻塞续跑重启遗留的 `pending` 合集任务，超龄/耗尽者判 `failed` |
| `cleanupStaleRedis()`      | `server/lib/core/lifecycle.js`       | 启动       | 清理 Redis 过期 `active_task:*`                                 |
| `scanRecordingFiles()`     | `server/lib/scan-files.js`           | 启动 / API | 同步 fs 遍历下载目录，`watchdog.runFileScan()` 和 API 共用      |

### 周期性执行链

```text
watchdog.start()
  └─ setTimeout(runWatchdog, 100)
       ├─ checkStaleRecordings()    ← mtime 僵死检查
       ├─ scanActiveSegments()      ← 追踪已完成分段（含 2 分钟稳定期）
       ├─ cleanupFragmentFiles()    ← 同步 fs 清理
       ├─ syncMissingFiles()        ← 检测被删除文件
       ├─ scanPendingAutoUpload()  ← 转码完成后自动投稿
       ├─ checkSessionAnalysis()   ← 下播后自动入队 AI 弹幕分析
       └─ setTimeout(runWatchdog, interval)  ← 下次周期
```

### 启动时执行链（非周期）

```text
server/app.js
  └─ bootstrap()
       ├─ migrate()                      ← DB 迁移（死锁自动重试 3 次）
       ├─ cleanupStaleRedis()             ← 清理 Redis 过期 active_task
       ├─ cleanupStaleRecordings()        ← 重命名 .part、恢复会话
       ├─ RecorderService.cleanupStaleUploads() ← 孤儿 uploading 投稿 → failed
       ├─ SeasonService.resumePending()         ← 重启续跑 pending 合集任务（超龄 → failed）
       ├─ transcodeQueue.init()           ← 初始化转码队列(加载并发配置)
       ├─ watchdog.start()                ← 启动看门狗
       └─ pollingManager.start()          ← 启动轮询管理器(加载 polling_enabled 房间)
```

### checkStaleRecordings()

1. **进程存活检查**：`process.kill(pid, 0)`
2. **文件僵死检查**：
   - 分段模式：取输出目录下所有 `.mp4`/`.flv`/`.part` 文件的最新 mtime
   - 非分段模式：取 `output_path` 的 mtime
   - 超过 `watchdog_timeout`（默认 60 秒）无变更 → 僵死
3. **清理条件**：进程死亡 或 文件僵死
4. **清理动作**：
   - 杀死进程（SIGTERM → 5s → SIGKILL）
   - 房间设为 idle，清理 Redis room/active_task cache
   - 会话标为 interrupted，recording_files 标为 interrupted

### scanActiveSegments()

- 同步 `fs.readdirSync` + `fs.statSync` 扫描所有活跃录制房间的输出目录
- 发现未追踪的 `.flv`/`.mp4` → 写入 recording_files + 更新 session 合计
- **mtime 稳定期**：文件最近 2 分钟内有修改则跳过（防止标记还在写入的当前分段）
- 小于 `filtering_threshold` 的碎片跳过不追踪

### cleanupFragmentFiles()

- 同步 `fs.readdirSync` + `fs.statSync` 扫描整个 `VIDEO_DOWNLOAD_DIR`
- 找到小于 `filtering_threshold` 的 `.flv`/`.mp4` 文件
- 跳过创建不足 2 分钟的新文件（防止误删刚完成的分片），跳过刚由 `.part` 重命名而来的文件
- 删除磁盘文件 + 关联的 `recording_files` 记录
- 更新 session 合计

### syncMissingFiles()

- 查询 `recording_files` 中所有非 `missing`/`deleted` 状态的记录
- 逐个检查磁盘文件是否存在
- 不存在的文件更新为 `status = 'missing'`
- 配合 `cleanupFragmentFiles` 和手动删除文件后自动标记

---

## 6. 直播轮询（Polling）

`server/lib/core/polling/`

策略模式实现的多平台开播检测与自动录制系统。

### 架构

```text
PollingManager (单例)
├── CHECKERS 注册表
│   ├── huya        → HuyaChecker        (mp.huya.com/cache.php)
│   ├── bilibili    → BilibiliChecker    (api.live.bilibili.com)
│   ├── douyu       → DouyuChecker       (playweb.douyucdn.cn/hlsH5Preview) [不可用 - 平台流2分钟超时]
│   │                             signers/douyu.js (完整签名 + 单飞机制)
│   │                             signers/douyu-vip.js (VIP房间 JS 签名)
│   ├── douyin      → DouyinChecker      (webcast/room/web/enter + HTML 降级)
│   ├── kuaishou    → KuaishouAPIChecker (live_api/liveroom/livedetail + profile/public)
│   └── xiaohongshu → XiaohongshuChecker (livestream SSR __INITIAL_STATE__ + user/profile SSR)
└── timers 调度表
    └── room:{id} → setInterval(pollRoom, interval)
```

### PlatformChecker 基类

| 方法                              | 说明                                                                             |
| --------------------------------- | -------------------------------------------------------------------------------- |
| `static getPlatformId()`          | 平台标识符，如 `'huya'`                                                          |
| `static canHandleUrl(url)`        | 判断 URL 是否属于本平台                                                          |
| `static fetchJson()`              | 统一 HTTP GET 请求（JSON，含超时、UA、错误处理）                                 |
| `static fetchText()`              | 统一 HTTP GET 请求（Text，用于 HTML 解析）                                       |
| `static normalizeResult()`        | 补齐默认字段，返回统一格式                                                       |
| `static extractLastPathSegment()` | 提取 URL 路径最后一段（房间号）                                                  |
| `async checkStatus()`             | 返回 `{ isLive, recordable, roomName, roomTitle, streamUrl, streamInfo, error }` |

### 统一返回规范

| 字段         | 必填 | 说明                                                       |
| ------------ | ---- | ---------------------------------------------------------- |
| `isLive`     | 是   | 是否开播（主播正在直播）                                   |
| `recordable` | 否   | 是否可录制，默认 `true`；设为 `false` 表示开播但无法获取流 |
| `roomName`   | 否   | 主播名或房间名                                             |
| `roomTitle`  | 否   | 直播标题                                                   |
| `roomCover`  | 否   | 封面地址                                                   |
| `streamUrl`  | 否   | FFmpeg 可录制地址；不可录制时返回 `null`                   |
| `streamInfo` | 否   | 平台、画质、CDN、原始接口字段摘要                          |
| `error`      | 否   | 非致命错误说明（如签名失败、不可录制类型）                 |

### HuyaChecker 实现要点

- 通过虎牙移动 API `mp.huya.com/cache.php` 查询
- 自动解析短房间号（字符串 ID → 数字 ID）
- 流地址构建：`{sFlvUrl}/{streamName}.{sFlvUrlSuffix}?{sFlvAntiCode}`
- **去掉 `-imgplus`**：移动端 anticode 会导致 ffmpeg ~6 秒断连

### BilibiliChecker 实现要点

- 通过 B站 公开 API 查询，无需登录
- API 调用顺序：`room_init` → `Master/info` → `getH5InfoByRoom` → `playUrl`
- 自动处理短房间号映射（通过 `room_init` 返回真实 room_id）
- 流地址优先选择 FLV，无 FLV 时使用 HLS
- 回退到 `getRoomPlayInfo` V2 接口获取更完整的流信息

### DouyuChecker 实现要点

- 通过斗鱼 betard API 查询房间状态，hlsH5Preview API 获取流地址
- **完整签名算法** (`signers/douyu.js`)：从 `getEncryption` 接口获取密钥，MD5 迭代生成签名
- **单飞机制**：密钥缓存（5分钟 TTL）+ 并发请求合并，避免 Thundering Herd
- **VIP 房间支持** (`signers/douyu-vip.js`)：通过 `vm` 模块执行 JS 签名代码（`ub98484234()`）
- **CDN 自动选择**：检测到 scdn 时自动切换到可用 CDN
- **互动游戏检测**：可选启用，通过 interactive API 排除非直播内容
- **画质选择**：支持 `rate` 参数选择画质等级
- **流格式检测**：自动判断 HLS (m3u8) 或 FLV 格式

### KuaishouAPIChecker 实现要点

- HTTP API 直连，不依赖浏览器：`live_api/liveroom/livedetail` 为主，失败时回退 `live_api/profile/public`。
- `POLLING_KUAISHOU_COOKIE` 作为快手直播轮询和回放工具箱共享的访问态 cookie。
- 超时可通过 `KUAISHOU_API_TIMEOUT_MS` 调整（默认 15000）；房间/平台轮询间隔与 backoff 使用系统常量，不暴露为用户配置。
- 房间名为空时回退抓取 `/u/{principalId}` 页面 title，结果缓存到 Redis（TTL 24h）。
- 风控、验证码、`请求过快`、`400002` 均视为未知状态并抛错，不写成 `isLive=false`。
- FLV 选择优先 H.264，缺失时 fallback 到 HEVC/H.265。
- 快手平台级并发固定为 1；跨房间通过 Redis `kuaishou:checker:platform_lock` 和 `kuaishou:checker:platform_last_poll` 串行限速。
- 任一房间触发风控后写入房间 backoff 和平台级 backoff，保留上一轮 Redis 直播状态。

> v1.8.3 起浏览器版 `KuaishouChecker`（Browserless + `__INITIAL_STATE__`）已移除，快手仅保留 API 直连。`RemoteBrowserClient` 仍保留，供回放 m3u8 提取使用。

### XiaohongshuChecker 实现要点

- **纯 HTTP SSR 直连**：无需浏览器、Cookie、`xsec_token` 或 `X-s` 签名，支持 `XIAOHONGSHU_CHECKER_ENABLED=false` 总开关。
- **地址输入与规范化（兼容开播中与未开播添加）**：
  - **开播中分享链接 / 整段分享口令**：支持 `https://www.xiaohongshu.com/livestream/{room_id}`（自动剥离 `/livestream/dynpathXXXX/{room_id}` 中的动态防封段及 `host_id` / `xsec_token` 等临时参数）及 `https://xhslink.com/o/xxx` 短链（含整段小红书分享口令文本）。`POST /api/rooms` 创建时若传入 `xhslink.com` 短链，自动通过 `GET` + `redirect: 'manual'` 解析 302 Location 还原为标准长链入库。
  - **未开播个人主页链接**：支持 `https://www.xiaohongshu.com/user/profile/{user_id}`（含带 `xsec_token` 的 PC 搜索主页链接或主页分享短链）。通过 Node `https.get`（HTTP/1.1 + PC Chrome UA，绕过 Node `fetch` 自动附加 `Sec-Fetch-Mode: cors` 触发的 302 登录拦截）请求个人主页 SSR `window.__INITIAL_STATE__.user.userPageData.basicInfo`，免 Cookie、免 `xsec_token` 提取主播昵称（`nickname`）与头像（`images`）回填直播间名称与封面，返回 `isLive: false, recordable: false`（因小红书每次开播生成全新的 18 位数字 `room_id`，且所有未登录公开主页 SSR 与 API 均不返回在播 `room_id`，个人主页链接仅用于预登记主播信息，无法免登录自动转换为直播间地址）。此类房间**不参与定时轮询**：`POST/PUT /api/rooms` 会将 `polling_enabled` 归一为 `false`，`PollingManager` 在 `loadPollingRooms` / `startRoomPolling` / `reloadRoom` 三处兜底跳过并自愈关闭历史开关，仅保留创建时的一次元信息回填。
- **录制目标 / 直播场次分离（ADR-021）**：`rooms.room_url` 只表示稳定目标，小红书统一存个人主页地址，并以 `host_user_id` 唯一；单场 `room_id` 记录在 `rooms.live_room_id` / `live_url` 与 `recording_sessions.live_room_id` / `live_url`。所有录制入口经 `RoomTargetService.resolve()` 解析：优先 `(platform, host_user_id)`；未携带 `host_user_id`（如扩展手动录制）时先按本场 `live_room_id` 归并到已绑定主播的目标，避免落到历史遗留的单场直播间房间；最后才按规范化 URL 匹配。下播或录制结束清空 `live_*`。运行期（弹幕采集、`/api/notify/status` 返回）使用 `live_url`，持久归属仍使用目标 `room_url`。存量 `/livestream/*` 房间无法反推主播时保留为一次性历史目标，不做猜测性合并；人工确认归属后可用 `scripts/merge-room-targets.js <targetRoomId> <sourceRoomId...> [--dry-run]` 把会话/文件改挂到主页目标并软删来源房间（仅小红书，事务执行）。来源房间仍在录制时脚本会拒绝执行（软删不会停止 ffmpeg），需先停止录制或显式 `--force`。启动迁移会先回填 `host_user_id` 再创建唯一索引，并在回填时跳过同主播的歧义行，避免历史重复数据导致升级失败。
- **直播状态与流地址提取**：
  - 使用 iOS 客户端 UA（`ios/7.830 ...` + `xy-common-params: platform=iOS...`）请求 `https://www.xiaohongshu.com/livestream/{roomId}`，解析 `window.__INITIAL_STATE__.liveStream`。
  - 严格校验 `liveStatus === 'success' && Number(roomInfo.status) === 2 && !roomTitle.includes('回放')`，下播态（`liveStatus === 'end'` / `status === 5`）忽略平台随机推荐的 `nextRoomInfo`，防止误录其他主播。
  - 从 `roomInfo.pullConfig`（JSON 字符串）的 `h264[].master_url` 提取无防盗链的 `xhscdn.com` `.flv` 主流（优先 `live-source-play.xhscdn.com`）与多 CDN 备流（`-bak-tx`、`-hw`、`.m3u8`），`roomInfo.deeplink` 作为兜底。
  - **FLV 封装的 HEVC 预检与两级降级策略**：小红书 HEVC 档位（`pullConfig.h265`，`_hcv540` 等后缀）的流是 FLV 封装 HEVC（视频 codec tag `0x0c`=12）。旧版 ffmpeg（如 7.1.x）的 flv demuxer 不认识，ffprobe 报 `Video codec (c) is not implemented` 且只识别出音频流，录制成品丢失视频轨（v1.14.0 会话 #80 即此问题）；新版 ffmpeg（`mwader/static-ffmpeg:9.0.2`，v1.14.4+ 生产内置）已能识别并解复用 FLV `0x0c` HEVC，但若直接 `-c copy` 录下 HEVC，后续 TS→MP4 转码与 HLS 切片都必须消耗 NAS CPU 进行 `libx264` 软编，而小红书 CDN 的无后缀备份流（`/live/{roomId}.m3u8` 与 `/live/{roomId}.flv`）往往直接提供 CDN 转好的原生 1080p H.264 流。因此 `RecorderService.startRecording` 对 `.flv` 主流调用 `transcoder.probeVideoTrack()` 实行**两级策略**：① 按视频编码判定（`flv-hevc-unrecordable`）或按 stderr 判定（`flv-hevc-not-implemented`）命中后，**优先尝试 `_findRecordableStream()` 降级到备份流**（m3u8 优先，逐个预检挑第一个明确含可直录视频轨的流，优先白嫖 CDN 原生 H.264 免去本地 CPU 软编，v1.14.4 生产会话 #81 实测直接拿到 1080p30 H.264）；② **若无可用降级流**（如快手无备份流，或备份流均探测失败），旧版 ffmpeg（`flv-hevc-not-implemented`，无视频轨）拒绝录制（返回 `Unsupported codec`），新版 ffmpeg 9.0.2（`flv-hevc-unrecordable`，可解复用视频轨）则**兜底继续录制原主流**，再交由后续转码/HLS 链路重编码为 H.264。探测失败一律放行不误伤。备份流来源：`PollingManager` 透传 `checkResult.streamInfo.backupUrls`、`POST /api/notify/live_download` 请求体 `backupUrls`，或服务端 `_deriveBackupUrls()` 按 CDN 规则从主流 URL 去掉 `_hcvXXX` 后缀自动派生同 CDN 节点与主节点的 `.m3u8` 及 H.264 `.flv`。

### 轮询流程

```text
server/app.js
  └─ bootstrap()
       └─ pollingManager.start()
            └─ loadPollingRooms()                       # DB: polling_enabled=true
                 └─ pollRoom(room) × N                   # 仅检查1次，无定时器

server/router/rooms.js (新增/修改房间)
  └─ pollingManager.reloadRoom(roomId)
       └─ startRoomPolling(room)
            ├─ pollRoom(room)                       # 首次立即执行（0~5s jitter）
            │    └─ checkRoom(room)
            │         ├─ PlatformChecker.checkStatus()   # 平台 API
            │         │    └─ KuaishouAPIChecker 使用平台级 Redis 锁串行访问快手 API
            │         ├─ 状态转换检测 (wasLive→isLive)
            │         ├─ Redis SET (TTL=interval×2)      # 瞬时状态缓存
            │         └─ _tryStartRecording()             # 开播触发录制
            └─ setInterval(pollRoom, intervalMs)          # 定时轮询
```

**说明**：

- 启动时只检查1次状态，不设定时器
- 新增或修改房间时由 `reloadRoom()` 控制定时轮询

### 数据存储策略

| 数据                 | 存储                    | 原因           |
| -------------------- | ----------------------- | -------------- |
| 直播状态 / 轮询时间  | Redis，TTL=`interval*2` | 瞬时数据       |
| 快手平台锁 / backoff | Redis，短 TTL           | 风控与并发保护 |
| 房间配置             | DB `rooms` 表           | 持久配置       |
| room_name            | DB，仅在首次为空时填充  | 用户可自定义   |

### 安全机制

- **停止 → 关监听**：`POST /api/rooms/:id/stop` 自动 `monitoring_enabled=false`
- **状态转换判定**：仅 `!wasLive && isLive` 触发录制
- **防重复**：`RecorderService.startRecording()` 有 Redis `active_task` 保护
- **jitter**：0~5s 随机延迟防惊群
- **快手平台级串行**：快手房间不并发检查，并限制跨房间连续 API 请求间隔

### 扩展新平台

1. 继承 `PlatformChecker` 实现三个接口方法
2. 注册到 `PollingManager.CHECKERS`
3. 前端 `detectPlatform()` 添加 URL 规则

---

## 7. 启动清理 (cleanupStaleRecordings)

在 `startup()` 中运行，按顺序：

1. **处理 .part 残留**：遍历脏房间输出目录，重命名 `.part` → `.flv`
2. **追踪遗留文件**：将 untracked 的 `.flv`/`.mp4` 写入 `recording_files`
3. **房间复位**：`status = 'idle'`, `ffmpeg_pid = NULL`, `output_path = ''`
4. **尝试恢复会话**：对 `status='recording'` 的会话调用 `tryResumeSession`（最多 3 次）
5. **标记录制中断**：`recording_files` 中 `status='recording'` 的标为 `interrupted`

---

## 8. 投稿流程

### 触发

- 录制完成自动触发（`findAndAutoUpload`，仅当直播间已配置 `upload_template_id`）
- 手动触发（POST /api/sessions/:id/upload）
- 受 `max_upload_limit` Redis INCR 持久化计数限制（`upload_count:{sessionId}`，24h 过期）

### 自动投稿资格（v1.13.4）

看门狗每周期调用 `UploadService.scanPendingAutoUpload()`，扫描结果仅作为候选，
`executeUpload(row, tmpl, { auto: true })` 在创建 `upload_records` 前会以会话最新状态
重新执行同一套资格校验，防止扫描后重新开播或续播造成提前投稿（此时返回
`{ skipped: true, reason: 'active_session_running' }`，不创建投稿记录）。

资格条件：

- 会话状态 `completed`、未软删、`ended_at` 在最近 7 天内；
- `ended_at < NOW() - INTERVAL '1 second' * 有效冷静期`，其中
  `有效冷静期 = max(delay, auto_upload_grace_seconds)`（默认 180 秒；配置非法时回退 180）；
- 同一 `room_url` 无 `recording` 状态的未删除会话，也没有启动于最近 10 分钟内的
  `pending` 会话（更早的 `pending` 多为 `createSession()` 后推进失败或进程崩溃遗留的
  孤儿行，不再永久封锁该直播间的自动投稿）；
- 对应 `rooms.status` 不为 `recording`；
- 无 `uploading` / `success` 的未删除投稿记录。

时间比较统一在 SQL 侧用 `NOW()` 完成，不将 `TIMESTAMP` 列与 JS `Date` 直接比较。
手动投稿不传 `auto`，不受冷静期限制，保持即时执行。

相关索引：`idx_recording_sessions_auto_upload (status, ended_at)`、
`idx_recording_sessions_room_status (room_url, status)`。

### 模板

- `upload_templates` 表存储投稿参数
- 支持变量替换：`{room_name}` `{date}` `{datetime}` 等
- 投稿后处理：`none` / `backup` / `delete` / `backup_and_delete`
- Docker 部署可仅依赖 volume 持久化录制文件；未配置 `NAS_*` 时，
  `backup` / `backup_and_delete` 会返回 `skipped`，且不会执行本地删除。

### 通知

- 通知通道：飞书 webhook、Gotify、自定义 Webhook（v1.7.0 新增）。
- 未配置通知参数时静默跳过对应通道。
- Gotify 使用 `MESSAGE_GOTIFY_SERVER`、`MESSAGE_GOTIFY_TOKEN`、
  `MESSAGE_GOTIFY_PRIORITY`。
- Webhook 通过前端设置页配置 `webhook_enabled` 和 `webhook_url`，所有通知事件同步 POST JSON。
- 飞书和 Gotify 支持通过 `settings` 表的 `feishu_webhook_enabled`/`gotify_enabled` 开关独立控制。
- 回放队列每个处理步骤完成后发送「直播回放处理完成」通知；通知异常只写入
  `logs/replay_{recordId}.log`，不阻断后续步骤。

### 执行

- API 接口立即返回，上传在后台异步执行（`UploadService._runUpload`）
- 调用 `biliup upload` 子进程
- 输出记录到 `upload_records` 表，状态流转：`uploading` → `success` / `failed`
- 解析 BV 号（正则 `/BV[0-9A-Za-z]{10}/`），关联到投稿记录

---

## 9. 边界情况与容错

| 场景                                 | 处理方式                                               |
| ------------------------------------ | ------------------------------------------------------ |
| 进程收到 SIGTERM 后 Rust Drop 不执行 | rooms.js stop 同步扫描 + 重命名 .part                  |
| 看门狗误杀正在写 .part 的进程        | mtime 检查包含 .part 文件                              |
| 文件扫描发现活跃录制中的文件         | 跳过该目录，由 close handler 追踪                      |
| 录制中途服务器重启                   | startup 清理 + 尝试恢复会话                            |
| 并发录制超过池大小                   | HTTP 429 "Pool full"                                   |
| Redis 残留 active_task               | cleanupStaleRedis 启动时清理                           |
| DB 重复 recording_files              | UNIQUE(file_path) 约束 + ON CONFLICT DO NOTHING        |
| stream URL 失效/过期                 | ffmpeg 重连机制自动处理（reconnect_streamed）          |
| 磁盘空间不足                         | checkDiskSpace() 设 disk:critical，暂停新录制          |
| 上传限流重启丢失                     | Redis INCR 持久化 + 24h 过期                           |
| 轮询检测到开播但 ffmpeg 断连         | 去掉 `-imgplus` 绕过移动端平台检测；reconnect 自动重连 |
| 重启时轮询状态与直播一致无法触发录制 | 启动时从 Redis/DB 加载 last_live_status 做状态对比     |
| 手动停止后被轮询二次触发录制         | stop 自动将 monitoring_enabled 设为 false              |

---

## 10. 回放工具箱

`server/lib/core/replay/` 模块，将快手直播回放的全流程自动化。

### 架构

```text
前端 (Vue 3 SPA)                          后端
─────────────────                         ─────
/replay-toolbox                           server/router/replay.js
  └── /:principalId                       ├── ReplayService (CRUD)
        ├── /records                      ├── KuaishouReplayClient (API)
        ├── /uploads                      ├── m3u8-extractor.js (Playwright)
        ├── /tasks                        ├── video-processor.js (yt-dlp/ffmpeg)
        └── /settings                     ├── ReplayUploadService (biliup)
                                          └── ReplayProcessQueue (Redis)
```

### 处理流水线

```text
[同步] playback/list API → replay_records (pending)
         │
         ▼
[提取] KuaishouReplayClient.extractM3u8()
         ├─ 方案1: HTTP API (playback/detail → playUrlV3)
         └─ 方案2: Playwright 浏览器兜底 (m3u8-extractor.js)
         │
         ▼
[下载] yt-dlp → raw_file_path (.mp4)
         │
         ▼
[切片] mkvmerge --split (优先) / ffmpeg -f segment (降级)
         │
         ▼
[修复] ffmpeg 分辨率统一 (720p)
         │
         ▼
[投稿] ReplayUploadService → biliup → bv_id
         │
         ▼
[完成] status = 'completed'
```

### 状态机

```text
pending → extracted → downloaded → cut → fixed → uploaded → completed
                                       └──────────────────────────────→ failed
```

### m3u8 提取两级降级

1. **HTTP API 优先**：直接调用 `playback/detail` 接口，解析 `playUrlV3` 选择最佳清晰度
2. **Playwright 浏览器兜底**：通过 `RemoteBrowserClient` 打开回放页面，拦截 API 响应或网络 m3u8 流

浏览器方案复用直播轮询的 `REMOTE_BROWSER_WS_ENDPOINT` 配置。

### 下播自动拉取回放（v1.15.0）

`server/lib/core/replay/ReplayAutoTrigger.js` 把「主播下播 → 拉取回放 → 入队流水线」收回本进程，不再依赖外部 hermes / save-huya-play 触发链路。模块内置两条互不干扰的触发路径：

- **下播触发（会话模式）**：`replay_settings.auto_trigger='true'`。按录制会话 `ended_at` 划时间窗，下播后拉本场回放；面向边录边拉的主播（如无言）。
- **定时拉取（cron 模式）**：`replay_settings.auto_trigger_schedule` 配 cron（如 `30 6 * * *`）。到点 `syncRecords(count)` + `enqueuePrincipal(count, skipCompleted)`，把最近 `max_count_per_run` 条未完成的入队；**不需要录制会话**，面向只想要回放一条龙、从不录直播的主播（如句号）。cron 按服务器时区（`TZ=Asia/Shanghai`）分钟粒度判定，同分钟靠 `replay:auto-trigger:scheduled:{principal}:{分钟}` 的 `SET NX` 去重，因此不会被下播模式的 30 分钟扫描周期挡住。

```text
看门狗每 30s 调 ReplayAutoTrigger.scheduledTick()（cron，分钟级）与
ReplayAutoTrigger.scanSessionsInBackground()（下播触发，30 分钟限频），都 fire-and-forget，绝不 await
  └── Redis SET NX 取号（默认 1800s 一轮）
        └── replay_settings(key='auto_trigger', value='true') 的主播
              ├─ 无存活快手房间 / 仍在直播 → 跳过
              ├─ 近 12h 已结束会话（status=completed，ended_at ≤ now-300s）
              ├─ ReplayService.syncRecords({ count: 3 })
              ├─ 按会话时间窗查 replay_records（started_at-15min ~ ended_at+60min，
              │   上界取下一场会话 started_at）
              └─ 窗口内未完成记录逐条 enqueue({ action: 'all' })
```

刻意简化的两处（均经用户拍板）：

- **粒度是主播而不是房间**：回放数据按 `replay_records.principal_id` 存放，principal 由 `extractPrincipalId(room_url)` 从 `live.kuaishou.com/u/{principalId}` 提取，同一主播多房间合并到同一 principal，房间粒度只能退化成 OR 聚合。
- **扫描周期放长（默认 30 分钟）且不设退避状态机**：回放下载没有紧急时间窗，长周期把快手接口调用压到最低；「本场回放有没有生成」由窗口查询是否为空判断、「处理过没有」由 `replay_records.status` 判断，重复扫描天然幂等，因此原计划的 `pending/done/given_up` 状态键与 5/10/20/30 分钟退避全部不需要。

自动入队的状态白名单：`pending` / `extracted` / `downloaded` / `cut` / `fixed` / `upload_started`。`failed` 与 `cancelled` 刻意排除——队列任务结束时会释放 `replay:queued:record:{id}`，把它们纳入自动重试会让永久性失败（如 m3u8 过期）每轮重拉一遍；失败记录仍可在回放工具箱手动重试。

扫描前提：全局 `replay_auto_trigger_enabled=true` 且 `replay_enabled` 不为 `false`；Redis 不可用时 fail-closed 跳过本轮（不取号、不打快手接口）。全局总开关在「全局设置 → 回放设置」页维护（开启后逐个主播配置生效）；主播级开关在「回放工具箱 → 主播 → 配置」页维护（`auto_trigger` 下播触发开 / `auto_trigger_schedule` 定时拉取 cron）。

#### 同步失败告警：连续 2 轮 + 恢复通知

快手 `playback/list` 偶发返回风控页 / 空结构（HTTP 200 但缺 `data.list`），下一轮往往自愈；每轮都推会把这种自愈抖动当成故障打扰人。因此同步失败告警按「连续失败轮数」判定：

- **计数**：`replay:auto-trigger:fail-streak:{principal}` 用 `INCR` 累计，每次失败刷新 24 小时 TTL（超过 24 小时既无失败也无成功则自然过期）。计数按**主播**而不是按模式，会话模式与定时模式共用同一份。
- **告警**：连续失败达 **2 轮**才推送 `replay_auto_trigger_failed`，且仍受原有 6 小时 `replay:auto-trigger:fail-notify:{principal}` `SET NX` 去重——同一段故障持续期间不会重复轰炸。
- **恢复**：任一次同步成功即清零计数（保证「失败 → 成功 → 失败」不会被算成连续两轮）；若清零前计数已达阈值（即已告警过），补推一条 `replay_auto_trigger_recovered`，并**删除 6 小时去重键**——否则恢复后再次失败会被上一段故障留下的键抑制，表现为「重犯却不告警」。会话模式与定时模式可能几乎同时判定成功，恢复通知以「`DEL` 计数键拿到返回值」为原子闸门，两条并发成功只会推一条「已恢复」。
- **Redis 不可用**：退化为 v1.15.0 行为（不计轮数，直接走 6 小时去重），不静默吞掉真实故障。

失败的 `error` 里带「脱敏后的响应结构摘要」（见下一节），所以告警正文也能直接区分风控页 / 限流 / 接口改版。

#### 回放列表响应摘要（脱敏）

`KuaishouReplayClient.fetchLiveList` 的三个失败分支（HTTP 非 2xx / 响应非 JSON / JSON 结构不符）都会：

1. 用 `console.warn` 打一行 `[KuaishouReplay] 回放列表响应异常 principal=...`（生产期由 `logger.js` 的 console 覆写镜像进 `server.log`）；
2. 把同样的摘要拼进返回的 `error`，随 `获取回放列表失败: ...` 抛出，最终进入 `replay-auto-trigger.log` / `server.log` 与告警通知。

摘要包含 HTTP 状态与 `statusText`、`content-type`、`bodyLen`（原始字节长度，风控页只有几百字节、正常列表几万字节，长度本身即判据）、JSON 结构（键名 + 值类型，最多两层，数组只报元素个数，如 `{data:{result:number,list:null}}`）以及截断到 300 字符的 body 前缀。

**脱敏口径（denylist，尽力而为）**：请求头一律不进入摘要（`cookie` / `Authorization` / `kww` 只存在于请求头），body 前缀经 `sanitizeResponseText` 清洗——按 `SENSITIVE_KEY_NAMES` 表（裸键 `cookie`/`token`/`sign`/`auth`…、复合键 `access_token`/`accessToken`/`refreshToken`/`apiKey`…、快手专有 `kww`/`kwfv1`/`hxfalcon`…）把「键名 + 分隔符」后的值替换为 `<redacted>`，键名保留便于定位；键名守卫为前置 `(?<![A-Za-z0-9])` + 后置 `(?![A-Za-z0-9_])`（允许 `__NS_hxfalcon` 这类下划线前缀命中，同时不误伤 `design` / `tokenizer`），另有一遍头风格规则吃 `Authorization: Bearer xxx` / `Cookie: a=b; c=d` 这类含空格写法。属 denylist，「未知键名的密钥」原则上仍可能漏出，因此摘要随错误串还会进入 `replay_records.error_message`（前端回放记录详情直接展示）——**改这里时先确认新增字段名不在敏感表内**。

**传播面**：摘要随 `error` 进入 ① 本模块 warn 日志、② `replay-auto-trigger.log`／`server.log`、③ 飞书／Gotify 告警正文、④ `POST /api/replay/records/sync` 的 400 响应 `message`、⑤ `replay_records.error_message` 与前端回放记录详情。任何新增字段都要按「会被人看到」的标准脱敏。

### 关键设计

- **数据隔离**：`replay_records` / `replay_settings` / `replay_upload_records` 三张独立表，与录制模块仅共享 `upload_templates`
- **目录隔离**：回放产物写入 `REPLAY_WORK_DIR`（默认 `/data/replay`），与录制文件完全分离
- **队列单并发**：`ReplayProcessQueue` 强制最大 1 并发，N100 NAS 磁盘 IO 保护
- **中间态清理**：状态跃迁成功后异步清理上一步临时文件（`cleanup.js`）
- **主播自动发现**：从 `rooms.room_url` 识别快手主播，零配置联动
