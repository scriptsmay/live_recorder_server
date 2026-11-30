const fs = require('fs');
const path = require('path');
const pool = require('../../../db/index');
const DataService = require('../../../services/DataService');
const { getDanmakuJsonlPath, getOrphanDanmakuPath } = require('../../utils/tool');
const { detectPlatform } = require('../../utils/platform-detector');
const { normalizeRoomUrl } = require('../../utils/room-url');
const { supportsExtensionDanmaku } = require('../../utils/danmaku-platforms');
const { createDanmakuClient } = require('./client/DanmakuClientFactory');

// 原生弹幕客户端攒批参数：500ms 或 20 条，先到先触发
const NATIVE_FLUSH_INTERVAL_MS = 500;
const NATIVE_FLUSH_MAX_EVENTS = 20;

/**
 * v1.15.0：全局弹幕开关改用 danmaku_enabled（语义准确）。
 * kuaishou_danmaku_enabled 保留为兼容回退，下版本弃用。
 * 新键存在时（哪怕是 'false'）以新键为准，避免旧值让新设置失效。
 */
async function isGlobalDanmakuEnabled() {
  const newKey = await DataService.getSetting('danmaku_enabled', null);
  if (newKey !== null && newKey !== undefined && newKey !== '') {
    return newKey === 'true';
  }
  const legacy = await DataService.getSetting('kuaishou_danmaku_enabled', 'false');
  return legacy === 'true';
}

/**
 * DanmakuRecorder — 弹幕录制器
 *
 * 职责：
 * 1. 接收 Chrome Extension 推送的弹幕事件
 * 2. 将弹幕写入 VIDEO_DOWNLOAD_DIR/danmaku/[sessionId].jsonl（每行一条标准化事件）
 * 3. 管理 danmaku_capture_records 数据库记录
 * 4. 在录制结束时停止采集并标记状态
 */
class DanmakuRecorder {
  constructor() {
    // 活跃的采集会话：roomUrl -> { sessionId, captureId, fd, startedAt, eventCount, rawPath }
    this.activeSessions = new Map();
    // 每个房间的串行队列：保证 startCapture 与 stopCapture 不交错执行
    this._roomQueues = new Map();
  }

  /**
   * 按 roomUrl 串行执行异步任务。
   *
   * 录制结束的 stopCapture 与下一次 notify 触发的 startCapture 之间存在竞态：
   * 若两者交错，旧 stop 可能关掉新 fd、用旧计数覆盖被复用的采集记录并删除新会话。
   * 串行化后同一房间的 start/stop 严格按调用顺序执行。
   *
   * @param {string} roomUrl
   * @param {Function} fn
   * @returns {Promise<*>}
   * @private
   */
  _runSerialized(roomUrl, fn) {
    const prev = this._roomQueues.get(roomUrl) || Promise.resolve();
    const next = prev.then(fn, fn);
    this._roomQueues.set(roomUrl, next);
    // 队列尾部完成后清理，避免 Map 无限增长（仅当自己仍是尾部时）
    next
      .catch(() => {})
      .then(() => {
        if (this._roomQueues.get(roomUrl) === next) this._roomQueues.delete(roomUrl);
      });
    return next;
  }

  /**
   * 启动弹幕采集
   * 在录制会话启动时调用，创建 danmaku_capture_records 并打开 JSONL 文件
   *
   * JSONL 路径由 sessionId 唯一推导（v1.8.0 起集中扁平存放），调用方无需传目录。
   *
   * @param {Object} params
   * @param {number} params.sessionId - 录制会话 ID
   * @param {number} params.roomId - 房间 ID
   * @param {string} params.roomUrl - 房间 URL（直播间地址）
   * @param {string} params.platform - 平台（默认 kuaishou）
   * @param {number} [params.recordingStartedAt] - 录制（FFmpeg）启动时间戳（epoch ms），用于对齐视频时间轴
   * @returns {Promise<number|null>} capture_id 或 null（未启用时）
   */
  startCapture(params) {
    return this._runSerialized(params.roomUrl, () => this._startCapture(params));
  }

