'use strict';

/**
 * 回放自动触发（v1.15.0）
 *
 * 两条独立的触发模式，都同步快手回放列表并把未完成的回放入队，
 * 交给既有 ReplayProcessQueue 执行 extract → download → cut → upload。
 * 判定全部发生在 K-Recorder 进程内，不依赖 hermes / save-huya-play / webhook。
 *
 * **A. 下播触发（会话模式）**：`replay_settings(key='auto_trigger')` = 'true'。
 *    依据录制会话的 ended_at 划本场时间窗，窗口内没有回放就等下一轮。
 *    适用于「边录直播、下播后拉回放」的主播（如无言）。
 *
 * **B. 定时拉取（cron 模式）**：`replay_settings(key='auto_trigger_schedule')` = cron 表达式。
 *    不做任何录制/会话判定，到点 `syncRecords(count)` + `enqueuePrincipal(count, skipCompleted)`，
 *    把最近 count 条里未完成的入队。适用于**不录制直播**、只想要回放一条龙的主播（如句号）——
 *    这类主播没有 recording_sessions，模式 A 永远判定不出东西。
 *    模式 B 每拍都判（cron 是分钟级，不能被 30 分钟取号挡住），靠
 *    `replay:auto-trigger:scheduled:{principal}:{分钟}` 自己保证一分钟只跑一次。
 *
 * 两个开关可以同时开：模式 B 到点兜底，模式 A 仍是下播即触发那条更快的路。
 * 全局 `replay_auto_trigger_enabled=false` 同时强制关闭两种模式（一键停机）。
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
 *
 * 同步失败告警：连续失败 `FAIL_NOTIFY_THRESHOLD` 轮才推送（单轮自愈抖动不打扰），
 * 成功一轮把计数清零并在已告警过时补一条「已恢复」；
 * 详见 `recordSyncFailure` / `recordSyncSuccess`。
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
// 连续失败计数：同一故障持续期内的「同一故障还在」判据，见 recordSyncFailure
const FAIL_STREAK_KEY_PREFIX = 'replay:auto-trigger:fail-streak:';
// 连续失败计数在没有新失败、也没有成功时自动过期（主播被关掉开关 / 删掉配置后自然清零）
const FAIL_STREAK_TTL_SECONDS = 24 * 60 * 60;
// 连续失败达到该轮数才推送告警：单轮抖动（快手偶发返回风控页等）此前会直接打扰用户
const FAIL_NOTIFY_THRESHOLD = 2;
const LIVE_STATUS_KEY_PREFIX = 'polling:live_status:';
const LIVE_STATUS_FRESH_MS = 3 * 60 * 1000;
const SCHEDULED_LOCK_PREFIX = 'replay:auto-trigger:scheduled:';
const SCHEDULED_PRINCIPALS_CACHE_MS = 60 * 1000;

/**
 * cron 五字段各段的取值范围（分 时 日 月 周）。
 * 周取 0-7，7 与 0 都代表周日（见 cronMatches）。
 */
const CRON_FIELD_RANGES = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 7],
];

let scheduledPrincipalsCache = { at: 0, rows: [] };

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

// 两条路径各自独立的进行中守卫：会话模式卡在外网 syncRecords 时，
// cron 定时模式必须还能每拍照判（分钟级，不能被挡住）。
let scheduledRunning = false;
let sessionRunning = false;
// 会话模式每轮最多处理 MAX_PRINCIPALS_PER_SCAN 个主播；用游标轮转避免
// 固定从 principal_id 最小的开始截断，导致第 4 个及以后的主播永远轮不到。
let scanRound = 0;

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

/**
 * 解析 cron 单段（支持 `*` / `n` / `a-b` / `*\/n` / `a-b/n` / 逗号列表）。
 * 任一非法值返回 null，调用方按「表达式无效 → 不触发」处理。
 */
