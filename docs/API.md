# API 文档

## 基础信息

- 基础地址：`http://<host>:<port>/api`
- 默认端口：`1123`
- 请求格式：`application/json`
- 直播间地址 `room_url` 作为稳定标识使用，服务端会在查询或创建前自动从分享口令文本中提取首个 HTTP(S) 链接，并移除分享跟踪 query string 和 fragment，避免同一地址被识别为新直播间。平台用于识别直播间的参数（如抖音 `web_rid`）会保留；小红书 `xhslink.com` 短链在创建直播间时会自动通过 302 还原为规范化的 `https://www.xiaohongshu.com/livestream/{roomId}` 地址（去除 `?host_id=` / `?xsec_token=` 等临时参数，与浏览器扩展端保持严格一致）。
- **小红书身份归并（v1.14.0 / ADR-021）**：`rooms.room_url` 保存稳定目标（个人主页），当前场次记录在 `live_room_id` / `live_url`。直播间链接若携带 `?host_id={user_id}`，会自动归并到该主播的个人主页房间，不会每场开播新建房间；`room_url` 仍作为会话/文件的外键快照保留。

---

## 健康检查

### GET /api/health

检查应用、PostgreSQL、Redis 是否可用，并返回当前版本。

**响应示例：**

```json
{
  "ok": true,
  "app": true,
  "db": true,
  "redis": true,
  "version": "1.1.0"
}
```

当数据库或 Redis 不可用时返回 HTTP 503，`ok` 为 `false`。

**示例：**

```bash
curl http://127.0.0.1:1123/api/health
```

---

## 登录鉴权

登录鉴权使用单管理员账号和 HttpOnly Cookie session。相关环境变量：

| 环境变量               | 说明                                                               | 默认值       |
| ---------------------- | ------------------------------------------------------------------ | ------------ |
| `AUTH_ENABLED`         | 登录鉴权总开关；设为 `false` 时业务路由免登录                      | `true`       |
| `ADMIN_USERNAME`       | 首次启动自动创建管理员时使用的用户名                               | `admin`      |
| `AUTH_TOKEN_TTL_HOURS` | 登录态有效期，单位小时                                             | `24`         |
| `AUTH_COOKIE_NAME`     | 登录态 Cookie 名称                                                 | `auth_token` |
| `AUTH_COOKIE_SECURE`   | 是否只允许 HTTPS 写入 Cookie                                       | `false`      |
| `LOGIN_RATE_LIMIT`     | 同一 IP 每分钟允许的登录失败次数                                   | `5`          |
| `LOGIN_LOCKOUT_MIN`    | 达到失败次数上限后的锁定时长，单位分钟；锁定期间登录接口会直接拒绝 | `5`          |

### POST /api/auth/login

使用用户名和密码登录。成功后返回当前用户名，并写入 `HttpOnly` Cookie。

**请求体：**

```json
{
  "username": "admin",
  "password": "******"
}
```

### POST /api/auth/logout

退出登录并清理服务端 session。

### GET /api/auth/me

获取当前登录用户信息。

**响应示例：**

```json
{
  "status": "ok",
  "data": {
    "username": "admin"
  }
}
```

### 限流

- 同 IP 5 次失败 / 分钟
- 超过后返回 `429`

## 匿名访问说明

- `/api/health` 仍可匿名访问
- `/hls/*` 仍可匿名播放

---

## 仪表盘

### GET /api/dashboard/status

获取 Dashboard 运维概览数据。接口聚合活跃录制、转码队列、弹幕采集、轮询快照、今日摘要和近期活动，前端 Dashboard 只需调用此接口。

**响应示例：**

```json
{
  "status": "ok",
  "data": {
    "active_recordings": [
      {
        "room_url": "https://www.huya.com/123",
        "room_name": "主播名",
        "pid": 12345,
        "session_id": 51,
        "started_at": "2026-06-10T12:00:00.000Z",
        "downloader": "ffmpeg"
      }
    ],
    "active_count": 1,
    "pool_size": 3,
    "transcode": {
      "queue_length": 2,
      "processing": 1,
      "concurrency": 3
    },
    "danmaku": {
      "active_captures": 1
    },
    "polling": {
      "total_polled": 8,
      "total_rooms": 12,
      "currently_live": 3,
      "platform_breakdown": {
        "huya": { "total": 3, "live": 1 },
        "kuaishou": { "total": 5, "live": 2 }
      }
    },
    "summary": {
      "sessions_today": 6,
      "sessions_today_total_size": 4831838208,
      "interrupted_today": 1,
      "uploads_today": 2,
      "uploads_failed_today": 0,
      "orphaned_files": 0
    },
    "recent_activity": [
      {
        "type": "session_completed",
        "title": "主播名 录制完成",
        "detail": "3 个分段, 1 GB",
        "timestamp": "2026-06-10T14:32:00.000Z",
        "link": "/sessions"
      }
    ]
  }
}
```

`polling` 来自 `PollingManager.getPollingSnapshot()`，只读取内存 Map，不在请求路径中逐房间访问 Redis。`summary` 的今日统计由应用服务器当天零点时间戳计算，避免依赖数据库服务器时区。

---

## 日志查看

### GET /api/logs/files

列出 `logs/` 目录下的日志文件。

**返回：**

```json
{
  "status": "ok",
  "data": [{ "name": "access.log", "size": 102400, "mtime": "2026-06-26T10:00:00.000Z" }]
}
```

### GET /api/logs/content

读取指定日志文件尾部内容，用于 `/logs` 页面按需查看最近日志。

**参数（Query）：**

| 参数 | 类型    | 必填 | 说明                                 |
| ---- | ------- | ---- | ------------------------------------ |
| file | string  | 是   | 日志文件名，仅允许 `logs/` 下 `.log` |
| tail | integer | 否   | 返回最后 N 行，默认 2000，最大 5000  |

**返回：**

```json
{
  "status": "ok",
  "data": {
    "file": "access.log",
    "lines": ["GET /api/health 200 5ms"],
    "truncated": true,
    "offset": 2048
  }
}
```

### GET /api/logs/stream

建立 SSE 连接，实时推送指定日志文件新增内容。后端使用文件 offset 轮询新增字节，不依赖 `fs.watch`。

前端日志页开启“实时查看”时会以 `tail=0` 连接该接口，语义是从当前文件末尾开始追踪，只追加连接建立后写入的完整新行；它不会定时重新拉取或刷新已显示的历史内容。若日志写入没有换行符，内容会暂存在服务端 buffer 中，直到后续写入换行后才推送。

**参数（Query）：**

| 参数 | 类型    | 必填 | 说明                                                                         |
| ---- | ------- | ---- | ---------------------------------------------------------------------------- |
| file | string  | 是   | 日志文件名，仅允许 `logs/` 下 `.log`                                         |
| tail | integer | 否   | 初始推送最后 N 行，默认 100；`0` 表示只返回当前 offset，后续仅推送新增完整行 |

**事件：**

- `ready`：连接就绪，格式 `{ "file": "access.log", "truncated": false, "offset": 2048 }`
- `log`：新增日志行，格式 `{ "line": "..." }`
- `reset`：日志文件发生轮转或截断，客户端应清空旧内容后继续接收
- `log-error`：读取日志时发生错误，格式 `{ "message": "..." }`

### DELETE /api/logs

删除指定日志文件。

**请求体：**

| 参数 | 类型   | 必填 | 说明                                 |
| ---- | ------ | ---- | ------------------------------------ |
| file | string | 是   | 日志文件名，仅允许 `logs/` 下 `.log` |

---

## 直播间管理

### GET /api/rooms

查询直播间列表。

**参数（Query）：**

| 参数   | 类型   | 必填 | 说明                                        |
| ------ | ------ | ---- | ------------------------------------------- |
| status | string | 否   | 按状态筛选：`idle` / `recording` / `paused` |

**示例：**

```bash
curl http://127.0.0.1:1123/api/rooms
curl http://127.0.0.1:1123/api/rooms?status=recording
```

---

### POST /api/rooms

创建直播间。如果 `room_url` 已存在则自动更新（upsert）。

**请求体：**

| 参数                      | 类型    | 必填 | 说明                                                                                                                                                                                                                                                                              |
| ------------------------- | ------- | ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| room_url                  | string  | 是   | 直播间地址（唯一标识）                                                                                                                                                                                                                                                            |
| room_name                 | string  | 否   | 直播间名称                                                                                                                                                                                                                                                                        |
| filename_template         | string  | 否   | 文件名模板，默认 `{room_name}_{datetime}`                                                                                                                                                                                                                                         |
| segment_duration          | integer | 否   | 分段录制时长（秒）。0 或留空表示不分段，3600=每小时一个文件                                                                                                                                                                                                                       |
| notification_enabled      | boolean | 否   | 是否启用通知，默认 true                                                                                                                                                                                                                                                           |
| monitoring_enabled        | boolean | 否   | 是否启用监听，默认 true（关闭后即使收到录制通知也不会启动下载）                                                                                                                                                                                                                   |
| upload_template_id        | integer | 否   | 关联的投稿模板 ID；不设置则不自动投稿（可手动投稿）                                                                                                                                                                                                                               |
| polling_enabled           | boolean | 否   | 是否启用轮询检测开播状态，默认 false（即使为 false，只要 `monitoring_enabled` 开启且平台支持检测，新增房间时也会立即异步触发一次 `checkRoom`：若在播则自动启动录制，若未开播则自动补全主播名与主播头像 `avatar_url`）。**小红书个人主页链接会被强制归一为 false**，不建立定时轮询 |
| polling_platform          | string  | 否   | 轮询平台：`huya`、`bilibili`、`douyin`、`kuaishou`、`xiaohongshu`（已实现），`douyu`（不可用-平台流2分钟超时）                                                                                                                                                                    |
| polling_interval          | integer | 否   | 轮询间隔（秒），默认 60，最小 30                                                                                                                                                                                                                                                  |
| extension_danmaku_enabled | boolean | 否   | 是否启用浏览器插件弹幕采集，默认 false。开启后，当该房间处于 `recording` / `paused` 且平台为 `kuaishou` 或 `xiaohongshu` 时，服务端通过 `GET /api/notify/status?active=true` 下发任务驱动 Chrome 扩展自动打开后台标签页采集弹幕                                                   |