  /**
   * startCapture 的实际实现（由 _runSerialized 保证串行）
   * @private
   */
  async _startCapture({
    sessionId,
    roomId,
    roomUrl,
    platform = 'kuaishou',
    recordingStartedAt,
    extensionDanmakuEnabled = false,
  }) {
    // 房间级开关只对扩展采集平台生效：其他平台开启后既不会有扩展推送，
    // 也不应在这里凭空创建空的采集记录与 JSONL 文件。
    const extensionPlatformAllowed = extensionDanmakuEnabled && supportsExtensionDanmaku(platform);
    const enabled = await isGlobalDanmakuEnabled();
    if (!enabled && !extensionPlatformAllowed) {
      return null;
    }

    // 幂等：同一房间同一录制会话已有活跃采集时直接复用。
    // 录制中动态开启（PUT /rooms/:id）与 RecorderService 启动可能并发触发
    // startCapture，重复执行会打开第二个 fd 并覆盖 activeSessions 条目，泄漏旧 fd。
    const activeSession = this.activeSessions.get(roomUrl);
    if (activeSession && String(activeSession.sessionId) === String(sessionId)) {
      return activeSession.captureId;
    }

    let rawPath;
    try {
      rawPath = getDanmakuJsonlPath(sessionId);
    } catch (err) {
      console.warn(`[DanmakuRecorder] 无法确定弹幕路径，跳过采集: ${err.message}`);
      return null;
    }

    // 确保集中目录存在
    const danmakuDir = path.dirname(rawPath);
    if (!fs.existsSync(danmakuDir)) {
      fs.mkdirSync(danmakuDir, { recursive: true });
    }

    try {
      // 同一 session_id + raw_path 只保留一个采集记录：
      // 续播时复用既有记录（改回 recording、清空 ended_at），避免同一 JSONL 对应多条记录，
      // 导致统计重复与时间轴基准漂移。
      const existing = await pool.query(
        `SELECT id, event_count
         FROM danmaku_capture_records
         WHERE session_id = $1 AND raw_path = $2 AND deleted_at IS NULL
         ORDER BY id DESC LIMIT 1`,
        [sessionId, rawPath]
      );

      let captureId;
      let initialEventCount = 0;
      let startedAt;

      if (existing.rows.length > 0) {
        const reused = existing.rows[0];
        captureId = reused.id;
        initialEventCount = reused.event_count || 0;

        await pool.query(
          `UPDATE danmaku_capture_records
           SET status = 'recording', ended_at = NULL, error = ''
           WHERE id = $1`,
          [captureId]
        );

        // 时间轴锚定：必须使用 recording_sessions 初始创建时的 started_at，
        // 而非续播 FFmpeg 的启动时间，确保 JSONL 中 ts_ms 跨续播严格单调、对齐视频时间轴。
        // started_at 是无时区 TIMESTAMP，epoch 必须在 SQL 内按数据库时区换算；
        // 禁止 new Date(row.started_at).getTime()（见 docs/DB.md 时区约定）。
        const sessionRes = await pool.query(
          `SELECT EXTRACT(EPOCH FROM (started_at AT TIME ZONE current_setting('TimeZone'))) * 1000 AS started_ms
           FROM recording_sessions WHERE id = $1`,
          [sessionId]
        );
        const originalStartedMs = Number(sessionRes.rows[0]?.started_ms);
        startedAt =
          Number.isFinite(originalStartedMs) && originalStartedMs > 0
            ? Math.round(originalStartedMs)
            : recordingStartedAt || Date.now();

        console.log(
          `[DanmakuRecorder] 复用采集记录: capture_id=${captureId}, session=${sessionId}, ` +
            `已采 ${initialEventCount} 条, 时间轴基准=${new Date(startedAt).toISOString()}`
        );
      } else {
        const result = await pool.query(
          `INSERT INTO danmaku_capture_records (session_id, room_id, platform, status, raw_path, started_at)
           VALUES ($1, $2, $3, 'recording', $4, NOW())
           RETURNING id`,
          [sessionId, roomId, platform, rawPath]
        );
        captureId = result.rows[0].id;
        // 首次采集优先使用录制（FFmpeg）启动时间，使 ts_ms 对齐视频时间轴
        startedAt = recordingStartedAt || Date.now();
      }

      // 打开文件描述符（追加模式）
      const fd = fs.openSync(rawPath, 'a');

      this.activeSessions.set(roomUrl, {
        sessionId,
        captureId,
        fd,
        recordingStartedAt: startedAt,
        startedAt, // sessionStartMs 别名，供 _normalizeEvent 批量处理用
        // 复用记录时继承既有总数；stopCapture() 统一写回累加后的全局总数
        eventCount: initialEventCount,
        rawPath,
      });

      console.log(`[DanmakuRecorder] 采集启动: capture_id=${captureId}, session=${sessionId}, file=${rawPath}`);

      // v1.10.0：服务端原生弹幕客户端（平台白名单门控），失败绝不影响录制与采集主流程
      this._startNativeClientIfNeeded(roomUrl, platform);

      return captureId;
    } catch (err) {
      console.error('[DanmakuRecorder] 启动采集失败:', err.message);
      return null;
    }
  }

