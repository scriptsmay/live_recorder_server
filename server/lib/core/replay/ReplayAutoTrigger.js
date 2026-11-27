'use strict';

/**
 * 回放自动触发（v1.15.0）
 *
 * 主播下播后自动：同步快手回放列表 → 把「本场时间窗内尚未完成」的回放逐条入队，
 * 交给既有 ReplayProcessQueue 执行 extract → download → cut → upload。
 * 触发判定全部发生在 K-Recorder 进程内，不依赖 hermes / save-huya-play / webhook。
 *
 * 相对 early plan（plans/v1-15-0-auto-replay-trigger-plan.md）的两处刻意简化，均由用户拍板：
 *
 * 1. **粒度为「主播」而不是「房间」**：回放数据按 `replay_records.principal_id` 存放，
 *    principal 从 `live.kuaishou.com/u/{principalId}` 提取，同一主播多房间合并到同一个
 *    principal，房间维度根本无法区分回放归属。因此开关落在
 *    `replay_settings(key='auto_trigger', principal_id)`，房间粒度只会退化成 OR 聚合。
 *
 * 2. **扫描周期故意放长（默认 30 分钟），因此不需要退避状态机**：回放下载没有紧急
 *    时间窗要求，长周期把快手接口调用与看门狗开销压到最低。原计划里的
 *    `pending/done/given_up` 状态键、5/10/20/30 分钟退避、60 分钟放弃全部去掉——
 *    「本场回放有没有生成」直接由窗口查询的返回集判断（空集 = 还没生成，等下一轮），
 *    「有没有处理过」直接由 `replay_records.status` 判断，重复扫描天然幂等。
 *
 * 幂等来源（都是既有机制，本模块不新增锁）：
 * - DB：`ReplayService.upsertRecord` 的 `ON CONFLICT (principal_id, replay_id)`；
 * - 入队：`replay:queued:record:{id}` 的 `SET NX EX 24h`；
 * - 状态：窗口内只挑 `ENQUEUE_STATUSES` 的记录，`completed/backed_up` 不会重复入队。
 */

const pool = require('../../../db/index');
const redis = require('../../../db/redis');
const DataService = require('../../../services/DataService');
const ReplayService = require('../../../services/ReplayService');
const notify = require('../notify');
const { createModuleLogger } = require('../logger');

const log = createModuleLogger('replay-auto-trigger');

const SCAN_LOCK_KEY = 'replay:auto-trigger:scan-lock';
const FAIL_NOTIFY_KEY_PREFIX = 'replay:auto-trigger:fail-notify:';
const FAIL_NOTIFY_TTL_SECONDS = 6 * 60 * 60;
const LIVE_STATUS_KEY_PREFIX = 'polling:live_status:';
const LIVE_STATUS_FRESH_MS = 3 * 60 * 1000;

/**
 * 自动入队的状态白名单：只补「尚未开始」与「流水线中断」的记录。
 *
 * `failed` / `cancelled` 刻意排除——队列在任务结束时会释放 `replay:queued:record:{id}`，
 * 若把它们纳入自动重试，每轮扫描都会重新拉起同一个失败任务（快手 m3u8 过期这类
 * 永久性失败会无限循环）。失败记录仍可在回放工具箱手动重试。
 */
const ENQUEUE_STATUSES = Object.freeze(['pending', 'extracted', 'downloaded', 'cut', 'fixed', 'upload_started']);

// 单轮扫描最多处理的主播数：防止一次配置失误把多主播串行外网调用压进同一轮
const MAX_PRINCIPALS_PER_SCAN = 3;

let running = false;