**小红书 `room_url` 标准格式说明（直播间链接 vs 个人主页链接）：**

1. **直播中添加（添加后立即检测开播并自动启动录制）**：
   - 标准直播间地址：`https://www.xiaohongshu.com/livestream/{room_id}`（输入可附带 `?host_id={user_id}`、`?xsec_token=...` 等参数，入库前统一剥离为无参格式；若包含 `/livestream/dynpathXXXX/{room_id}` 动态段也会自动剥离）。
   - App 直播分享短链或整段分享口令：如 `https://xhslink.com/o/xxx` 或包含该短链的完整口令文本，服务端自动提取短链并通过 302 还原为规范化直播间长链。
2. **个人主页预登记（自动提取主播昵称与头像，不可免登录转直播间地址）**：
   - 标准个人主页地址：`https://www.xiaohongshu.com/user/profile/{user_id}`（支持粘贴带 `?xsec_token=...&xsec_source=pc_search` 的 PC Web 主页链接或主页分享短链，自动剥离追踪参数并规范化）。
   - **限制说明**：小红书每次开播都会生成全新的 18 位数字 `room_id`，且所有未登录公开主页 SSR 与 API 均不暴露在播 `room_id`；因此个人主页链接仅能自动拉取主播昵称与头像用于预登记，**无法**在免登录条件下自动转换为 `/livestream/{room_id}` 直播间地址。
   - **轮询行为**：主页型房间在创建/更新时会强制将 `polling_enabled` 归一为 `false`；创建时仅异步执行一次 `checkRoom` 回填昵称与头像，之后不建立定时轮询。服务启动与 `reloadRoom` 时也会自愈关闭历史遗留的 `polling_enabled = true`，避免每分钟对主页发起一次无意义请求。
   - **目标归并**：若提交的直播间链接带 `?host_id={user_id}`（或短链 302 结果带该参数），服务端会把它合并到同一主播的个人主页目标，写入 `live_room_id` / `live_url` 后立即以直播间地址执行一次 `checkRoom` 触发录制；下播/录制结束后自动清空 `live_*`，配置与历史会话保留。响应中的 `room_url` 为目标地址，当前场次见 `live_url`。

**示例：**

```bash
curl -X POST http://127.0.0.1:1123/api/rooms \
  -H 'Content-Type: application/json' \
  -d '{"room_url": "https://live.example.com/room1", "room_name": "主播名"}'
```

---

### GET /api/rooms/:id

查询单个直播间详情（包含轮询状态字段）。

---

### PUT /api/rooms/:id

更新直播间信息。直播间处于 `recording` 或 `paused` 时，仅接受 `notification_enabled`、`upload_template_id`、`extension_danmaku_enabled`；其余字段返回 400。录制进行中将 `extension_danmaku_enabled` 动态切换为 `true` 时，若当前录制会话尚未建立弹幕采集记录，服务端会立即补建 `danmaku_capture_records` 并打开 JSONL 写入，无需重启 FFmpeg。

**请求体：**

| 参数                      | 类型    | 必填 | 说明                                             |
| ------------------------- | ------- | ---- | ------------------------------------------------ |
| room_name                 | string  | 否   | 直播间名称                                       |
| filename_template         | string  | 否   | 文件名模板                                       |
| segment_duration          | integer | 否   | 分段录制时长（秒）                               |
| notification_enabled      | boolean | 否   | 是否启用通知                                     |
| monitoring_enabled        | boolean | 否   | 是否启用监听                                     |
| upload_template_id        | integer | 否   | 关联的投稿模板 ID；null 表示不自动投稿           |
| polling_enabled           | boolean | 否   | 是否启用轮询                                     |
| polling_platform          | string  | 否   | 轮询平台                                         |
| polling_interval          | integer | 否   | 轮询间隔（秒）                                   |
| extension_danmaku_enabled | boolean | 否   | 是否启用浏览器插件弹幕采集（录制中也可动态修改） |

---

### DELETE /api/rooms/:id

删除直播间（仅限 `idle` 状态）。删除成功后同步停止该房间的内存轮询定时器（v1.10.2 起）——修复前删除带轮询的房间会泄漏定时器，房间删除后轮询器仍会检测开播并自动新建房间启动录制。

**v1.12.0 起为软删除**：房间行打 `deleted_at` 标记而非物理删除，其名下录制会话连带软删；业务查询（列表/轮询/统计）默认不再出现该房间。恢复有两条路：手动 SQL（`UPDATE rooms SET deleted_at = NULL WHERE id = $1`，会话同理），或经 `POST /api/rooms` 重新添加同一 `room_url`——走复活语义（清 `deleted_at` + 应用新配置，保持房间 id 连续；因外键依赖，`room_url` 的全表唯一约束保留，软删行仍占用该 URL）。重复 DELETE 同一房间返回 404。

---

## 录制控制

### POST /api/rooms/:id/pause

暂停录制（向录制进程发送 `SIGSTOP`，适用于所有下载引擎）。

### POST /api/rooms/:id/resume

恢复录制（向录制进程发送 `SIGCONT`，适用于所有下载引擎）。

### POST /api/rooms/:id/stop

停止录制（向录制进程发送 `SIGTERM`，标记录制结束）。

---

## 录制触发

### POST /api/notify/live_download

触发直播流录制。如果 `room_url` 对应的直播间不存在，会自动创建。

**请求体：**

| 参数         | 类型   | 必填 | 说明                                                                                                      |
| ------------ | ------ | ---- | --------------------------------------------------------------------------------------------------------- |
| url          | string | 是   | 直播流 URL（m3u8 / rtmp 等）                                                                              |
| title        | string | 是   | 直播标题（用于直播间名称）                                                                                |
| caption      | string | 否   | 直播描述/备注，存储到录制会话中                                                                           |
| room_url     | string | 否   | 直播间地址。不传则用 `url` 作为标识                                                                       |
| host_user_id | string | 否   | 小红书主播 user_id（ADR-021）。传入时优先按该身份归并到稳定目标                                           |
| live_room_id | string | 否   | 小红书本场 room_id。传入时写入房间当前场次与会话记录                                                      |
| backupUrls   | string | 否   | 备份流地址（逗号分隔）。主流为 FLV 封装 HEVC 时用于降级；不传时服务端按小红书 CDN 规则自动派生同场次 m3u8 |

> 小红书通知建议同时携带 `host_user_id` 与 `live_room_id`：服务端按 `host_user_id` 命中个人主页目标，避免每场开播新建房间。未携带 `host_user_id` 时，若已有主播目标记录了相同的 `live_room_id`，会优先归并到该目标；否则才退化为按直播间地址匹配的一次性目标。

**示例：**

```bash
curl -X POST http://127.0.0.1:1123/api/notify/live_download \
  -H 'Content-Type: application/json' \
  -d '{"url": "https://stream.example.com/live.m3u8", "title": "直播标题", "room_url": "https://live.example.com/room1"}'
```

**返回：**

```json
{
  "status": "Recording started",
  "data": {
    "room_id": 1,
    "room_url": "https://live.example.com/room1",
    "session_id": 42,
    "path": "/data/videos/主播名_20260514_143022.mp4"
  }
}
```

### POST /api/notify/feishu_webhook

转发一条飞书机器人消息。需要配置 `MESSAGE_FEISHU_WEBHOOK`；未配置时返回 HTTP 503。

**请求体：**

| 参数    | 类型   | 必填 | 说明     |
| ------- | ------ | ---- | -------- |
| title   | string | 是   | 消息标题 |
| content | string | 否   | 消息内容 |

### POST /api/notify/test_webhook

测试 Webhook 通知配置。向已配置的 Webhook URL 发送一条测试消息。

**请求体：**

| 参数 | 类型   | 必填 | 说明                                        |
| ---- | ------ | ---- | ------------------------------------------- |
| url  | string | 否   | 测试 URL，不传则使用 `settings.webhook_url` |

**返回：**

```json
{ "status": "ok", "message": "Webhook 测试发送成功" }
```

**错误：**

| 状态码 | 说明               |
| ------ | ------------------ |
| 400    | Webhook URL 未配置 |
| 500    | 发送失败           |

---

## 通知配置

服务端通知由录制、投稿、回放处理队列和投稿后处理流程自动触发，支持以下通道：

| 环境变量                  | 说明                                               |
| ------------------------- | -------------------------------------------------- |
| `MESSAGE_FEISHU_WEBHOOK`  | 飞书机器人 webhook；未配置则跳过飞书通知           |
| `MESSAGE_GOTIFY_SERVER`   | Gotify 服务地址，例如 `https://gotify.example.com` |
| `MESSAGE_GOTIFY_TOKEN`    | Gotify app token；未配置则跳过 Gotify 通知         |
| `MESSAGE_GOTIFY_PRIORITY` | Gotify 优先级，默认 `5`                            |

回放工具箱在每个处理步骤完成后发送「直播回放处理完成」通知，覆盖
`extract`、`download`、`cut`、`fix`、`upload`。通知发送失败只写入回放任务日志，
不会影响队列继续执行。