  /**
   * 按环境变量白名单启动服务端原生弹幕客户端（v1.10.0）
   *
   * DANMAKU_NATIVE_PLATFORMS（逗号分隔平台名，默认空 = 全关）。
   * 门控放在这里（而非 RecorderService 钩子）对上层完全透明：白名单外行为与
   * 既有扩展推送路径完全一致。客户端任何异常只影响弹幕采集自身。
   *
   * @param {string} roomUrl
   * @param {string} platform - 录制平台（room.polling_platform）
   * @private
   */
  _startNativeClientIfNeeded(roomUrl, platform) {
    const whitelist = (process.env.DANMAKU_NATIVE_PLATFORMS || '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    if (!whitelist.includes(String(platform || '').toLowerCase())) {
      return;
    }

    const session = this.activeSessions.get(roomUrl);
    if (!session) return;

    try {
      const client = createDanmakuClient(platform, {
        roomUrl,
        onEvent: (event) => this._onNativeEvent(roomUrl, event),
      });
      if (!client) {
        console.warn(`[DanmakuRecorder] 平台 ${platform} 无原生弹幕客户端实现，跳过`);
        return;
      }
      session.nativeClient = client;
      session.pendingEvents = [];
      session.flushTimer = null;
      client.start();
    } catch (err) {
      console.warn(`[DanmakuRecorder] 原生弹幕客户端启动失败(不影响录制): ${err.message}`);
    }
  }

  /**
   * 原生客户端事件入口：攒批后走内存调用 writeBatch（不走本机 HTTP）
   * @private
   */
  _onNativeEvent(roomUrl, event) {
    const session = this.activeSessions.get(roomUrl);
    if (!session) return; // 会话已收口，丢弃（orphan 语义不适用于进程内路径）
    session.pendingEvents.push(event);
    if (session.pendingEvents.length >= NATIVE_FLUSH_MAX_EVENTS) {
      this._flushNativeEvents(roomUrl);
      return;
    }
    if (!session.flushTimer) {
      session.flushTimer = setTimeout(() => {
        session.flushTimer = null;
        this._flushNativeEvents(roomUrl);
      }, NATIVE_FLUSH_INTERVAL_MS);
      // 不阻塞进程退出
      if (typeof session.flushTimer.unref === 'function') {
        session.flushTimer.unref();
      }
    }
  }

  /**
   * 把攒批缓冲的事件写入 JSONL（经 _normalizeEvent 对齐视频时间轴）
   * @private
   */
  _flushNativeEvents(roomUrl) {
    const session = this.activeSessions.get(roomUrl);
    if (!session) return;
    if (session.flushTimer) {
      clearTimeout(session.flushTimer);
      session.flushTimer = null;
    }
    if (!session.pendingEvents || session.pendingEvents.length === 0) return;
    const events = session.pendingEvents;
    session.pendingEvents = [];
    this.writeBatch(roomUrl, events).catch((err) => {
      console.warn(`[DanmakuRecorder] 原生弹幕批次写入失败: ${err.message}`);
    });
  }

  /**
   * 销毁会话关联的原生客户端并冲刷攒批缓冲
   * @private
   */
  _teardownNativeClient(roomUrl) {
    const session = this.activeSessions.get(roomUrl);
    if (!session) return;
    if (session.nativeClient) {
      try {
        session.nativeClient.destroy('capture stopped');
      } catch (err) {
        console.warn(`[DanmakuRecorder] 原生弹幕客户端销毁失败: ${err.message}`);
      }
      session.nativeClient = null;
    }
    this._flushNativeEvents(roomUrl);
  }