function parseCronField(field, min, max) {
  const values = new Set();
  for (const part of String(field).split(',')) {
    if (!part) return null;
    // 拒绝 `*/2/3`、`1-2-3` 这类多出来的斜杠/连字符，避免把非法表达式静默解释成别的语义
    const slashParts = part.split('/');
    if (slashParts.length > 2) return null;
    const [rangePart, stepPart] = slashParts;
    const step = stepPart === undefined ? 1 : parseInt(stepPart, 10);
    if (!Number.isFinite(step) || step <= 0) return null;

    let start;
    let end;
    if (rangePart === '*') {
      start = min;
      end = max;
    } else if (rangePart.includes('-')) {
      const rangeParts = rangePart.split('-');
      if (rangeParts.length !== 2) return null;
      const [from, to] = rangeParts.map((v) => parseInt(v, 10));
      start = from;
      end = to;
    } else {
      start = parseInt(rangePart, 10);
      end = start;
    }
    if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
    if (start < min || end > max || start > end) return null;
    for (let value = start; value <= end; value += step) values.add(value);
  }
  return values.size ? values : null;
}

/**
 * cron 表达式是否命中给定时刻（分钟粒度，按服务器本地时区，容器 TZ=Asia/Shanghai）。
 *
 * 刻意只支持标准五字段，且「日」与「周」取 **AND** 语义（vixie cron 是 OR）：
 * 本功能只用来表达「每天/每周几点」，AND 更符合直觉，也不易误配成高频触发。
 */