### GET /api/notify/status

查询单个直播间录制状态，或拉取当前需由 Chrome 扩展采集弹幕的活跃录制房间列表（轻量只读，免登录，不会创建房间）。

**参数（Query）：**

| 参数        | 类型    | 必填 | 说明                                                                                                                                                                                                     |
| ----------- | ------- | ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| url         | string  | 否   | 直播间地址（`room_url`）；优先按目标地址匹配，未命中时回退匹配 `rooms.live_url`；若精确命中历史一次性直播间但该房间未在录制，而 `live_url` 上的稳定目标正在录制，则返回稳定目标；与 `active=true` 二选一 |
| active      | boolean | 否   | 传 `true` 或 `1` 时返回当前处于 `recording` / `paused`、开启了 `extension_danmaku_enabled = true` 且平台属于 `kuaishou` / `xiaohongshu` 的活跃录制房间列表                                               |
| include_all | boolean | 否   | 与 `active=true` 搭配；传 `true` 或 `1` 时返回**全部**活跃录制（不要求 `extension_danmaku_enabled`，也不限制平台），用于扩展 Popup 展示跨平台录制状态                                                    |

**示例：**

```bash
# 单房间状态查询
curl 'http://127.0.0.1:1123/api/notify/status?url=https://live.example.com/room1'

# 扩展弹幕活跃任务发现
curl 'http://127.0.0.1:1123/api/notify/status?active=true'

# 扩展 Popup 跨平台录制状态
curl 'http://127.0.0.1:1123/api/notify/status?active=true&include_all=true'
```

**返回（`active=true` 活跃弹幕任务列表）：**

```json
{
  "status": "ok",
  "data": {
    "rooms": [
      {
        "id": 25,
        "room_url": "https://www.xiaohongshu.com/livestream/570523582342626238",
        "raw_room_url": "https://www.xiaohongshu.com/user/profile/5f849379000000000101e56e",
        "target_room_url": "https://www.xiaohongshu.com/user/profile/5f849379000000000101e56e",
        "live_room_id": "570523582342626238",
        "live_url": "https://www.xiaohongshu.com/livestream/570523582342626238",
        "room_name": "王者荣耀女子公开赛",
        "platform": "xiaohongshu",
        "status": "recording",
        "extension_danmaku_enabled": true,
        "session_id": 71,
        "started_at": "2026-11-04T05:56:44.677Z"
      }
    ]
  }
}
```

**返回（单房间空闲）：**

```json
{
  "exists": true,
  "data": {
    "status": "idle",
    "room": {
      "id": 1,
      "room_url": "https://live.example.com/room1",
      "target_room_url": "https://live.example.com/room1",
      "live_room_id": "",
      "live_url": "",
      "room_name": "主播名"
    }
  }
}
```

**返回（录制中）：**

```json
{
  "exists": true,
  "data": {
    "status": "recording",
    "downloader": "ffmpeg",
    "room": {
      "id": 1,
      "room_url": "https://live.example.com/room1",
      "room_name": "主播名"
    },
    "session": { "id": 42, "started_at": "2026-05-14T14:30:22.000Z" }
  }
}
```

**返回（不存在）：**

```json
{ "exists": false }
```

---

### POST /api/notify/probe_stream

探测小红书直播流的真实画质（ffprobe 读取首个视频流）。直播地址本身不携带清晰度信息（如 `_hcv530` 只是 CDN 流变体标识），扩展 Popup 用它区分同一房间/同一页面上多条候选流。

**安全与限制：**

- 只接受小红书直播 CDN：主机以 `live` 开头且后缀为 `.xhscdn.com` / `.xhscdn.net`，其他地址返回 400；
- 探测超时 6 秒（须小于扩展 fetch 超时，避免响应未及返回就被断开）；并发上限 8，超限返回 `busy`；
- 成功结果缓存 5 分钟、失败结果缓存 15 秒（按 `origin + pathname` 收敛，忽略签名参数）；`timeout` / `busy` 属瞬时失败，不缓存，便于立即重试。

**请求：**

```json
{ "url": "https://live-source-play.xhscdn.com/live/570526135062847546_hcv530.flv?userId=xxx" }
```

**返回（成功）：**

```json
{
  "status": "ok",
  "data": {
    "ok": true,
    "width": 1920,
    "height": 1080,
    "codec": "hevc",
    "bit_rate": 5940000,
    "fps": "30/1",
    "measured_at": "2026-11-04T12:13:20.766Z"
  }
}
```

**返回（失败）：** `{ "status": "Error", "message": "probe_failed", "detail": "Server returned 403 Forbidden" }`（`unsupported_url` / `busy` / `timeout` 等）。`detail` 为 ffprobe stderr 摘要，可能为空字符串；扩展据此区分「探测失败」与「未知」并展示原因。

---

### GET /api/sessions

查询录制会话列表。支持分页、按房间和状态筛选。

每条会话记录包含关联的投稿记录（`upload_records` 字段），无需单独请求投稿 API。

**参数（Query）：**

| 参数     | 类型    | 必填 | 说明                                                  |
| -------- | ------- | ---- | ----------------------------------------------------- |
| page     | integer | 否   | 页码，默认 1                                          |
| limit    | integer | 否   | 每页条数，默认 20                                     |
| room_url | string  | 否   | 按房间 URL 筛选                                       |
| room_id  | integer | 否   | 按房间 ID 筛选                                        |
| status   | string  | 否   | 按状态筛选：`recording` / `completed` / `interrupted` |

**响应结构：**

```json
{
  "status": "ok",
  "data": {
    "rows": [
      {
        "id": 25,
        "room_url": "https://live.example.com/room1",
        "room_name": "主播名",
        "status": "completed",
        "started_at": "2026-05-14T14:30:22Z",
        "ended_at": "2026-05-14T17:30:22Z",
        "total_segments": 3,
        "total_size": 524288000,
        "danmaku_status": "completed",
        "danmaku_event_count": 1200,
        "cover_url": "https://live.example.com/cover.jpg",
        "cover_path": "/data/video_downloads/25/cover.jpg",
        "upload_records": [{ "id": 1, "session_id": 25, "status": "success", "bv_id": "BV1xx" }]
      }
    ],
    "total": 150
  }
}
```

**`upload_records` 字段说明：**

| 字段       | 类型           | 说明                        |
| ---------- | -------------- | --------------------------- |
| id         | integer        | 投稿记录 ID                 |
| session_id | integer        | 关联的录制会话 ID           |
| status     | string         | 投稿状态：success/failed 等 |
| bv_id      | string \| null | Bilibili BV 号              |

**示例：**

```bash
curl http://127.0.0.1:1123/api/sessions?page=1&limit=10
curl http://127.0.0.1:1123/api/sessions?status=completed&room_id=3
```

---

### GET /api/sessions/:id

查询录制会话详情（包含该会话的所有文件记录，以 `recording_files` 表为数据源）。

**示例：**

```bash
curl http://127.0.0.1:1123/api/sessions/25
```

**返回：**

```json
{
  "status": "ok",
  "data": {
    "id": 25,
    "room_url": "https://live.example.com/room1",
    "status": "completed",
    "total_segments": 3,
    "total_size": 524288000,
    "recordings": [
      {
        "id": 101,
        "session_id": 25,
        "file_path": "/data/videos/主播名_20260514_143022.mp4",
        "file_size": 262144000,
        "status": "completed",
        "file_exists": true
      }
    ]
  }
}
```

**说明：**

- 会话字段与 `recordings` 位于同一个 `data` 对象中
- `recordings` 数组内容来自 `recording_files` 表

---

### GET /api/sessions/:id/cover

按会话 ID 返回已下载的直播间封面图片。接口继承 `/api/*` 全局鉴权：鉴权开启时必须提供 Cookie 或 Bearer Token；`AUTH_ENABLED=false` 时按全局配置放行。

- 会话不存在、无 `cover_path`、文件已丢失、路径不安全、格式不受支持或当前平台无法安全验证已打开文件的目标路径时返回 404
- Linux 通过 `/proc/self/fd/<fd>` 校验已打开文件实际目标仍位于 `VIDEO_DOWNLOAD_DIR` 内，再从同一文件描述符返回内容
- macOS 的 `/dev/fd/<fd>` 无法通过 Node.js 解析实际目标，其他无可靠 fd 目标解析能力的平台同样 fail closed 返回 404，不会降级到存在路径竞态的读取方式
- 成功响应包含正确的图片 `Content-Type`、`Cache-Control: private, max-age=3600` 与 `X-Content-Type-Options: nosniff`
- 前端不得直接使用 `cover_path` 作为图片 URL

---

### GET /api/recording_files

查询录制文件跟踪记录。

**参数（Query）：**

| 参数       | 类型    | 必填 | 说明                                                                                       |
| ---------- | ------- | ---- | ------------------------------------------------------------------------------------------ |
| status     | string  | 否   | 按状态筛选：`pending` / `recording` / `completed` / `interrupted` / `missing` / `orphaned` |
| session_id | integer | 否   | 按会话 ID 筛选                                                                             |

### DELETE /api/recordings/:id

删除录制文件记录。**v1.12.0 起数据库记录为软删除**（打 `deleted_at` 标记，可从业务面恢复）；`delete_file=true` 时本地文件仍物理删除（磁盘空间诉求），两者语义独立。

**参数（Query）：**

| 参数        | 类型   | 必填 | 说明                                                                      |
| ----------- | ------ | ---- | ------------------------------------------------------------------------- |
| delete_file | string | 否   | 设为 `true` 时同时删除本地文件（主文件 + HLS 目录），默认仅删除数据库记录 |