function parsePositiveInt(value, fallback) {
  const parsed = parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

async function readConfig() {
  const [enabled, scanIntervalSeconds, syncCount, lookbackHours, delaySeconds, replayEnabled] = await Promise.all([
    DataService.getSetting('replay_auto_trigger_enabled', 'false'),
    DataService.getSetting('replay_auto_trigger_scan_interval_seconds', '1800'),
    DataService.getSetting('replay_auto_trigger_sync_count', '3'),
    DataService.getSetting('replay_auto_trigger_lookback_hours', '12'),
    DataService.getSetting('replay_auto_trigger_delay_seconds', '300'),
    DataService.getSetting('replay_enabled', 'true'),
  ]);
  return {
    enabled: enabled === 'true',
    replayEnabled: replayEnabled !== 'false',
    scanIntervalSeconds: parsePositiveInt(scanIntervalSeconds, 1800),
    syncCount: Math.min(parsePositiveInt(syncCount, 3), 50),
    lookbackHours: parsePositiveInt(lookbackHours, 12),
    delaySeconds: parsePositiveInt(delaySeconds, 300),
  };
}

/** 开启了 auto_trigger 的主播（replay_settings 只有真正保存过的行，天然很小） */
async function listAutoTriggerPrincipals() {
  const result = await pool.query(
    `SELECT principal_id FROM replay_settings
     WHERE key = 'auto_trigger' AND value = 'true' AND principal_id <> ''
     ORDER BY principal_id ASC`
  );
  return result.rows.map((row) => row.principal_id).filter(Boolean);
}

/** 主播名下的存活快手房间（用于取 room.id 查轮询状态，以及限定会话范围） */
async function listPrincipalRooms(principalId) {
  const result = await pool.query(
    `SELECT id, room_url, room_name, polling_enabled
     FROM rooms
     WHERE deleted_at IS NULL AND room_url ILIKE '%live.kuaishou.com%'`
  );
  return result.rows.filter((row) => ReplayService.extractPrincipalId(row.room_url) === principalId);
}

/**
 * 主播是否仍在直播。
 *
 * 只做「确定在播就跳过」的软判定：轮询键缺失/陈旧一律视为状态未知并放行，
 * 因为真正的兜底是窗口查询——直播中快手不会生成回放，窗口为空自然不入队。
 * 这样不需要原计划里的 4 个分支与状态机分支。
 */
async function isPrincipalLive(rooms) {
  const rows = rooms.filter((room) => room.polling_enabled);
  for (const room of rows) {
    const raw = await redis.get(`${LIVE_STATUS_KEY_PREFIX}${room.id}`).catch(() => null);
    if (!raw) continue;
    let status = null;
    try {
      status = JSON.parse(raw);
    } catch (_) {
      status = null;
    }
    if (!status || status.isLive !== true) continue;
    const polledAt = status.lastPolledAt ? new Date(status.lastPolledAt).getTime() : NaN;
    if (Number.isFinite(polledAt) && Date.now() - polledAt < LIVE_STATUS_FRESH_MS) return true;
  }
  return false;
}

/**
 * 近端已结束的录制会话（判定本场回放时间窗的依据）。
 *
 * 只认 `status='completed'` 且 `ended_at` 落在 [now-lookback, now-delay] 的会话：
 * 断流重连产生的中间会话同样落在窗口里，但重叠入队由队列锁与状态白名单兜住。
 */
async function listRecentSessions(roomUrls, { lookbackHours, delaySeconds }) {
  if (!roomUrls.length) return [];
  const result = await pool.query(
    `SELECT rs.id, rs.room_url, rs.started_at, rs.ended_at
     FROM recording_sessions rs
     WHERE rs.status = 'completed'
       AND rs.deleted_at IS NULL
       AND rs.ended_at IS NOT NULL
       AND rs.started_at IS NOT NULL
       AND rs.room_url = ANY($1::text[])
       AND rs.ended_at > NOW() - ($2 * INTERVAL '1 hour')
       AND rs.ended_at < NOW() - ($3 * INTERVAL '1 second')
     ORDER BY rs.ended_at DESC
     LIMIT 5`,
    [roomUrls, lookbackHours, delaySeconds]
  );
  return result.rows;
}

/**
 * 本场时间窗内的回放记录。
 *
 * 窗口取 `[started_at - 15min, ended_at + 60min]`，并用「下一场会话的 started_at」作上界，
 * 避免跨场误匹配（快手 `createTime` 是回放生成时间，实测稳定落在 ended_at 前 2~2.5 分钟，
 * 见 plans 文档 P0 的实测结论）。
 */
async function listWindowRecords(principalId, session, nextSessionStart) {
  const result = await pool.query(
    `SELECT id, status, start_time
     FROM replay_records
     WHERE principal_id = $1
       AND deleted_at IS NULL
       AND start_time >= $2::timestamp - INTERVAL '15 minutes'
       AND start_time <= $3::timestamp + INTERVAL '60 minutes'
       AND ($4::timestamp IS NULL OR start_time < $4::timestamp)
     ORDER BY start_time ASC, id ASC`,
    [principalId, session.started_at, session.ended_at, nextSessionStart || null]
  );
  return result.rows;
}

async function notifySyncFailureOnce(principalId, message) {
  const key = `${FAIL_NOTIFY_KEY_PREFIX}${principalId}`;
  const acquired = await redis.set(key, '1', { NX: true, EX: FAIL_NOTIFY_TTL_SECONDS }).catch(() => null);
  if (!acquired) return;
  await notify
    .send('replay_auto_trigger_failed', '⚠️ 回放自动触发同步失败', `主播：${principalId}\n原因：${message}`)
    .catch(() => {});
}

/**
 * 处理单个主播：同步回放列表 → 按会话时间窗挑选未完成记录 → 逐条入队。
 */
async function processPrincipal(principalId, config) {
  const rooms = await listPrincipalRooms(principalId);
  if (!rooms.length) {
    log.debug(`[回放自动触发] principal=${principalId} 无存活快手房间，跳过`);
    return { principal_id: principalId, skipped: 'no_room' };
  }

  if (await isPrincipalLive(rooms)) {
    log.info(`[回放自动触发] principal=${principalId} 仍在直播，本轮跳过`);
    return { principal_id: principalId, skipped: 'live' };
  }

  const sessions = await listRecentSessions(
    rooms.map((room) => room.room_url),
    config
  );
  if (!sessions.length) {
    log.debug(`[回放自动触发] principal=${principalId} 近 ${config.lookbackHours}h 无已结束会话，跳过`);
    return { principal_id: principalId, skipped: 'no_session' };
  }

  try {
    const sync = await ReplayService.syncRecords({ principal_id: principalId, count: config.syncCount });
    log.info(
      `[回放自动触发] principal=${principalId} 同步完成 created=${sync.created} updated=${sync.updated} count=${config.syncCount}`
    );
  } catch (err) {
    log.warn(`[回放自动触发] principal=${principalId} 同步失败: ${err.message}`);
    await notifySyncFailureOnce(principalId, err.message);
    return { principal_id: principalId, skipped: 'sync_error', error: err.message };
  }

  // sessions 按 ended_at DESC，前一条（索引更小）就是更近的一场，用它做本场窗口上界
  const planned = new Map();
  for (let i = 0; i < sessions.length; i += 1) {
    const session = sessions[i];
    const nextSessionStart = i > 0 ? sessions[i - 1].started_at : null;
    const records = await listWindowRecords(principalId, session, nextSessionStart);
    if (records.length === 0) {
      log.info(`[回放自动触发] principal=${principalId} session=${session.id} 窗口内暂无回放，等下一轮`);
      continue;
    }
    for (const record of records) {
      if (!ENQUEUE_STATUSES.includes(record.status)) continue;
      planned.set(record.id, record.status);
    }
  }

  if (planned.size === 0) {
    log.debug(`[回放自动触发] principal=${principalId} 窗口内无待处理回放`);
    return { principal_id: principalId, skipped: 'nothing_to_do', sessions: sessions.length };
  }

  const replayQueue = require('../ReplayProcessQueue');
  let enqueued = 0;
  let skipped = 0;
  for (const recordId of planned.keys()) {
    try {
      const result = await replayQueue.enqueue({ replayRecordId: recordId, action: 'all' });
      if (result.skipped) skipped += 1;
      else enqueued += 1;
    } catch (err) {
      skipped += 1;
      log.warn(`[回放自动触发] principal=${principalId} record=${recordId} 入队失败: ${err.message}`);
    }
  }

  log.info(
    `[回放自动触发] principal=${principalId} sessions=${sessions.length} enqueued=${enqueued} skipped=${skipped}`
  );
  return { principal_id: principalId, enqueued, skipped, sessions: sessions.length };
}

/**
 * 单轮扫描。`ignoreInterval=true` 供手动触发/联调使用（跳过 Redis 取号，不写扫描锁）。
 *
 * 返回每主播的处理结果，方便 API 手动触发时直接看到判定原因。
 */
async function scan({ ignoreInterval = false } = {}) {
  const config = await readConfig();
  if (!config.enabled) return { skipped: 'disabled' };
  if (!config.replayEnabled) return { skipped: 'replay_disabled' };

  if (!ignoreInterval) {
    // Redis 不可用时 fail-closed：不取号、不扫描，避免每 30 秒的看门狗节拍都去打快手接口
    const acquired = await redis
      .set(SCAN_LOCK_KEY, String(Date.now()), { NX: true, EX: config.scanIntervalSeconds })
      .catch(() => null);
    if (!acquired) return { skipped: 'not_due' };
  }

  const principals = await listAutoTriggerPrincipals();
  if (!principals.length) return { skipped: 'no_principal', principals: [] };

  const results = [];
  for (const principalId of principals.slice(0, MAX_PRINCIPALS_PER_SCAN)) {
    results.push(await processPrincipal(principalId, config));
  }
  return { principals: results };
}

/**
 * 看门狗调用的入口：fire-and-forget，绝不 await、绝不冒泡异常。
 *
 * 看门狗主循环是串行的（`server/lib/core/watchdog.js` 的 runWatchdog 逐项 await），
 * syncRecords 是外网 HTTP（15s 超时），同步等待会拖慢僵死检测、转码、投稿等全部扫描项。
 */
function scanInBackground() {
  if (running) return;
  running = true;
  Promise.resolve()
    .then(() => scan())
    .catch((err) => log.error('[回放自动触发] 扫描异常:', err.message))
    .finally(() => {
      running = false;
    });
}

module.exports = {
  scan,
  scanInBackground,
  // 单测入口
  _internals: {
    ENQUEUE_STATUSES,
    parsePositiveInt,
    readConfig,
    listAutoTriggerPrincipals,
    listPrincipalRooms,
    isPrincipalLive,
    listRecentSessions,
    listWindowRecords,
    processPrincipal,
    resetRunning: () => {
      running = false;
    },
  },
};