function cronMatches(expr, date = new Date()) {
  const parts = String(expr || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (parts.length !== 5) return false;

  const sets = parts.map((part, index) =>
    parseCronField(part, CRON_FIELD_RANGES[index][0], CRON_FIELD_RANGES[index][1])
  );
  if (sets.some((set) => !set)) return false;

  const dowSet = sets[4];
  const dow = date.getDay();
  const dowMatched = dowSet.has(dow) || (dow === 0 && dowSet.has(7));

  return (
    sets[0].has(date.getMinutes()) &&
    sets[1].has(date.getHours()) &&
    sets[2].has(date.getDate()) &&
    sets[3].has(date.getMonth() + 1) &&
    dowMatched
  );
}

function minuteStamp(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * 配了定时拉取（`auto_trigger_schedule` 非空）的主播。
 *
 * 看门狗每 30s 一拍，而 cron 判定是分钟级，这里加 60s 进程内缓存避免每拍都查库；
 * 配置改动最多 1 分钟内生效。
 */
async function listScheduledPrincipals(now = Date.now()) {
  if (now - scheduledPrincipalsCache.at < SCHEDULED_PRINCIPALS_CACHE_MS) return scheduledPrincipalsCache.rows;
  const result = await pool.query(
    `SELECT principal_id, value FROM replay_settings
     WHERE key = 'auto_trigger_schedule' AND principal_id <> '' AND value <> ''
     ORDER BY principal_id ASC`
  );
  const rows = result.rows
    .map((row) => ({ principal_id: row.principal_id, expr: row.value }))
    .filter((row) => row.principal_id);
  scheduledPrincipalsCache = { at: now, rows };
  return rows;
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

/**
 * 同步失败：累计「连续失败轮数」，达到 `FAIL_NOTIFY_THRESHOLD` 才推送告警。
 *
 * 「连续」的边界是**一轮成功**：两次失败之间只要有一次同步成功，计数就归零，
 * 因此间隔数小时的偶发单轮抖动永远攒不成告警（v1.15.0 是每轮都推，凌晨那类自愈抖动会打扰人）。
 *
 * 同一段故障持续期间仍由原有的 `replay:auto-trigger:fail-notify:{principal}`
 * 6 小时 `SET NX` 去重（不新增限频维度）；`recordSyncSuccess` 会在恢复时删掉该键，
 * 使「恢复后再次失败」能重新告警而不是被上一段故障的键抑制。
 *
 * Redis 不可用时（取号处已 fail-closed，正常巡检根本走不到这里，只有手动扫描入口这类
 * 窄路径会到）**不静默吞掉故障**：去重能力丧失，就降级为「无去重直接推送一次」，
 * 因为 `notify.send` 只依赖 DB + HTTP，不需要 Redis。
 *
 * @returns {Promise<{streak: number|null, notified: boolean}>}
 */
async function recordSyncFailure(principalId, message) {
  let streak = null;
  try {
    const streakKey = `${FAIL_STREAK_KEY_PREFIX}${principalId}`;
    streak = Number(await redis.incr(streakKey));
    // 每次失败都刷新 TTL：计数只在「超过 24 小时既没有失败也没有成功」时才自然过期。
    // TTL 刷新失败不影响本轮判定，单独 catch，避免把已经数到的轮数一起丢掉。
    await redis.expire(streakKey, FAIL_STREAK_TTL_SECONDS).catch(() => {});
  } catch (err) {
    log.warn(`[回放自动触发] principal=${principalId} 连续失败计数不可用（Redis）: ${err.message}`);
    streak = null;
  }

  if (streak !== null && streak < FAIL_NOTIFY_THRESHOLD) {
    log.warn(
      `[回放自动触发] principal=${principalId} 连续第 ${streak} 轮同步失败，未达 ${FAIL_NOTIFY_THRESHOLD} 轮告警阈值: ${message}`
    );
    return { streak, notified: false };
  }

  const notifyKey = `${FAIL_NOTIFY_KEY_PREFIX}${principalId}`;
  // 「去重键已存在」与「Redis 抛错」必须分开：后者是去重能力丧失，不是「在去重窗口内」，
  // 混为一谈会把 Redis 故障静默吞掉并留下误导性日志（不能把真实故障当已去重丢弃）
  let dedupState = 'acquired';
  try {
    const acquired = await redis.set(notifyKey, String(streak ?? FAIL_NOTIFY_THRESHOLD), {
      NX: true,
      EX: FAIL_NOTIFY_TTL_SECONDS,
    });
    if (!acquired) dedupState = 'suppressed';
  } catch (err) {
    dedupState = 'no-dedup';
    log.warn(
      `[回放自动触发] principal=${principalId} 失败告警去重键不可用（Redis），本轮改为无去重直接推送: ${err.message}`
    );
  }

  if (dedupState === 'suppressed') {
    log.info(
      `[回放自动触发] principal=${principalId} 同步失败告警仍在 ${FAIL_NOTIFY_TTL_SECONDS / 3600} 小时去重窗口内，跳过推送`
    );
    return { streak, notified: false };
  }

  const streakLine = streak === null ? '' : `连续失败：${streak} 轮\n`;
  log.warn(`[回放自动触发] principal=${principalId} 同步失败已告警（连续 ${streak ?? '未知'} 轮）: ${message}`);
  await notify
    .send(
      'replay_auto_trigger_failed',
      '⚠️ 回放自动触发同步失败',
      `主播：${principalId}\n${streakLine}原因：${message}`
    )
    .catch(() => {});
  return { streak, notified: true };
}

/**
 * 同步成功：清零连续失败计数；若此前已经推送过失败告警（计数达阈值），补一条「已恢复」。
 *
 * 两处并发/时序细节：
 *
 * 1. **「是否告过警」与「谁来推恢复」用同一次原子 `DEL` 决定**：`DEL` 的返回值同时回答
 *    「这段故障的计数还在吗」和「我是并发里唯一拿到它的那次成功吗」。会话模式与定时模式
 *    可能同拍跑同一主播（各自独立守卫允许并发），只靠 `GET` 判断会让两条路径各推一条
 *    「已恢复」；失败告警有 `SET NX` 去重，恢复通知也得有。
 * 2. **去重键无条件删除**：否则「恢复 → 再失败」会被上一段故障留下的键抑制，
 *    表现为「同一故障恢复后重犯却不再告警」，而这条正是需求点名要避免的时序。
 *
 * 读计数失败（Redis 抖动）不提前返回：计数照样清零，否则「失败 → 成功 → 失败」会被当成
 * 连续两轮，且上一段故障的去重键会一直残留。
 *
 * @returns {Promise<{streak: number, recovered: boolean}>}
 */
async function recordSyncSuccess(principalId) {
  const streakKey = `${FAIL_STREAK_KEY_PREFIX}${principalId}`;
  const notifyKey = `${FAIL_NOTIFY_KEY_PREFIX}${principalId}`;

  let streak = 0;
  try {
    streak = Number.parseInt(await redis.get(streakKey), 10) || 0;
  } catch (err) {
    log.warn(`[回放自动触发] principal=${principalId} 读取连续失败计数失败: ${err.message}`);
  }

  let claimed = 0;
  try {
    claimed = Number(await redis.del(streakKey));
  } catch (err) {
    log.warn(`[回放自动触发] principal=${principalId} 删除连续失败计数失败: ${err.message}`);
  }

  await redis.del(notifyKey).catch(() => {});

  if (streak < FAIL_NOTIFY_THRESHOLD || claimed <= 0) return { streak, recovered: false };

  const streakLine = `连续失败：${streak} 轮\n`;
  log.info(`[回放自动触发] principal=${principalId} 同步已恢复（连续失败 ${streak} 轮）`);
  await notify
    .send(
      'replay_auto_trigger_recovered',
      '✅ 回放自动触发同步已恢复',
      `主播：${principalId}\n${streakLine}本次已恢复正常，后续新故障会重新告警`
    )
    .catch(() => {});

  return { streak, recovered: true };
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
    await recordSyncSuccess(principalId);
  } catch (err) {
    log.warn(`[回放自动触发] principal=${principalId} 同步失败: ${err.message}`);
    await recordSyncFailure(principalId, err.message);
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
 * 定时拉取模式：不做任何录制/会话判定，纯「对账」。
 *
 * 面向不录制直播的主播（例如只想要回放一条龙）：到点后
 * `syncRecords(count)` 拉最新回放列表 → `enqueuePrincipal(count, skipCompleted)`
 * 把最近 count 条里未完成的逐条入队。判定不需要 `recording_sessions`，也不需要房间行，
 * 只要该主播在 `replay_settings` 里配了 `auto_trigger_schedule`。
 *
 * 条数取该主播的 `max_count_per_run`（回放配置页「单次最大处理数」），
 * 没配则回落到全局 `replay_auto_trigger_sync_count`。
 */
async function runScheduledPrincipal(principalId, cronExpr, config, now = new Date()) {
  if (!cronMatches(cronExpr, now)) return { principal_id: principalId, skipped: 'not_due' };

  // 同一分钟内只跑一次：看门狗 30s 一拍，cron 命中会连续命中两拍
  const lockKey = `${SCHEDULED_LOCK_PREFIX}${principalId}:${minuteStamp(now)}`;
  const acquired = await redis.set(lockKey, '1', { NX: true, EX: 3600 }).catch(() => null);
  if (!acquired) return { principal_id: principalId, skipped: 'already_ran' };

  // 有房间且确定在播时跳过：直播中的回放尚未生成，此时拉列表只会白打一次接口
  const rooms = await listPrincipalRooms(principalId);
  if (rooms.length && (await isPrincipalLive(rooms))) {
    log.info(`[回放自动触发] principal=${principalId} 定时拉取命中但仍在直播，本轮跳过`);
    return { principal_id: principalId, skipped: 'live', mode: 'scheduled' };
  }

  let count = config.syncCount;
  try {
    const settings = await ReplayService.getSettings(principalId);
    count = parsePositiveInt(settings?.max_count_per_run, config.syncCount);
  } catch (err) {
    log.debug(`[回放自动触发] principal=${principalId} 读取主播配置失败，使用全局条数: ${err.message}`);
  }
  count = Math.min(count, 50);

  try {
    const sync = await ReplayService.syncRecords({ principal_id: principalId, count });
    log.info(
      `[回放自动触发] principal=${principalId} 定时拉取同步完成 created=${sync.created} updated=${sync.updated} count=${count}`
    );
    await recordSyncSuccess(principalId);
  } catch (err) {
    log.warn(`[回放自动触发] principal=${principalId} 定时拉取同步失败: ${err.message}`);
    await recordSyncFailure(principalId, err.message);
    return { principal_id: principalId, skipped: 'sync_error', mode: 'scheduled', error: err.message };
  }

  const replayQueue = require('../ReplayProcessQueue');
  try {
    const result = await replayQueue.enqueuePrincipal({
      principalId,
      count,
      skipCompleted: true,
      // v1.15.0：定时模式同样只入队「尚未开始 / 流水线中断」的状态，
      // 不能复用 enqueuePrincipal 的默认过滤（那会连 failed/cancelled/uploaded 一起重新拉起）。
      allowedStatuses: ENQUEUE_STATUSES,
    });
    log.info(
      `[回放自动触发] principal=${principalId} cron='${cronExpr}' count=${count} enqueued=${result.enqueued} skipped=${result.skipped}`
    );
    return { principal_id: principalId, mode: 'scheduled', enqueued: result.enqueued, skipped: result.skipped };
  } catch (err) {
    log.warn(`[回放自动触发] principal=${principalId} 定时拉取入队失败: ${err.message}`);
    return { principal_id: principalId, skipped: 'enqueue_error', mode: 'scheduled', error: err.message };
  }
}

/**
 * 定时模式整轮：**不受扫描周期取号限制**——周期锁是 30 分钟粒度，
 * 若放在锁后面，06:30 的 cron 会因 06:12 取号而整分钟被跳过。每个主播靠
 * `replay:auto-trigger:scheduled:{principal}:{分钟}` 自己保证一分钟一次。
 */
async function runScheduledPass(config, now = null) {
  const scheduled = await listScheduledPrincipals();
  if (!scheduled.length) return [];
  const results = [];
  // 默认每个主播独立取当前时间：前一个主播的 syncRecords 可能跨过分钟边界，
  // 共用整轮开始时间会令后续主播错过自己的 cron 窗口。
  // 手动入口仍可传固定 now，便于在不等待真实分钟的情况下联调。
  for (const item of scheduled) {
    try {
      results.push(await runScheduledPrincipal(item.principal_id, item.expr, config, now || new Date()));
    } catch (err) {
      log.error(`[回放自动触发] principal=${item.principal_id} 定时拉取异常: ${err.message}`);
      results.push({ principal_id: item.principal_id, skipped: 'error', mode: 'scheduled', error: err.message });
    }
  }
  return results;
}

/**
 * 会话模式单轮：受 `replay_auto_trigger_scan_interval_seconds` 的 Redis 取号限频。
 * `ignoreInterval=true` 供手动触发/联调使用（跳过取号，不写扫描锁）。
 */
async function scanSessions(config, { ignoreInterval = false } = {}) {
  if (!ignoreInterval) {
    // Redis 不可用时 fail-closed：不取号、不扫描，避免每 30 秒的看门狗节拍都去打快手接口
    const acquired = await redis
      .set(SCAN_LOCK_KEY, String(Date.now()), { NX: true, EX: config.scanIntervalSeconds })
      .catch(() => null);
    if (!acquired) return { skipped: 'not_due', principals: [] };
  }

  const principals = await listAutoTriggerPrincipals();
  if (!principals.length) return { skipped: 'no_principal', principals: [] };

  const results = [];
  // 游标轮转：每轮仍最多 MAX_PRINCIPALS_PER_SCAN 个，但起点轮换，避免后面的主播被永久饿死
  const start = scanRound % principals.length;
  const ordered = principals.slice(start).concat(principals.slice(0, start));
  const batch = ordered.slice(0, MAX_PRINCIPALS_PER_SCAN);
  scanRound = (scanRound + batch.length) % principals.length;
  for (const principalId of batch) {
    results.push(await processPrincipal(principalId, config));
  }
  return { principals: results };
}

/**
 * 组合扫描（手动触发入口 `/api/replay/auto-trigger/scan`）：定时模式 + 会话模式各跑一遍。
 *
 * 返回每主播的处理结果，方便手动触发时直接看到判定原因。
 */
async function scan({ ignoreInterval = false, now = null } = {}) {
  if (scheduledRunning || sessionRunning) return { skipped: 'running', principals: [], scheduled: [] };
  scheduledRunning = true;
  sessionRunning = true;
  try {
    const config = await readConfig();
    if (!config.enabled) return { skipped: 'disabled' };
    if (!config.replayEnabled) return { skipped: 'replay_disabled' };

    const scheduled = await runScheduledPass(config, now);
    const session = await scanSessions(config, { ignoreInterval });
    return { principals: session.principals, skipped: session.skipped, scheduled };
  } finally {
    scheduledRunning = false;
    sessionRunning = false;
  }
}

async function runScheduledPassGuarded() {
  const config = await readConfig();
  if (!config.enabled) return [];
  if (!config.replayEnabled) return [];
  return runScheduledPass(config);
}

async function runSessionScanGuarded() {
  const config = await readConfig();
  if (!config.enabled) return { skipped: 'disabled' };
  if (!config.replayEnabled) return { skipped: 'replay_disabled' };
  return scanSessions(config, {});
}

/**
 * 看门狗调用的两个入口：都是 fire-and-forget，绝不 await、绝不冒泡异常。
 *
 * 看门狗主循环是串行的（`server/lib/core/watchdog.js` 的 runWatchdog 逐项 await），
 * 而 syncRecords 是外网 HTTP（15s 超时），同步等待会拖慢僵死检测、转码、投稿等全部扫描项，
 * 所以两条路径都只取号不等待。两者各自独立守卫：
 *
 * - `scheduledTick()`：cron 是分钟级判定，每拍都要判，且不能被会话扫描的进行中状态挡住；
 *   自己的 `scheduledRunning` 守卫防堆积，分钟锁防同分钟重复触发。
 * - `scanSessionsInBackground()`：会话模式低频，30 分钟 Redis 取号 + `sessionRunning` 守卫。
 */
function scheduledTick() {
  if (scheduledRunning) return;
  scheduledRunning = true;
  Promise.resolve()
    .then(() => runScheduledPassGuarded())
    .catch((err) => log.error('[回放自动触发] 定时模式扫描异常:', err.message))
    .finally(() => {
      scheduledRunning = false;
    });
}

function scanSessionsInBackground() {
  if (sessionRunning) return;
  sessionRunning = true;
  Promise.resolve()
    .then(() => runSessionScanGuarded())
    .catch((err) => log.error('[回放自动触发] 会话模式扫描异常:', err.message))
    .finally(() => {
      sessionRunning = false;
    });
}

module.exports = {
  scan,
  scheduledTick,
  scanSessionsInBackground,
  // 单测入口
  _internals: {
    ENQUEUE_STATUSES,
    parsePositiveInt,
    readConfig,
    parseCronField,
    cronMatches,
    listAutoTriggerPrincipals,
    listScheduledPrincipals,
    listPrincipalRooms,
    isPrincipalLive,
    listRecentSessions,
    listWindowRecords,
    recordSyncFailure,
    recordSyncSuccess,
    processPrincipal,
    runScheduledPrincipal,
    runScheduledPass,
    scanSessions,
    resetRunning: () => {
      scheduledRunning = false;
      sessionRunning = false;
    },
    resetCache: () => {
      scheduledPrincipalsCache = { at: 0, rows: [] };
    },
    resetScanRound: () => {
      scanRound = 0;
    },
  },
};