**删除本地文件时的行为：**

1. 删除 `file_path` 对应的主文件（.ts/.flv/.mp4 等）
2. 若 `hls_status` 为 `ready`，通过统一 HLS 删除服务删除播放列表目录并同步索引与审计

**示例：**

```bash
# 仅删除数据库记录
curl -X DELETE http://127.0.0.1:1123/api/recordings/42

# 同时删除本地文件
curl -X DELETE "http://127.0.0.1:1123/api/recordings/42?delete_file=true"
```

---

### GET /api/recordings/:id/stream

流式播放录制文件。支持 HTTP Range 请求（拖拽播放）。
数据源：`recording_files` 表

> 仅支持 `.mp4` 文件直连播放，其他格式（ts/flv 等）返回 400，需等待 HLS 就绪后走 HLS 播放。

**查询参数：**

**返回：**

`video/mp4` 视频流；文件不存在返回 404，非 mp4 返回 400。

---

### GET /api/recordings/:id/hls

查询录制文件的 HLS 播放状态。
数据源：`recording_files` 表

**返回（HLS 已就绪）：**

```json
{
  "status": "ok",
  "data": {
    "is_ready": true,
    "playlist_path": "/data/videos/room1/hls_filename/playlist.m3u8",
    "relative_path": "room1/hls_filename/playlist.m3u8",
    "generated_at": "2026-05-25T12:00:00.000Z",
    "hls_status": "ready",
    "type": "recording_file"
  }
}
```

**返回（HLS 未就绪）：**

```json
{
  "status": "ok",
  "data": {
    "is_ready": false,
    "hls_status": "expired",
    "source_file": "/data/videos/room1/file.mp4",
    "type": "recording_file"
  }
}
```

---

### POST /api/recordings/:id/generate-hls

手动触发生成 HLS 播放文件。允许从 `pending`、`expired`、`deleted`、`missing`、
`failed` 状态生成（传入 `force=true` 或请求体 `{ "force": true }` 时可对已 `ready` 的记录强制重新切片覆盖旧分片）；成功后状态恢复为 `ready`，并重新激活对应文件管理索引。
数据源：`recording_files` 表

**返回（成功）：**

```json
{
  "status": "ok",
  "data": {
    "playlist_path": "/data/videos/room1/hls_filename/playlist.m3u8",
    "already_exists": false,
    "hls_status": "ready"
  }
}
```

**返回（失败）：**

```json
{
  "status": "Error",
  "message": "HLS 生成失败"
}
```

---

### POST /api/recordings/:id/transcode

手动将录制文件加入转码队列。**无视 `auto_transcode` 全局设置**，强制入队。

**前置条件：**

- 文件状态为 `completed` 且文件存在于磁盘
- 文件格式为 `.ts` / `.flv` / `.m2ts`
- 文件未在转码队列中（无 `queued` / `processing` 状态的转码记录）

**返回：**

```json
{ "status": "ok", "message": "已加入转码队列" }
```

**错误：**

| 状态码 | 说明                   |
| ------ | ---------------------- |
| 400    | 文件格式不支持或不存在 |
| 404    | 记录不存在             |
| 409    | 文件已在转码队列中     |
| 500    | 服务端异常             |

**示例：**

```bash
curl -X POST http://127.0.0.1:1123/api/recordings/42/transcode
```

---

### POST /api/recordings/:id/reencode

将已转码的 HEVC MP4 **原地重编码为 H.264**（`libx264` + AAC），解决 HEVC 产物浏览器无法播放、B 站投稿被拒的问题。转码前先 ffprobe 探测编码，只有 HEVC/H.265 才允许入队；成功后原子覆盖原文件，`file_path` 不变。

**前置条件：**

- 文件状态为 `completed` 且文件存在于磁盘
- 文件格式为 `.mp4`
- 视频轨编码为 HEVC / H.265
- 文件未在转码队列中（无 `queued` / `processing` 状态的转码记录）

**返回：**

```json
{ "status": "ok", "message": "已加入重新转码队列（HEVC→H.264）" }
```

**错误：**

| 状态码 | 说明                               |
| ------ | ---------------------------------- |
| 400    | 文件不存在 / 非 mp4 / 非 HEVC 编码 |
| 404    | 记录不存在                         |
| 409    | 文件已在转码队列中                 |
| 500    | 服务端异常                         |

**示例：**

```bash
curl -X POST http://127.0.0.1:1123/api/recordings/42/reencode
```

---

### GET /api/hls/\*

HLS 文件服务，提供 `.m3u8` 播放列表和 `.ts` 分片文件。

**说明：**

- 路径参数为相对于 `VIDEO_DOWNLOAD_DIR` 的路径
- 支持 HTTP Range 请求，实现断点续传
- MIME 类型自动识别：`.m3u8` 返回 `application/vnd.apple.mpegurl`，`.ts` 返回 `video/mp2t`

**示例：**

```bash
# 播放列表
curl http://127.0.0.1:1123/api/hls/room1/hls_filename/playlist.m3u8

# TS 分片
curl http://127.0.0.1:1123/api/hls/room1/hls_filename/segment_001.ts
```

---

### DELETE /api/recording_files/missing

一键删除所有缺失（`missing`）文件记录。

**示例：**

```bash
curl -X DELETE http://127.0.0.1:1123/api/recording_files/missing
```

**返回：**

```json
{ "status": "ok", "message": "已删除 5 条缺失记录" }
```

---

### PUT /api/recording_files/:id/associate

将孤文件（`orphaned`）关联到录制会话。

**请求体：**

| 参数       | 类型    | 必填 | 说明            |
| ---------- | ------- | ---- | --------------- |
| session_id | integer | 是   | 目标录制会话 ID |

---

## 全局设置

### GET /api/settings

查询所有全局设置项。特殊项 `ai_analysis_api_key` 只返回脱敏串（露尾 4 位，如 `****3456`）或空串，不返回明文或密文。

**示例：**

```bash
curl http://127.0.0.1:1123/api/settings
```

**返回：**

```json
{
  "status": "ok",
  "data": [
    { "id": 1, "key": "pool_size", "value": "3" },
    { "id": 2, "key": "watchdog_interval", "value": "30" }
  ],
  "map": { "pool_size": "3", "watchdog_interval": "30" }
}
```

### PUT /api/settings/:key

更新指定设置项的值。对 `ai_analysis_api_key` 有特殊语义：值为空串/纯空格时不修改已有值；非空值加密后写入（AES-256-GCM）；主密钥 `SECRET_ENCRYPTION_KEY` 缺失或格式非法时返回 400；成功响应不回显密文。显式传 `{ "clear": true }` 删除页面保存的 Key，恢复环境变量 `AI_ANALYSIS_API_KEY` 兜底；清除不要求旧主密钥仍可用，也不接受其他设置键的清除请求。

**请求体：**

| 参数  | 类型   | 必填 | 说明   |
| ----- | ------ | ---- | ------ |
| value | string | 是   | 设置值 |

**示例：**

```bash
curl -X PUT http://127.0.0.1:1123/api/settings/pool_size \
  -H 'Content-Type: application/json' \
  -d '{"value": "5"}'
```

### 全局设置项说明

| 键                           | 类型   | 默认值   | 说明                                                       |
| ---------------------------- | ------ | -------- | ---------------------------------------------------------- |
| `downloader`                 | string | `ffmpeg` | 下载插件（已弃用多引擎，仅 `ffmpeg`，保留键名兼容旧配置）  |
| `pool_size`                  | number | `3`      | 下载线程池大小，限制最大同时录制数                         |
| `watchdog_interval`          | number | `30`     | 看门狗检查间隔（秒）                                       |
| `watchdog_timeout`           | number | `60`     | 录制状态检查超时（秒），超过此时长无活动则标记为完成       |
| `filtering_threshold`        | number | `10`     | 碎片过滤（MB），小于此大小的视频文件将被过滤删除           |
| `delay`                      | number | `60`     | 下播延迟检测（秒），检测到主播下播后延迟确认时间           |
| `auto_transcode`             | string | `true`   | 自动转码，录制完成后自动将 FLV 转换为 MP4                  |
| `transcode_delete_originals` | string | `false`  | 转码后删除原始文件，转码成功后自动删除 FLV 原始文件        |
| `max_upload_limit`           | number | `3`      | 单会话最大投稿次数（24小时）                               |
| `auto_upload_grace_seconds`  | number | `180`    | 自动投稿冷静期（秒），与 `delay` 取较大值生效；范围 0–3600 |
| `auto_generate_hls`          | string | `true`   | 自动生成 HLS，录制完成后自动生成 HLS 播放文件              |
| `hls_enabled`                | string | `true`   | 是否启用 HLS 播放功能                                      |
| `hls_segment_duration`       | number | `10`     | HLS 分片时长（秒）——遗留键：后端固定 10 秒                 |
| `hls_cleanup_days`           | number | `30`     | HLS 独立保留期；`0` 禁用，正整数按生成时间每日清理         |
| `transcode_concurrency`      | number | `3`      | 转码并发数，同时进行的转码任务数                           |
| `transcode_hevc_to_h264`     | string | `true`   | HEVC 输入是否重编码为 H.264（浏览器可播、B 站可投稿）      |

---

## 投稿模板

标题、简介、标签和来源字段支持模板变量。直播投稿可用变量为 `{room_name}`、`{room_url}`、`{caption}`、`{date}`、`{datetime}`、`{YYYY}`、`{MM}`、`{DD}`、`{HH}`、`{mm}`、`{ss}`、`{H}`、`{M}`、`{D}` 和 `{duration_mins}`。其中 `{duration_mins}` 为根据录制时长计算的分钟数。