  /**
   * 接收批量弹幕事件并写入 JSONL
   *
   * 无活跃采集会话时不再静默丢弃：落到孤儿弹幕文件并登记
   * `status='orphan_pending'` 记录，后续由 OrphanDanmakuReconciler 按时间戳回填。
   * 返回的 `error='no_active_session'` 仍然保留，路由层据此回 HTTP 409，
   * 让扩展保留自己的缓冲区——两端各留一份，任一侧失效都不丢数据。
   *
   * @param {string} roomUrl - 房间 URL
   * @param {Array} events - 标准化事件数组
   * @returns {Promise<{ written: number, error: string|null, orphan?: Object|null }>}
   */
  async writeBatch(roomUrl, events) {
    const normalizedUrl = typeof roomUrl === 'string' ? normalizeRoomUrl(roomUrl) : roomUrl;
    const session =
      this.activeSessions.get(roomUrl) ||
      (normalizedUrl && normalizedUrl !== roomUrl ? this.activeSessions.get(normalizedUrl) : null) ||
      this._findSessionByNormalizedUrl(normalizedUrl);
    if (!session) {
      const orphan = await this._writeOrphanBatch(normalizedUrl || roomUrl, events);
      return { written: 0, error: 'no_active_session', orphan };
    }

    if (!Array.isArray(events) || events.length === 0) {
      return { written: 0, error: null };
    }

    let written = 0;
    const lines = [];
    const batchArrivalBase = Date.now();

    for (let i = 0; i < events.length; i++) {
      try {
        const event = events[i];
        // 为缺少合法时间戳的事件分配递增的到达时间，避免同批次全部相同
        const hasValidTs =
          (typeof event.ts_ms === 'number' && event.ts_ms > 0) ||
          (typeof event.ts_abs_ms === 'number' && event.ts_abs_ms > 0);
        if (!hasValidTs) {
          event._receivedAt = batchArrivalBase + i;
        }
        const record = this._normalizeEvent(event, session.startedAt);
        lines.push(JSON.stringify(record));
        written++;
      } catch (err) {
        // 单条事件解析失败不影响其他
      }
    }

    if (lines.length === 0) {
      return { written: 0, error: null };
    }

    try {
      const data = lines.join('\n') + '\n';
      fs.writeSync(session.fd, data);
      session.eventCount += written;
      return { written, error: null };
    } catch (err) {
      console.error('[DanmakuRecorder] 写入 JSONL 失败:', err.message);
      return { written: 0, error: err.message };
    }
  }

  /**
   * 停止弹幕采集
   * 关闭文件描述符并更新数据库记录
   *
   * 与 startCapture 共用房间串行队列，且以 **录制会话 ID** 做身份校验：
   * 只有当前活跃采集仍属于入参对应的录制会话时才收口，避免旧 stop 覆盖已被
   * 新会话复用/接管的记录。
   *
   * 注意：这里比较的是 `recording_sessions.id`（调用方持有的 sessionId），
   * 不是 `danmaku_capture_records.id`（内部 captureId，独立序列）。两者不可混用。
   *
   * @param {string} roomUrl - 房间 URL
   * @param {Object} [options]
   * @param {string|number|null} [options.sessionId] - 期望停止的录制会话 ID（不匹配则不做任何写入）
   * @returns {Promise<{ captureId: number|null, eventCount: number }>}
   */
  stopCapture(roomUrl, options = {}) {
    return this._runSerialized(roomUrl, () => this._stopCapture(roomUrl, options));
  }