回放投稿另外支持 `{duration}`、`{duration_hour}`、`{principal_name}`、`{principal_id}`、`{replay_date}`、`{replay_time}` 和 `{replay_id}`；回放记录当前没有直播简介字段，因此 `{caption}` 在回放投稿中为空。

### GET /api/upload_templates

查询所有投稿模板列表。

**示例：**

```bash
curl http://127.0.0.1:1123/api/upload_templates
```

**返回：**

```json
{
  "status": "ok",
  "data": [
    {
      "id": 1,
      "name": "默认模板",
      "title_template": "{room_name} 直播录像 {date}",
      "desc_template": "",
      "tid": "",
      "cookies_path": "",
      "priority": 0,
      "created_at": "2026-05-14T10:00:00.000Z"
    }
  ]
}
```

---

### POST /api/upload_templates

创建投稿模板。

**请求体：**

| 参数           | 类型   | 必填 | 说明                                                                                      |
| -------------- | ------ | ---- | ----------------------------------------------------------------------------------------- |
| name           | string | 是   | 模板名称                                                                                  |
| title_template | string | 否   | 标题模板，默认 `{room_name} 直播录像 {date}`                                              |
| desc_template  | string | 否   | 描述模板                                                                                  |
| tid            | string | 否   | 分区 ID                                                                                   |
| cookies_path   | string | 否   | Cookies 文件路径                                                                          |
| priority       | number | 否   | 优先级，数字越小越优先                                                                    |
| source_delete  | number | 否   | 投稿后删除源文件，0=不删除 1=删除                                                         |
| after_upload   | string | 否   | 投稿后操作：`none`=无操作 `backup`=备份到NAS `delete`=删除 `backup_and_delete`=备份后删除 |

`after_upload=backup` 或 `backup_and_delete` 依赖 `NAS_HOST`、`NAS_USER`、
`NAS_BACKUP_DIR`。未配置 NAS 时会跳过备份；`backup_and_delete` 不会继续删除本地文件。

**示例：**

```bash
curl -X POST http://127.0.0.1:1123/api/upload_templates \
  -H 'Content-Type: application/json' \
  -d '{"name": "默认模板", "title_template": "{room_name} 直播录像 {date}"}'
```

---

### PUT /api/upload_templates/:id

更新投稿模板。

---

### DELETE /api/upload_templates/:id

删除投稿模板。**v1.12.0 起为软删除**（打 `deleted_at` 标记）：模板从列表与投稿选择中消失，重复删除仍返回 ok；被引用的 `season_*` 配置随行保留，可手动 SQL 恢复。

---

## 稿件投递

### POST /api/sessions/:id/upload

对录制会话执行投稿。

**请求体：**

| 参数          | 类型    | 必填 | 说明                                                                                                                  |
| ------------- | ------- | ---- | --------------------------------------------------------------------------------------------------------------------- |
| template_id   | integer | 是   | 投稿模板 ID                                                                                                           |
| upload_source | string  | 否   | 投稿文件来源：`original`=源视频（默认，v1.8.0 起为唯一有效值；弹幕压制已迁至 danmaku-tool，不再产出可投稿的压制视频） |

**示例：**

```bash
# 使用源视频投稿（默认）
curl -X POST http://127.0.0.1:1123/api/sessions/25/upload \
  -H 'Content-Type: application/json' \
  -d '{"template_id": 1, "upload_source": "original"}'
```

**返回：**

接口立即返回，上传在后台异步执行。可通过 `GET /api/upload_records` 查询上传状态。

```json
{
  "status": "ok",
  "message": "[投稿] 25 → 模板 1「默认模板」已开始"
}
```

### GET /api/upload_records

查询**录制投稿**记录列表（只服务 `upload_records` 单表）。

回放投稿是另一套端点 `GET /api/replay_upload_records`（见「回放投稿记录」）。两表 `id` 各自独立自增，同一个数字在两张表上是两个不同稿件；v1.11.2 起按路径分表，端点之间不会互相串台。

**参数（Query）：**

| 参数          | 类型    | 必填 | 说明                                                       |
| ------------- | ------- | ---- | ---------------------------------------------------------- |
| session_id    | integer | 否   | 按会话 ID 筛选                                             |
| status        | string  | 否   | 按状态筛选：`uploading` / `success` / `failed`             |
| season_status | string  | 否   | 按合集状态筛选：`none` / `pending` / `added` / `failed`    |
| title         | string  | 否   | 标题模糊查询，大小写不敏感的子串匹配（服务端 `ILIKE %…%`） |
| page          | integer | 否   | 页码，从 1 开始；传了才做服务端分页                        |
| limit         | integer | 否   | 每页条数，默认 50                                          |

**返回：** `{ status, data, total, page, limit }`；未传 `page` 时 `page` 为 `null`、`limit` 为实际生效值。

**返回字段说明：**

| 字段         | 类型   | 说明                                                        |
| ------------ | ------ | ----------------------------------------------------------- |
| upload_files | string | JSON 数组，投稿时的文件路径列表                             |
| file_count   | number | 文件数量                                                    |
| total_size   | number | 总大小（字节）                                              |
| bv_id        | string | B站视频 BV 号                                               |
| output       | string | 投稿输出信息                                                |
| season_title | string | 合集名，联 `upload_templates.season_title` 带出，仅用于展示 |
| section_id   | string | 合集小节 ID，同样来自模板                                   |

> `season_title` / `section_id` 是模板侧的**当前**配置（不是投稿时的快照），与手动重试 `POST /api/upload_records/:id/season/retry` 实时读取的入参一致；投稿记录表本身只存 `season_id`，因此模板被删或改配后这两个字段会随之变化甚至为 `null`。前端「加入合集」确认框用它展示目标合集名，模板没存名字时退回 `season_id` 数字。

---

### DELETE /api/upload_records/:id

删除**录制投稿**记录（只动 `upload_records` 单表）。目标表里查无此 id 时返回 404。

回放投稿请走 `DELETE /api/replay_upload_records/:id`。v1.11.2 起按路径分表，不再有 `?source=` 参数，也就不存在「漏传/误传删错表」的风险类别。

---

## 回放投稿记录（v1.11.2）

回放投稿（`replay_upload_records`）拥有与录制投稿平行的单表端点，供前端独立的「回放投稿记录」页使用。两者字段结构一致（回放表额外有 `replay_record_id` 关联与主播信息），合集字段同样在 v1.11.1 起生效。

### GET /api/replay_upload_records

查询**回放投稿**记录列表（跨主播，只服务 `replay_upload_records` 单表）。

> 与 `GET /api/replay/principals/:principalId/uploads` 不同：后者锁定单个主播、供回放工具箱内嵌使用；本端点不按主播过滤，是全局列表。

**参数（Query）：**

| 参数          | 类型    | 必填 | 说明                                                       |
| ------------- | ------- | ---- | ---------------------------------------------------------- |
| status        | string  | 否   | 按状态筛选：`uploading` / `success` / `failed`             |
| season_status | string  | 否   | 按合集状态筛选：`none` / `pending` / `added` / `failed`    |
| title         | string  | 否   | 标题模糊查询，大小写不敏感的子串匹配（服务端 `ILIKE %…%`） |
| page          | integer | 否   | 页码，从 1 开始                                            |
| limit         | integer | 否   | 每页条数，默认 20，上限 100                                |

**返回：** `{ status, data, total, page, page_size }`。行内含 `principal_id` / `principal_name` / `replay_id`（联表 `replay_records`），以及 `season_title` / `section_id`（联表 `upload_templates`，语义与录制侧一致：模板**当前**的合集配置，仅用于展示，模板被删或改配后会变化甚至为 `null`）。

---

### DELETE /api/replay_upload_records/:id

删除**回放投稿**记录（只动 `replay_upload_records` 单表）。目标表里查无此 id 时返回 404。**v1.12.0 起为软删除**（打 `deleted_at` 标记，可手动 SQL 恢复）；重复删除同一 id 返回 404。

---

### POST /api/replay_upload_records/:id/season/retry

手动重试「加入合集」（回放投稿），语义与录制侧 `POST /api/upload_records/:id/season/retry` 完全一致，只是固定操作 `replay_upload_records`。

---

## 合集与 biliup 账号（v1.11.0）

投稿成功后可按模板配置自动把稿件加入 B 站合集小节。服务端直连 B 站创作中心接口，与 biliup 进程解耦；所有端点挂在 `/api/*`，继承登录鉴权。

凭证红线：任何响应与日志都不含 cookie 内容；cookie 类失败只回类别文案，引导去模板/账号配置排查。

**cookie 路径策略**（`BILIUP_COOKIE_PATH_MODE`，默认 `auto`）：`auto` 按运行环境判定——容器内仅接受白名单根目录（`VIDEO_DOWNLOAD_DIR` / `REPLAY_WORK_DIR` / `BILIUP_WORK_DIR`）内的绝对路径，宿主机直跑（`npm start` / `npm run dev`）接受本机任意绝对路径（仍拒绝 `..` 穿越与符号链接）；`strict` / `any` 可显式覆盖。该策略对账号登记、合集拉取、投稿取 cookie 一致生效。

**自动加入触发条件**（全部满足才会执行）：环境变量 `SEASON_AUTO_ADD_ENABLED` 不为 `false`、模板 `season_auto_add=true` 且选了 `section_id`、投稿成功并拿到 `bv_id`。常规投稿与回放投稿共用这套编排（v1.11.1 起回放也自动加入），执行结果分别写在 `upload_records.season_status` 与 `replay_upload_records.season_status`：`none` / `pending` / `added` / `failed`。

| 方法   | 路径                                        | 说明                                            |
| ------ | ------------------------------------------- | ----------------------------------------------- |
| GET    | /api/upload_templates/:id/seasons           | 按模板 cookie 拉合集 + 小节列表（模板级联）     |
| POST   | /api/upload_records/:id/season/retry        | 手动重试加入合集（录制投稿）                    |
| POST   | /api/replay_upload_records/:id/season/retry | 手动重试加入合集（回放投稿）                    |
| GET    | /api/biliup_accounts                        | biliup 账号登记列表                             |
| POST   | /api/biliup_accounts                        | 新增账号登记（只读校验 cookie 文件）            |
| GET    | /api/biliup_accounts/:id                    | 账号详情，顺带刷新线上登录态                    |
| DELETE | /api/biliup_accounts/:id                    | 删除登记（cookie 文件保留；v1.12.0 起为软删除） |
| GET    | /api/biliup_accounts/:id/seasons            | 按账号 cookie 拉合集 + 小节列表                 |

`?force=1` 跳过合集缓存重新拉取。

**手动重试语义**：`POST /api/upload_records/:id/season/retry`（录制）与 `POST /api/replay_upload_records/:id/season/retry`（回放）只负责原子占位（`season_status` 置 `pending`）并把执行放到后台，请求立即返回 `已触发加入合集，稍后刷新查看结果`；退避重试期间不挂住 HTTP 连接，最终结果通过记录列表的 `season_status` / `season_error` 查看。

**按路径分表**（v1.11.2）：录制与回放各自只有一套端点，表名按路由固定，不再有 `?source=` 参数，也就不存在「漏传/误传去动同号稿件」的风险类别。两表 `id` 各自独立自增的现状不变。

重试按**投稿模板当前**的 `cookies_path` / `season_id` / `section_id` 执行（每次调用现联表读取，占位时一并覆写记录的 `season_id`），不是投稿当时快照的目标。模板改过合集后重试，会加入新合集。

**执行编排**（v1.13.3）：触发后先等待 `SEASON_ADD_DELAY_MS`，再在写队列之外并发轮询 B 站 view 接口等稿件可查（间隔 `SEASON_READY_POLL_MS`，瞬态网络错误继续轮询，上限 `SEASON_READY_TIMEOUT_MS`，默认 30 分钟）。就绪后才进入同账号串行写队列，按 `SEASON_ADD_MAX_ATTEMPTS` 与退避策略重试；就绪轮询不计入写重试次数。同一账号相邻写入之间至少间隔 `SEASON_WRITE_GAP_MS`（默认 3 秒），避免连续稿件毫秒级连写触发 20111 频控、浪费重试预算。等待超时以专门的 `VIDEO_READY_TIMEOUT` 标记失败，长轮询期间不阻塞同账号其他记录，也不阻塞投稿 HTTP 流程。

**进程重启**：执行中的 `pending` 会随进程一起丢失，启动时由 `SeasonService.resumePending()` 扫描两张投稿表并以非阻塞方式续跑：`season_attempts` 未耗尽的记录直接恢复执行（沿用原占位时刻计算就绪窗口）；占位超过 `SEASON_PENDING_MAX_AGE_MIN`（默认 90 分钟）、写重试已耗尽、模板失效或记录已软删除的，判为 `failed`。批量判失败只发一条聚合的 `season_pending_expired` 通知（按表标注 ID，软删除记录静默处理）；单条执行失败仍发 `season_add_failed`。记录终态保留 `season_pending_since`，可用于分析「占位 → 成功」耗时。手动重试语义不变，可直接重试。投稿主状态 `status` 不受影响。

**模板合集字段**（`POST/PUT /api/upload_templates`）：

| 字段            | 类型    | 说明                        |
| --------------- | ------- | --------------------------- |
| season_id       | number  | 合集 ID，展示与归属参考     |
| season_title    | string  | 合集标题（冗余展示用）      |
| section_id      | number  | 小节 ID，自动加入的实际目标 |
| season_auto_add | boolean | 投稿成功后是否自动加入      |

保存时做归属校验（复用合集列表缓存，不额外增加线上请求成本）：

- `season_id` / `section_id` 必须为正整数，否则 **400**，不写库。
- 传了 `season_id`，或本次改了 `cookies_path`，会按最终生效的合集组合校验归属：合集不属于该 cookie 账号、或小节不属于该合集时 **400** 拒绝保存，不静默保留失效 ID。
- 只改 `cookies_path` 时，`PUT` 会先按主键读一次模板存量合集再校验。
- 校验所依赖的列表拉取失败时按错误类别返回：cookie 类 **400**、上游/网络 **500**，与归属不匹配的错误文案区分。

**状态码约定：**

| 端点                                    | 情况                     | 状态码                |
| --------------------------------------- | ------------------------ | --------------------- |
| /upload_templates                       | 合集 ID 非法             | 400                   |
| /upload_templates                       | 合集/小节归属不匹配      | 400                   |
| /upload_templates/:id/seasons           | 模板不存在               | 404                   |
| /upload_templates/:id/seasons           | cookie 不可用/登录态失效 | 400                   |
| /upload_templates/:id/seasons           | 上游或网络异常           | 500                   |
| /upload_records/:id/season/retry        | 记录不存在               | 404                   |
| /upload_records/:id/season/retry        | 已在合集或正在加入       | 409                   |
| /upload_records/:id/season/retry        | 未选小节 / 无 BV 号      | 400                   |
| /replay_upload_records/:id/season/retry | 同上（回放表同语义）     | 同上                  |
| /biliup_accounts                        | 名称或 cookie 路径重复   | 409                   |
| /biliup_accounts/:id                    | 被投稿模板引用           | 409 + `referenced_by` |

`GET /api/upload_records` 与 `GET /api/replay_upload_records` 都支持 `?season_status=` 与 `?title=` 筛选，返回行含 `season_status`。

---

## 转码记录

### GET /api/transcode_records

查询转码记录列表。支持分页。

**参数（Query）：**

| 参数   | 类型    | 必填 | 说明                                                         |
| ------ | ------- | ---- | ------------------------------------------------------------ |
| status | string  | 否   | 按状态筛选：`queued` / `processing` / `completed` / `failed` |
| limit  | integer | 否   | 返回记录数量，默认 100                                       |
| page   | integer | 否   | 页码，默认 1。传 `page` 时启用分页（LIMIT + OFFSET）         |

**返回字段说明：**

| 字段              | 类型            | 说明                                                                      |
| ----------------- | --------------- | ------------------------------------------------------------------------- |
| id                | integer         | 记录 ID                                                                   |
| session_id        | integer         | 关联的录制会话 ID                                                         |
| original_path     | string          | 原文件路径（FLV）                                                         |
| transcoded_path   | string          | 转码后文件路径（MP4）                                                     |
| status            | string          | 状态：queued/processing/completed/failed                                  |
| enqueued_at       | datetime        | 入队时间                                                                  |
| started_at        | datetime        | 开始转码时间                                                              |
| completed_at      | datetime        | 完成转码时间                                                              |
| room_name         | string          | 关联的直播间名称                                                          |
| recording_file_id | integer \| null | 转码产物在 `recording_files` 中的行 ID（供播放入口使用，未关联时为 null） |

**响应结构：**

```json
{
  "status": "ok",
  "data": [ ... ],
  "total": 150
}
```

**示例：**

```bash
curl http://127.0.0.1:1123/api/transcode_records
curl http://127.0.0.1:1123/api/transcode_records?status=completed&page=2&limit=20
```

---

### GET /api/transcode_records/:id/stream

流式播放转码产物，支持 HTTP Range 请求。用于转码记录未关联到 `recording_files` 行（历史/手工任务）时的兜底播放入口。
数据源：`transcode_records` 表

> 仅支持 `.mp4`；记录状态必须为 `completed` 且未软删，文件不存在返回 404。

**返回：**

`video/mp4` 视频流。

**示例：**

```bash
curl -H "Range: bytes=0-1023" http://127.0.0.1:1123/api/transcode_records/42/stream
```

---

### DELETE /api/transcode_records/:id

删除转码记录。**v1.12.0 起为软删除**（打 `deleted_at` 标记）：记录从列表消失但保留供排查；同 `original_path` 的文件可重新入队转码（软删行不占用唯一键），重复删除同一 id 返回 404。

**示例：**

```bash
curl -X DELETE http://127.0.0.1:1123/api/transcode_records/1
```

---

## 文件名模板

| 占位符        | 说明              | 示例              |
| ------------- | ----------------- | ----------------- |
| `{room_name}` | 直播间名称        | `主播名`          |
| `{datetime}`  | `YYYYMMDD_HHmmss` | `20260514_143022` |
| `{YYYY}`      | 年                | `2026`            |
| `{MM}`        | 月（补零）        | `05`              |
| `{DD}`        | 日（补零）        | `14`              |
| `{HH}`        | 时（补零，24h）   | `14`              |
| `{mm}`        | 分（补零）        | `30`              |
| `{ss}`        | 秒（补零）        | `22`              |

**自定义模板示例：**

```
主播名_{YYYY}-{MM}-{DD}_{HH}-{mm}-{ss}
```

**分段录制时**，文件名使用 strftime 格式，每个分片独立命名：

| 模板                              | 第一段文件名                  | 第二段文件名                  |
| --------------------------------- | ----------------------------- | ----------------------------- |
| `{room_name}_{datetime}`          | `KSG无言_20260514_143022.mp4` | `KSG无言_20260514_153022.mp4` |
| `{YYYY}-{MM}-{DD}_{HH}-{mm}-{ss}` | `2026-05-14_14-30-22.mp4`     | `2026-05-14_15-30-22.mp4`     |