  /**
   * stopCapture 的实际实现（由 _runSerialized 保证串行）
   * @private
   */
  async _stopCapture(roomUrl, { sessionId: expectedSessionId = null } = {}) {
    const session = this.activeSessions.get(roomUrl);
    if (!session) {
      return { captureId: null, eventCount: 0 };
    }
    // 身份校验：房间已被另一录制会话接管时，旧 stop 不得收口
    if (expectedSessionId !== null && String(session.sessionId) !== String(expectedSessionId)) {
      console.warn(
        `[DanmakuRecorder] 跳过过期停止请求: room=${roomUrl}, expected_session=${expectedSessionId}, active_session=${session.sessionId}`
      );
      return { captureId: null, eventCount: 0 };
    }

    // 先停原生客户端并冲刷攒批缓冲，保证尾部弹幕落盘
    this._teardownNativeClient(roomUrl);

    // 关闭文件描述符
    try {
      fs.closeSync(session.fd);
    } catch (err) {
      console.warn('[DanmakuRecorder] 关闭文件描述符失败:', err.message);
    }

    // 更新数据库记录
    try {
      await pool.query(
        `UPDATE danmaku_capture_records
         SET status = 'completed', ended_at = NOW(), event_count = $1
         WHERE id = $2`,
        [session.eventCount, session.captureId]
      );
    } catch (err) {
      console.error('[DanmakuRecorder] 更新采集记录失败:', err.message);
    }

    console.log(`[DanmakuRecorder] 采集停止: capture_id=${session.captureId}, 共 ${session.eventCount} 条事件`);

    const captureId = session.captureId;
    const eventCount = session.eventCount;
    // 仅删除仍是本对象的条目：串行队列下不会被替换，双保险防外部直接改写
    if (this.activeSessions.get(roomUrl) === session) {
      this.activeSessions.delete(roomUrl);
    }

    return { captureId, eventCount };
  }

  /**
   * 标记采集失败
   *
   * @param {string} roomUrl - 房间 URL
   * @param {string} error - 错误信息
   */
  async failCapture(roomUrl, error) {
    const session = this.activeSessions.get(roomUrl);
    if (!session) return;

    this._teardownNativeClient(roomUrl);

    try {
      fs.closeSync(session.fd);
    } catch (_) {}

    try {
      await pool.query(
        `UPDATE danmaku_capture_records
         SET status = 'failed', ended_at = NOW(), event_count = $1, error = $2
         WHERE id = $3`,
        [session.eventCount, error, session.captureId]
      );
    } catch (err) {
      console.error('[DanmakuRecorder] 标记采集失败:', err.message);
    }

    this.activeSessions.delete(roomUrl);
  }

  /**
   * 检查指定房间是否有活跃的弹幕采集
   *
   * @param {string} roomUrl - 房间 URL
   * @returns {boolean}
   */
  isCapturing(roomUrl) {
    if (this.activeSessions.has(roomUrl)) return true;
    const normalizedUrl = normalizeRoomUrl(roomUrl);
    return Boolean(this._findSessionByNormalizedUrl(normalizedUrl));
  }

  /**
   * 获取活跃的采集信息
   *
   * @param {string} roomUrl - 房间 URL
   * @returns {Object|null}
   */
  getSession(roomUrl) {
    return this.activeSessions.get(roomUrl) || null;
  }

  /**
   * 按规范化后的房间 URL 反查活跃采集会话
   *
   * 会话键来自 `rooms.room_url`，可能仍是搜索非规范形式（短链、带 dynpath 段或分享参数），
   * 而扩展推送的 URL 形式并不固定。活跃会话数受下载线程池上限约束，线性扫描成本可忽略。
   *
   * @param {string} normalizedUrl
   * @returns {Object|null}
   * @private
   */
  _findSessionByNormalizedUrl(normalizedUrl) {
    if (!normalizedUrl || typeof normalizedUrl !== 'string') return null;
    for (const [key, session] of this.activeSessions) {
      if (normalizeRoomUrl(key) === normalizedUrl) return session;
    }
    return null;
  }

  /**
   * 获取所有活跃采集的统计信息
   *
   * @returns {Array}
   */
  getActiveStats() {
    const stats = [];
    for (const [roomUrl, session] of this.activeSessions) {
      stats.push({
        room_url: roomUrl,
        session_id: session.sessionId,
        capture_id: session.captureId,
        event_count: session.eventCount,
        started_at: session.startedAt,
        uptime_ms: Date.now() - session.startedAt,
      });
    }
    return stats;
  }