不再使用序号 `_000` / `_001`，每个文件都有独立的时间戳。

---

## 弹幕管理

### POST /api/danmaku/batch

接收 Chrome Extension 批量推送的弹幕数据。

v1.9.0 起：无活跃采集会话时返回 **HTTP 409**，响应 `{ok:false, error:'no_active_session'}`。
扩展据此保留自己的缓冲区（`buffer.unshift`），等录制启动后自动续发。
后端同时把这批弹幕落到 `danmaku/_orphan/` 兜底文件。

**请求体：**

| 字段       | 类型   | 必填 | 说明         |
| ---------- | ------ | ---- | ------------ |
| `room_url` | string | 是   | 直播间 URL   |
| `events`   | array  | 是   | 弹幕事件数组 |

**示例：**

```bash
curl -X POST http://127.0.0.1:1123/api/danmaku/batch \
  -H 'Content-Type: application/json' \
  -d '{"room_url":"https://live.kuaishou.com/u/xxx","events":[{"type":"comment","text":"666","username":"user1","ts_ms":1000}]}'
```

---

### GET /api/danmaku/status

获取当前弹幕采集的实时状态（弹幕压制已迁出，本接口不再包含压制队列信息）。

**返回：**

```json
{
  "status": "ok",
  "data": {
    "active_captures": { "count": 1 }
  }
}
```

---

### GET /api/danmaku/search

搜索指定会话的弹幕 JSONL 内容。

**查询参数：**

| 参数         | 类型   | 必填 | 说明                           |
| ------------ | ------ | ---- | ------------------------------ |
| `session_id` | number | 是   | 会话 ID                        |
| `keyword`    | string | 否   | 搜索关键词（匹配内容和用户名） |
| `limit`      | number | 否   | 每页条数，默认 50，最大 200    |
| `offset`     | number | 否   | 偏移量，默认 0                 |

---

### GET /api/danmaku_capture_records

查询弹幕采集记录。

**查询参数：**

| 参数         | 类型   | 说明       |
| ------------ | ------ | ---------- |
| `session_id` | number | 按会话筛选 |
| `status`     | string | 按状态筛选 |

---

### 孤儿弹幕回填（v1.9.0）

无活跃采集会话时收到的弹幕批次会落到 `danmaku/_orphan/` 兜底文件并登记
`orphan_pending` 记录，通过以下接口按时间戳区间匹配回填到历史会话。

#### GET /api/danmaku/orphan

孤儿弹幕记录列表。

**查询参数：**

| 参数     | 类型   | 说明                              |
| -------- | ------ | --------------------------------- |
| `status` | string | 状态筛选；缺省返回全部 `orphan_*` |
| `limit`  | number | 条数，默认 100，最大 500          |

#### POST /api/danmaku/orphan/reconcile/:recordId

触发单条孤儿弹幕的时间戳区间匹配回填。

**查询参数：**

| 参数      | 类型 | 说明                                     |
| --------- | ---- | ---------------------------------------- |
| `dry_run` | 0/1  | 只预览分桶结果，不落盘、不改状态         |
| `force`   | 0/1  | 忽略置信度阈值强制回填（人工确认后使用） |

置信度不足或无命中时返回 **HTTP 409**，`data` 内含分桶预览供人工判断。

#### POST /api/danmaku/orphan/reconcile-all

批量回填所有 `orphan_pending` 记录，支持 `dry_run` / `force`。

#### DELETE /api/danmaku/orphan/:recordId

人工丢弃某条孤儿弹幕：文件移动到 `danmaku/_discarded/` 归档（不硬删），状态置 `orphan_discarded`。

---

## AI 弹幕分析（v1.13.0）

对快手会话的弹幕 JSONL 做确定性统计高光检测 + LLM 语义总结，产出自包含 HTML/JSON 报告
（`VIDEO_DOWNLOAD_DIR/danmaku_analysis/{sessionId}.html|.json`）。
LLM API Key 由设置页双状态输入框配置（settings 表 `ai_analysis_api_key`，AES-256-GCM 密文入库，GET 脱敏展示），页面未配置时回落到环境变量 `AI_ANALYSIS_API_KEY`；明文不落日志/不进 API 响应。缺 key、解密失败或全链失败时自动降级为纯统计报告。

### GET /api/danmaku-analysis

分析记录列表（软删过滤，关联会话/房间，分页惯例同转码记录）。

**查询参数：**

| 参数     | 类型   | 说明                         |
| -------- | ------ | ---------------------------- |
| `status` | string | 按状态筛选                   |
| `limit`  | number | 每页条数，默认 50            |
| `page`   | number | 页码（传入时返回真实 total） |

状态取值：`pending` / `running` / `completed` / `failed` / `no_danmaku`。

---

### POST /api/danmaku-analysis/:sessionId

手动触发分析（异步受理，立即返回 `running`，进程内并发 2）。
需 `ai_analysis_enabled=true`；同一会话在跑时返回 **HTTP 409**。

**查询参数：**

| 参数    | 类型   | 说明                      |
| ------- | ------ | ------------------------- |
| `force` | string | `true` 时已完成场次也重算 |

---

### GET /api/danmaku-analysis/:sessionId

单场分析结果（高光点数组 `highlights` + 统计 `stats`（含 `series_10s` 曲线）+ 总结）。无记录返回 404。

---

### GET /api/danmaku-analysis/:sessionId/report

鉴权内联返回 HTML 报告（自包含，零 JS 零外链，可新窗口直接打开）。
路径一律由数字 sessionId 经 `getDanmakuAnalysisHtmlPath()` 唯一推导，不信任库内 `report_path`。

---

## 回放工具箱

> 回放工具箱已接通数据库、API、队列、前端工作台和快手回放客户端（`KuaishouReplayClient`）。`POST /api/replay/records/sync` 通过快手 `playback/list` API 拉取回放列表并自动 upsert；`extract` 步骤采用两级降级策略：先调用 `playback/detail` HTTP API 获取 playUrlV3，失败时自动降级到 Playwright 浏览器方案（`m3u8-extractor.js`）拦截网络 m3u8 流。快手访问态复用直播轮询的 `POLLING_KUAISHOU_COOKIE`。浏览器方案需配置 `REMOTE_BROWSER_WS_ENDPOINT`。回放下载、剪切和修复产物写入 `REPLAY_WORK_DIR`；未配置时默认使用 `VIDEO_DOWNLOAD_DIR` 同级的 `replay` 目录。

### GET /api/replay/principals

列出可处理回放的快手主播。后端从 `rooms.room_url` 中识别 `kuaishou.com` 主播 ID，并聚合 `replay_records` 最新状态。

### GET /api/replay/principals/:principalId/records

查询主播回放记录。

**查询参数：**

| 参数        | 类型   | 说明                                                |
| ----------- | ------ | --------------------------------------------------- |
| `page`      | number | 页码，默认 1                                        |
| `page_size` | number | 每页条数，默认 20，最大 100                         |
| `status`    | string | 状态筛选：`pending` / `extracted` / `downloaded` 等 |
| `date_from` | string | 按 `start_time` 起始时间筛选                        |
| `date_to`   | string | 按 `start_time` 结束时间筛选                        |

### GET /api/replay/records/:id

查询单条回放记录详情。

### POST /api/replay/records/sync

同步主播回放列表。

**请求体：**

| 参数           | 类型    | 必填 | 说明                     |
| -------------- | ------- | ---- | ------------------------ |
| `principal_id` | string  | 是   | 主播 ID                  |
| `count`        | number  | 否   | 拉取条数，默认 1         |
| `dry_run`      | boolean | 否   | 只验证参数，不写入数据库 |

失败返回 400，`message` 形如 `获取回放列表失败: API 响应格式异常 | HTTP 200 content-type=application/json bodyLen=57 structure={result:number,message:string} body="..."`——原因里带**脱敏后的响应结构摘要**（请求头不进入摘要，body 前缀按敏感键 denylist 把值替换为 `<redacted>`），用来区分风控页 / 限流 / 接口改版，详见 `docs/ARCHITECTURE.md`「回放列表响应摘要（脱敏）」。

### POST /api/replay/auto-trigger/scan

手动扫一轮「回放自动触发」（v1.15.0，会话模式 + 定时模式都会判定）。跳过会话模式的扫描周期取号（`replay_auto_trigger_scan_interval_seconds`），但仍受全局总开关 `replay_auto_trigger_enabled` 约束——总开关关闭时返回 `{"skipped":"disabled"}`，这是不发版一键停机的入口。若看门狗已有任一种扫描运行中，返回 `{"skipped":"running"}`，不并发调用外部接口。响应逐个主播给出判定原因（会话模式：`no_room` / `live` / `no_session` / `sync_error` / `nothing_to_do` / 入队计数；定时模式在 `scheduled` 数组里给出 `not_due` / `already_ran` / `live` / `sync_error` / 入队计数），便于定位是哪一环没命中。

**响应示例：**

```json
{
  "status": "ok",
  "data": {
    "principals": [{ "principal_id": "3xhpa8nk4a7xdg6", "enqueued": 1, "skipped": 0, "sessions": 1 }]
  }
}
```

### POST /api/replay/records/mark-completed

手动将一批回放记录标记为已完成。

**请求体：**

| 参数  | 类型     | 必填 | 说明             |
| ----- | -------- | ---- | ---------------- |
| `ids` | number[] | 是   | 回放记录 ID 列表 |

响应中的 `data.updated` 为已更新记录，`data.missing_ids` 为未找到的 ID。

### POST /api/replay/records/:id/actions/:action

将单条回放加入处理队列。