  /**
   * 标准化单条事件
   * 确保 ts_ms 基于录制启动时间的相对偏移，同时保留 ts_abs_ms 供下游对齐校验
   *
   * 时间戳优先级：
   * 1. event.ts_abs_ms — Extension 端捕获时记录的绝对时间戳（最优）
   * 2. event.ts_ms     — 相对或绝对时间戳（> 0 时视为合法）
   * 3. event._receivedAt — writeBatch 分配的到达时间戳（兜底）
   * 4. Date.now()       — 最终兜底
   *
   * 输出字段：
   * - ts_ms: 相对于录制启动时间的毫秒偏移（直接对齐视频时间轴）
   * - ts_abs_ms: 浏览器端原始绝对时间戳（epoch ms），用于跨时钟校验
   */
  _normalizeEvent(event, sessionStartMs) {
    let tsAbs;
    if (typeof event.ts_abs_ms === 'number' && event.ts_abs_ms > 0) {
      tsAbs = event.ts_abs_ms;
    } else if (typeof event.ts_ms === 'number' && event.ts_ms > 0) {
      tsAbs = event.ts_ms;
    } else if (typeof event._receivedAt === 'number' && event._receivedAt > 0) {
      tsAbs = event._receivedAt;
    } else {
      tsAbs = Date.now();
    }
    const tsRelative = sessionStartMs > 0 ? Math.max(0, tsAbs - sessionStartMs) : tsAbs;

    const record = {
      ts_ms: tsRelative,
      ts_abs_ms: tsAbs,
      type: event.type || 'unknown',
    };

    switch (event.type) {
      case 'comment':
        record.username = String(event.user || event.username || '').slice(0, 64);
        record.user_id = String(event.userId || event.user_id || '');
        record.text = String(event.text || '').slice(0, 512);
        break;
      case 'gift':
        record.username = String(event.user || event.username || '').slice(0, 64);
        record.user_id = String(event.userId || event.user_id || '');
        record.gift_name = String(event.giftName || '').slice(0, 64);
        record.count = Math.max(1, parseInt(event.count, 10) || 1);
        break;
      case 'like':
        record.count = parseInt(event.count, 10) || 0;
        break;
      default:
        record.raw = event.raw || event;
    }

    return record;
  }

  /**
   * 兜底写入：无活跃采集会话时把整批弹幕落到孤儿文件（兜底写入侧）
   *
   * 之所以在这里同时写文件 + 建 DB 记录：
   * - 文件保证"最坏兜底"—— 即使 DB 事务失败，数据仍能人工从磁盘恢复
   * - DB 记录承担索引 + 回填状态机 —— OrphanDanmakuReconciler 逐条按时间戳分桶
   *   到重叠的历史 recording_sessions，需要 room_url 和时间范围来一次 SQL 定位候选
   *
   * 首行 `_meta` 用于追溯（同一天同一房间的多批共享一个文件，各批的 `_meta`
   * 前缀虽然重复，但足以在人工审阅时看出批次分界）。
   *
   * 幂等/去重不在写入阶段处理，留给回填阶段（避免这里做数据库检查拖慢热路径）。
   *
   * @param {string} roomUrl - 房间 URL
   * @param {Array} events - 原始事件数组
   * @returns {Promise<Object|null>} 孤儿记录摘要 `{ id, raw_path, event_count, ts_min, ts_max }` 或 null（失败/未启用）
   * @private
   */
  async _writeOrphanBatch(roomUrl, events) {
    const enabled = await isGlobalDanmakuEnabled();
    if (!enabled) {
      let room = null;
      try {
        room = await DataService.getRoomByUrl(roomUrl);
        // ADR-021：小红书目标以个人主页入库，扩展推送的是本场直播地址。
        if (!room) {
          const liveRes = await pool.query(
            'SELECT extension_danmaku_enabled FROM rooms WHERE live_url = $1 AND deleted_at IS NULL ORDER BY id DESC LIMIT 1',
            [roomUrl]
          );
          room = liveRes.rows[0] || null;
        }
      } catch (err) {
        // 查询失败时按房间已开启处理：孤儿文件是最坏兜底，宁可多落一份也不丢数据
        console.warn('[DanmakuRecorder] 查询房间弹幕开关失败，按已开启处理以保留孤儿数据:', err.message);
        room = { extension_danmaku_enabled: true };
      }
      if (room?.extension_danmaku_enabled !== true) {
        // 采集未启用时不需要落孤儿：扩展本不该向后端推
        return null;
      }
    }
    if (!roomUrl || !Array.isArray(events) || events.length === 0) {
      return null;
    }

    // 标准化事件（sessionStartMs=0 让 ts_ms 保留绝对值，回填时会按目标 session 重算）
    const batchArrivalBase = Date.now();
    const records = [];
    let tsMin = Number.POSITIVE_INFINITY;
    let tsMax = Number.NEGATIVE_INFINITY;
    for (let i = 0; i < events.length; i++) {
      try {
        const event = events[i];
        const hasValidTs =
          (typeof event.ts_ms === 'number' && event.ts_ms > 0) ||
          (typeof event.ts_abs_ms === 'number' && event.ts_abs_ms > 0);
        if (!hasValidTs) {
          event._receivedAt = batchArrivalBase + i;
        }
        const rec = this._normalizeEvent(event, 0);
        records.push(rec);
        if (rec.ts_abs_ms < tsMin) {
          tsMin = rec.ts_abs_ms;
        }
        if (rec.ts_abs_ms > tsMax) {
          tsMax = rec.ts_abs_ms;
        }
      } catch (_) {}
    }
    if (records.length === 0) {
      return null;
    }

    let rawPath;
    try {
      rawPath = getOrphanDanmakuPath(roomUrl, new Date(batchArrivalBase));
    } catch (err) {
      console.warn('[DanmakuRecorder] 生成孤儿弹幕路径失败:', err.message);
      return null;
    }

    try {
      const dir = path.dirname(rawPath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      // _meta 首行仅在新建文件时写入，避免重复
      const isNewFile = !fs.existsSync(rawPath);
      const lines = [];
      if (isNewFile) {
        lines.push(
          JSON.stringify({
            _meta: {
              room_url: roomUrl,
              received_at: batchArrivalBase,
              schema: 'orphan-v1',
            },
          })
        );
      }
      for (const rec of records) {
        lines.push(JSON.stringify(rec));
      }
      fs.appendFileSync(rawPath, lines.join('\n') + '\n');
    } catch (err) {
      console.error('[DanmakuRecorder] 写入孤儿弹幕文件失败:', err.message);
      return null;
    }

    // 建/并 DB 记录（失败不影响文件已落盘 —— 文件是最坏兜底）
    //
    // 同一天同一房间的多批弹幕共享一个 raw_path（见 getOrphanDanmakuPath 按天分片），
    // 因此这里对 (raw_path, status='orphan_pending') 做合并写：命中已有待回填记录时
    // 累加 event_count、扩展 started_at/ended_at 区间，而不是每批新建一行。
    // 扩展收到 409 会持续重发同批数据，若每次都 INSERT，单房间可在短时间内堆出大量
    // 重复的 orphan 记录，回填列表会被淹没。
    let orphanId = null;
    try {
      const startedAt = new Date(tsMin).toISOString();
      const endedAt = new Date(tsMax).toISOString();
      const merged = await pool.query(
        `UPDATE danmaku_capture_records
         SET event_count = COALESCE(event_count, 0) + $1,
             started_at = LEAST(started_at, $2::timestamptz),
             ended_at = GREATEST(ended_at, $3::timestamptz)
         WHERE raw_path = $4 AND status = 'orphan_pending'
         RETURNING id`,
        [records.length, startedAt, endedAt, rawPath]
      );
      if (merged.rowCount > 0) {
        orphanId = merged.rows[0].id;
      } else {
        const platform = detectPlatform(roomUrl) || 'kuaishou';
        const result = await pool.query(
          `INSERT INTO danmaku_capture_records
             (session_id, room_id, room_url, platform, status, raw_path,
              event_count, started_at, ended_at)
           VALUES (NULL, NULL, $1, $2, 'orphan_pending', $3, $4, $5, $6)
           RETURNING id`,
          [roomUrl, platform, rawPath, records.length, startedAt, endedAt]
        );
        orphanId = result.rows[0].id;
      }
    } catch (err) {
      console.error('[DanmakuRecorder] 登记孤儿弹幕记录失败:', err.message);
    }

    console.warn(
      `[DanmakuRecorder] 无活跃采集，弹幕已落孤儿文件: room=${roomUrl} file=${rawPath} count=${records.length}`
    );

    return {
      id: orphanId,
      raw_path: rawPath,
      event_count: records.length,
      ts_min: tsMin,
      ts_max: tsMax,
    };
  }
}

module.exports = new DanmakuRecorder();