**动作：** `extract`、`download`、`cut`、`fix`、`upload`、`all`。

请求体可传：

| 字段    | 类型    | 必填 | 说明                                                                                                                                                                        |
| ------- | ------- | ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `force` | boolean | 否   | 是否强制重跑。默认 `false`；`all` 会复用已有 m3u8、下载文件或切片产物，只继续后续步骤。传 `true` 时从提取/下载开始覆盖执行，下载步骤会向 yt-dlp 传递 `--force-overwrites`。 |

### POST /api/replay/records/:id/cancel

取消正在运行的回放处理任务。后端会向当前子进程发送 `SIGTERM`，必要时升级为 `SIGKILL`，并将记录状态更新为 `cancelled`。

### GET /api/replay/tasks

查询回放处理队列状态。

**返回：**

```json
{
  "status": "ok",
  "data": {
    "queue_length": 0,
    "processing": 0,
    "concurrency": 1,
    "active": []
  }
}
```

### POST /api/replay/tasks/enqueue

按主播批量加入最近的未完成回放处理任务。

非强制入队会跳过已完成、已备份、已在队列中、正在处理、正在上传或已有成功投稿记录的回放，避免 `replay_cron` 与手动全流程重复触发同一回放投稿。

**请求体：**

| 参数             | 类型    | 必填 | 说明                   |
| ---------------- | ------- | ---- | ---------------------- |
| `principal_id`   | string  | 是   | 主播 ID                |
| `count`          | number  | 否   | 入队数量，默认 1       |
| `skip_completed` | boolean | 否   | 跳过已投稿/已备份记录  |
| `dry_run`        | boolean | 否   | 只返回候选记录，不入队 |

### GET /api/replay/principals/:principalId/uploads

查询主播回放投稿记录。支持分页。

**参数（Query）：**

| 参数      | 类型    | 必填 | 说明                        |
| --------- | ------- | ---- | --------------------------- |
| page      | integer | 否   | 页码，默认 1                |
| page_size | integer | 否   | 每页条数，默认 20，上限 100 |

**响应结构：**

```json
{
  "status": "ok",
  "data": [ ... ],
  "total": 80,
  "page": 1,
  "page_size": 20
}
```

**`data` 字段说明：**

| 字段             | 类型           | 说明              |
| ---------------- | -------------- | ----------------- |
| id               | integer        | 投稿记录 ID       |
| replay_record_id | integer        | 关联的回放记录 ID |
| status           | string         | 投稿状态          |
| bv_id            | string \| null | Bilibili BV 号    |
| title            | string         | 投稿标题          |
| created_at       | datetime       | 创建时间          |

**示例：**

```bash
curl http://127.0.0.1:1123/api/replay/principals/kuaishou_123/uploads?page=1&page_size=20
```

### GET /api/replay/principals/:principalId/settings

查询主播级回放配置。默认值来自全局 `settings` 表。

### PUT /api/replay/principals/:principalId/settings

更新主播级配置。允许字段：`principal_name`、`upload_template_id`、`auto_upload`、`auto_trigger`、`auto_trigger_schedule`、`max_count_per_run`。

- `auto_trigger`（v1.15.0）：该主播**下播后**是否自动同步快手回放并入队，默认 `false`。粒度为**主播**而非房间——回放数据按 `principal_id` 存放，同一主播多房间合并到同一个 principal。生效还要求全局总开关 `replay_auto_trigger_enabled=true`（总开关强制覆盖所有主播；该总开关在「全局设置 → 回放设置」页维护，主播级开关在此页维护）。
- `auto_trigger_schedule`（v1.15.0）：定时拉取回放的 cron 五字段（分 时 日 月 周，按服务器时区，支持 `*` / `n` / `a-b` / `*/n` / 列表），空 = 不启用。到点同步最近 `max_count_per_run` 条并把未完成的入队，**不需要录制直播**——面向只想要回放一条龙的主播。可与 `auto_trigger` 同时开启（下播触发 + 定时兜底）。

---

## 文件管理

> 文件管理模块提供磁盘文件的安全删除能力。核心流程：查询文件列表 → 生成删除计划（dry-run）→ 确认执行异步删除 → 轮询任务进度。删除操作需要 `confirm: true` 二次确认，并通过审计日志记录所有操作。

每个 `recording_files` HLS 目录对应一条 `managed_files` 记录，`source_id` 为精确的录制文件
ID，`group_id` 为会话 ID。HLS 目录大小递归汇总目录内文件，不包含目录项自身大小。手动删除
与保留期删除共用相同的路径校验、生命周期变更和审计逻辑。

### GET /api/files/summary

磁盘空间概览：各目录占用 + 总计 + 可清理预估。

**返回：**

```json
{
  "status": "ok",
  "data": {
    "total_size": 107374182400,
    "categories": {
      "recording": { "count": 50, "size": 85899345920 },
      "hls": { "count": 30, "size": 21474836480 }
    },
    "safe_to_delete_size": 10737418240
  }
}
```

### GET /api/files

文件列表（分页、筛选）。

**参数（Query）：**

| 参数           | 类型    | 必填 | 说明                                         |
| -------------- | ------- | ---- | -------------------------------------------- |
| type           | string  | 否   | 文件类型（如 `video`、`subtitle`）           |
| category       | string  | 否   | 文件分类（如 `recording`、`hls`、`danmaku`） |
| status         | string  | 否   | 状态：`active` / `deleted` / `missing`       |
| exists_on_disk | boolean | 否   | 磁盘是否存在                                 |
| safe_to_delete | boolean | 否   | 是否可安全删除                               |
| ext            | string  | 否   | 扩展名筛选（如 `.mp4`、`.ts`）               |
| min_size       | integer | 否   | 最小文件大小（字节）                         |
| start_date     | string  | 否   | 起始日期，格式 `YYYY-MM-DD`                  |
| end_date       | string  | 否   | 结束日期，格式 `YYYY-MM-DD`                  |
| session_id     | integer | 否   | 按会话 ID 筛选                               |
| search         | string  | 否   | 文件名搜索                                   |
| page           | integer | 否   | 页码，默认 1                                 |
| limit          | integer | 否   | 每页条数，默认 50                            |
| sort           | string  | 否   | 排序字段（如 `file_size`、`mtime`）          |

**返回：**

```json
{
  "status": "ok",
  "data": [
    {
      "id": 1,
      "category": "recording",
      "file_type": "video",
      "file_path": "/data/videos/session_42/file.mp4",
      "file_name": "file.mp4",
      "file_size": 524288000,
      "exists_on_disk": true,
      "safe_to_delete": true,
      "mtime": "2026-06-20T10:00:00.000Z"
    }
  ],
  "total": 100,
  "page": 1,
  "limit": 50
}
```

### GET /api/files/:id

文件详情。

**返回：**

```json
{
  "status": "ok",
  "data": {
    "id": 1,
    "category": "recording",
    "file_type": "video",
    "source_table": "recording_files",
    "source_id": 101,
    "file_path": "/data/videos/session_42/file.mp4",
    "file_name": "file.mp4",
    "extension": ".mp4",
    "file_size": 524288000,
    "exists_on_disk": true,
    "safe_to_delete": true,
    "delete_block_reason": null,
    "mtime": "2026-06-20T10:00:00.000Z",
    "created_at": "2026-06-20T10:00:00.000Z"
  }
}
```

### POST /api/files/delete-plan

生成删除计划（dry-run）。不实际删除文件，仅返回预估结果。

**请求体：**

| 参数     | 类型     | 必填 | 说明                      |
| -------- | -------- | ---- | ------------------------- |
| file_ids | number[] | 否   | 文件 ID 列表              |
| filters  | object   | 否   | 筛选条件（同 GET /files） |

> `file_ids` 和 `filters` 至少提供一个。`file_ids` 最多 200 个。

**返回：**

```json
{
  "status": "ok",
  "data": {
    "plan_id": "plan_abc123",
    "files": [{ "id": 1, "file_name": "file.mp4", "file_size": 524288000, "safe_to_delete": true }],
    "total_files": 1,
    "estimated_release_size": 524288000,
    "warnings": []
  }
}
```

### POST /api/files/delete

执行异步删除。需要 `plan_id` + `confirm: true`。立即返回 `task_id`，前端通过 `GET /files/delete-tasks/:taskId` 轮询进度。

**请求体：**

| 参数    | 类型    | 必填 | 说明          |
| ------- | ------- | ---- | ------------- |
| plan_id | string  | 是   | 删除计划 ID   |
| confirm | boolean | 是   | 必须为 `true` |

**返回：**

```json
{
  "status": "ok",
  "data": {
    "task_id": "task_xyz789",
    "status": "processing",
    "total_files": 5,
    "processed": 0
  }
}
```

### GET /api/files/delete-tasks/:taskId

查询删除任务进度。

**返回：**

```json
{
  "status": "ok",
  "data": {
    "task_id": "task_xyz789",
    "status": "completed",
    "total_files": 5,
    "processed": 5,
    "succeeded": 4,
    "failed": 1,
    "errors": [{ "file_id": 3, "error": "文件不存在" }]
  }
}
```

### POST /api/files/:id/delete

单文件同步删除。直接删除指定文件并记录审计日志。

**返回：**

```json
{
  "status": "ok",
  "data": {
    "file_id": 1,
    "deleted": true,
    "released_size": 524288000
  }
}
```

### POST /api/files/scan

触发全量文件扫描。扫描所有已跟踪目录，同步磁盘状态到 `managed_files` 表。

**返回：**

```json
{
  "status": "ok",
  "data": {
    "scanned": 150,
    "added": 5,
    "updated": 10,
    "missing": 2
  }
}
```
