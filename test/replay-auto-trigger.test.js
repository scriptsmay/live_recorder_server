/**
 * v1.15.0 回放自动触发单测
 *
 * 覆盖：全局总开关、replay_enabled、扫描限频、无主播、直播中跳过、
 * 无已结束会话、窗口内无回放、状态白名单、双回放、同步失败节流通知、
 * scheduledTick / scanSessionsInBackground 的 fire-and-forget 语义。
 */

jest.mock('../server/db/index', () => ({ query: jest.fn() }));
jest.mock('../server/db/redis', () => ({
  get: jest.fn(),
  set: jest.fn(),
  del: jest.fn(),
  incr: jest.fn(),
  expire: jest.fn(),
  exists: jest.fn(),
}));
jest.mock('../server/services/DataService', () => ({ getSetting: jest.fn() }));
jest.mock('../server/services/ReplayService', () => ({
  extractPrincipalId: jest.fn(),
  syncRecords: jest.fn(),
  getSettings: jest.fn(),
}));
jest.mock('../server/lib/core/notify', () => ({ send: jest.fn() }));
jest.mock('../server/lib/core/ReplayProcessQueue', () => ({ enqueue: jest.fn(), enqueuePrincipal: jest.fn() }));
// 共享同一个日志器替身：模块内 createModuleLogger 只调用一次，
// 用共享对象才能在外面对「告警阈值分支」「去重不可用」等分支的日志文案直接断言
jest.mock('../server/lib/core/logger', () => {
  const shared = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
  return { createModuleLogger: () => shared, __log: shared };
});

const pool = require('../server/db/index');
const redis = require('../server/db/redis');
const DataService = require('../server/services/DataService');
const ReplayService = require('../server/services/ReplayService');
const notify = require('../server/lib/core/notify');
const replayQueue = require('../server/lib/core/ReplayProcessQueue');
const moduleLog = require('../server/lib/core/logger').__log;
const ReplayAutoTrigger = require('../server/lib/core/replay/ReplayAutoTrigger');

const PRINCIPAL = '3xhpa8nk4a7xdg6';

function settingMap(overrides = {}) {
  return {
    replay_auto_trigger_enabled: 'true',
    replay_auto_trigger_scan_interval_seconds: '1800',
    replay_auto_trigger_sync_count: '3',
    replay_auto_trigger_lookback_hours: '12',
    replay_auto_trigger_delay_seconds: '300',
    replay_enabled: 'true',
    ...overrides,
  };
}

function mockSettings(overrides = {}) {
  const map = settingMap(overrides);
  DataService.getSetting.mockImplementation(async (key, fallback) => map[key] ?? fallback);
}

/**
 * 按 SQL 文本分派 pool.query 返回值。
 */
function mockDb({
  principals = [PRINCIPAL],
  scheduled = [],
  rooms = [{ id: 7, room_url: 'https://live.kuaishou.com/u/p1' }],
  sessions,
  records = [],
} = {}) {
  pool.query.mockImplementation(async (sql) => {
    if (sql.includes('FROM replay_settings')) {
      if (sql.includes('auto_trigger_schedule')) {
        return { rows: scheduled.map((s) => ({ principal_id: s.principal_id, value: s.expr })) };
      }
      return { rows: principals.map((p) => ({ principal_id: p })) };
    }
    if (sql.includes('FROM rooms')) return { rows: rooms };
    if (sql.includes('FROM recording_sessions')) return { rows: sessions || [] };
    if (sql.includes('FROM replay_records')) return { rows: records };
    return { rows: [] };
  });
}

const session = {
  id: 101,
  room_url: 'https://live.kuaishou.com/u/p1',
  started_at: '2026-11-27T11:00:00.000Z',
  ended_at: '2026-11-27T13:00:00.000Z',
};

describe('ReplayAutoTrigger', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    ReplayAutoTrigger._internals.resetRunning();
    ReplayAutoTrigger._internals.resetCache();
    ReplayAutoTrigger._internals.resetScanRound();
    ReplayService.extractPrincipalId.mockImplementation((url) =>
      /live\.kuaishou\.com/.test(String(url || '')) ? PRINCIPAL : null
    );
    redis.set.mockResolvedValue('OK');
    redis.get.mockResolvedValue(null);
    // del 默认返回 0 = 键不存在（未告过警）：recordSyncSuccess 用原子 DEL 的返回值判断是否补恢复通知
    redis.del.mockResolvedValue(0);
    redis.incr.mockResolvedValue(1);
    redis.expire.mockResolvedValue(1);
    redis.exists.mockResolvedValue(0);
    ReplayService.syncRecords.mockResolvedValue({ created: 1, updated: 0 });
    ReplayService.getSettings.mockResolvedValue({ max_count_per_run: '3' });
    notify.send.mockResolvedValue(undefined);
    replayQueue.enqueue.mockResolvedValue({ skipped: false });
    replayQueue.enqueuePrincipal.mockResolvedValue({ enqueued: 2, skipped: 0 });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('全局总开关关闭：直接返回，不查主播、不打快手接口', async () => {
    mockSettings({ replay_auto_trigger_enabled: 'false' });
    mockDb();

    const result = await ReplayAutoTrigger.scan();

    expect(result).toEqual({ skipped: 'disabled' });
    expect(pool.query).not.toHaveBeenCalled();
    expect(ReplayService.syncRecords).not.toHaveBeenCalled();
  });

  test('replay_enabled=false：整条回放链路停用时不触发', async () => {
    mockSettings({ replay_enabled: 'false' });
    mockDb();

    const result = await ReplayAutoTrigger.scan();

    expect(result).toEqual({ skipped: 'replay_disabled' });
    expect(ReplayService.syncRecords).not.toHaveBeenCalled();
  });

  test('扫描限频：取号失败则会话模式本轮跳过（定时模式仍独立判过）', async () => {
    mockSettings();
    mockDb();
    redis.set.mockResolvedValue(null);

    const result = await ReplayAutoTrigger.scan();

    expect(result.skipped).toBe('not_due');
    expect(redis.set).toHaveBeenCalledWith(
      'replay:auto-trigger:scan-lock',
      expect.any(String),
      expect.objectContaining({ NX: true, EX: 1800 })
    );
    expect(ReplayService.syncRecords).not.toHaveBeenCalled();
  });

  test('手动触发（ignoreInterval）跳过取号，但仍在限频周期内可直接扫', async () => {
    mockSettings();
    mockDb({ sessions: [] });

    await ReplayAutoTrigger.scan({ ignoreInterval: true });

    expect(redis.set).not.toHaveBeenCalled();
    expect(pool.query).toHaveBeenCalled();
  });

  test('没有开启 auto_trigger 的主播：不触发', async () => {
    mockSettings();
    mockDb({ principals: [] });

    const result = await ReplayAutoTrigger.scan({ ignoreInterval: true });

    expect(result.skipped).toBe('no_principal');
    expect(result.principals).toEqual([]);
    expect(ReplayService.syncRecords).not.toHaveBeenCalled();
  });

  test('主播仍在直播（轮询状态新鲜且 isLive=true）：本轮跳过且不同步', async () => {
    mockSettings();
    mockDb({
      rooms: [{ id: 7, room_url: 'https://live.kuaishou.com/u/p1', polling_enabled: true }],
      sessions: [session],
    });
    redis.get.mockResolvedValue(JSON.stringify({ isLive: true, lastPolledAt: new Date().toISOString() }));

    const result = await ReplayAutoTrigger.scan({ ignoreInterval: true });

    expect(result.principals[0]).toMatchObject({ principal_id: PRINCIPAL, skipped: 'live' });
    expect(ReplayService.syncRecords).not.toHaveBeenCalled();
  });

  test('轮询状态陈旧视为未知：照常往下走', async () => {
    mockSettings();
    mockDb({
      rooms: [{ id: 7, room_url: 'https://live.kuaishou.com/u/p1', polling_enabled: true }],
      sessions: [],
    });
    redis.get.mockResolvedValue(
      JSON.stringify({ isLive: true, lastPolledAt: new Date(Date.now() - 3600 * 1000).toISOString() })
    );

    const result = await ReplayAutoTrigger.scan({ ignoreInterval: true });

    expect(result.principals[0]).toMatchObject({ skipped: 'no_session' });
  });

  test('近端没有已结束会话：不同步', async () => {
    mockSettings();
    mockDb({ sessions: [] });

    const result = await ReplayAutoTrigger.scan({ ignoreInterval: true });

    expect(result.principals[0]).toMatchObject({ principal_id: PRINCIPAL, skipped: 'no_session' });
    expect(ReplayService.syncRecords).not.toHaveBeenCalled();
  });

  test('同步按配置条数拉取回放列表', async () => {
    mockSettings({ replay_auto_trigger_sync_count: '5' });
    mockDb({ sessions: [session], records: [] });

    await ReplayAutoTrigger.scan({ ignoreInterval: true });

    expect(ReplayService.syncRecords).toHaveBeenCalledWith({ principal_id: PRINCIPAL, count: 5 });
  });

  test('窗口内暂无回放：不入队，等下一轮', async () => {
    mockSettings();
    mockDb({ sessions: [session], records: [] });

    const result = await ReplayAutoTrigger.scan({ ignoreInterval: true });

    expect(result.principals[0]).toMatchObject({ skipped: 'nothing_to_do' });
    expect(replayQueue.enqueue).not.toHaveBeenCalled();
  });

  test('只入队未完成状态：completed/backed_up/failed/cancelled 全部跳过', async () => {
    mockSettings();
    mockDb({
      sessions: [session],
      records: [
        { id: 1, status: 'pending', start_time: '2026-11-27T12:58:00.000Z' },
        { id: 2, status: 'downloaded', start_time: '2026-11-27T12:59:00.000Z' },
        { id: 3, status: 'completed', start_time: '2026-11-27T12:59:30.000Z' },
        { id: 4, status: 'backed_up', start_time: '2026-11-27T12:59:40.000Z' },
        { id: 5, status: 'failed', start_time: '2026-11-27T12:59:50.000Z' },
        { id: 6, status: 'cancelled', start_time: '2026-11-27T12:59:55.000Z' },
      ],
    });

    const result = await ReplayAutoTrigger.scan({ ignoreInterval: true });

    expect(replayQueue.enqueue.mock.calls.map((call) => call[0])).toEqual([
      { replayRecordId: 1, action: 'all' },
      { replayRecordId: 2, action: 'all' },
    ]);
    expect(result.principals[0]).toMatchObject({ enqueued: 2 });
  });

  test('一场直播生成两条回放（生产实测 13%）：两条都入队', async () => {
    mockSettings();
    mockDb({
      sessions: [session],
      records: [
        { id: 11, status: 'pending', start_time: '2026-11-27T11:20:00.000Z' },
        { id: 12, status: 'pending', start_time: '2026-11-27T12:58:00.000Z' },
      ],
    });

    await ReplayAutoTrigger.scan({ ignoreInterval: true });

    expect(replayQueue.enqueue.mock.calls.map((call) => call[0].replayRecordId)).toEqual([11, 12]);
  });

  test('窗口查询带上界（下一场会话 started_at）与宽限边界', async () => {
    mockSettings();
    const laterSession = {
      id: 102,
      room_url: 'https://live.kuaishou.com/u/p1',
      started_at: '2026-11-27T15:00:00.000Z',
      ended_at: '2026-11-27T16:00:00.000Z',
    };
    mockDb({ sessions: [laterSession, session], records: [] });

    await ReplayAutoTrigger.scan({ ignoreInterval: true });

    const windowCalls = pool.query.mock.calls.filter((call) => String(call[0]).includes('FROM replay_records'));
    expect(windowCalls.length).toBe(2);
    const [, olderParams] = windowCalls[1];
    // 参数顺序：[principalId, started_at, ended_at, nextSessionStart]
    expect(olderParams[0]).toBe(PRINCIPAL);
    expect(olderParams[3]).toBe(laterSession.started_at);
    expect(String(windowCalls[1][0])).toContain("INTERVAL '15 minutes'");
    expect(String(windowCalls[1][0])).toContain("INTERVAL '60 minutes'");
  });

  test('入队被锁定（skipped）不计入 enqueued', async () => {
    mockSettings();
    mockDb({ sessions: [session], records: [{ id: 21, status: 'pending', start_time: '2026-11-27T12:58:00.000Z' }] });
    replayQueue.enqueue.mockResolvedValue({ skipped: true, reason: 'queued' });

    const result = await ReplayAutoTrigger.scan({ ignoreInterval: true });

    expect(result.principals[0]).toMatchObject({ enqueued: 0, skipped: 1 });
  });

  test('同步失败：连续 2 轮才通知，6 小时去重窗口内不重复通知', async () => {
    mockSettings();
    mockDb({ sessions: [session] });
    ReplayService.syncRecords.mockRejectedValue(new Error('cookie 失效'));
    // 第 1 轮：只计数不告警
    redis.incr.mockResolvedValue(1);

    const result = await ReplayAutoTrigger.scan({ ignoreInterval: true });
    expect(result.principals[0]).toMatchObject({ skipped: 'sync_error', error: 'cookie 失效' });
    expect(notify.send).not.toHaveBeenCalled();
    expect(redis.expire).toHaveBeenCalledWith(`replay:auto-trigger:fail-streak:${PRINCIPAL}`, 24 * 60 * 60);

    // 第 2 轮：达到阈值，推送一条并写入 6 小时去重键
    redis.incr.mockResolvedValue(2);
    await ReplayAutoTrigger.scan({ ignoreInterval: true });
    expect(notify.send).toHaveBeenCalledTimes(1);
    expect(notify.send.mock.calls[0][0]).toBe('replay_auto_trigger_failed');
    expect(notify.send.mock.calls[0][2]).toContain('连续失败：2 轮');

    // 第 3 轮：故障仍在，但去重键已存在 → 不再重复通知
    redis.set.mockResolvedValue(null);
    await ReplayAutoTrigger.scan({ ignoreInterval: true });
    expect(notify.send).toHaveBeenCalledTimes(1);
  });

  test('同步成功：清零连续失败计数；仅 1 轮失败（未告警）时不补恢复通知', async () => {
    mockSettings();
    mockDb({ sessions: [session] });
    redis.get.mockResolvedValue('1');

    await ReplayAutoTrigger.scan({ ignoreInterval: true });

    expect(redis.del).toHaveBeenCalledWith(`replay:auto-trigger:fail-streak:${PRINCIPAL}`);
    expect(redis.del).toHaveBeenCalledWith(`replay:auto-trigger:fail-notify:${PRINCIPAL}`);
    expect(notify.send).not.toHaveBeenCalled();
  });

  test('同步恢复：告警过的故障恢复后补一条恢复通知，并清掉 6 小时去重键', async () => {
    mockSettings();
    mockDb({ sessions: [session] });
    redis.get.mockResolvedValue('3');
    // DEL 计数键返回 1 = 这段故障的计数还在（即确实告过警）
    redis.del.mockResolvedValueOnce(1).mockResolvedValue(0);

    await ReplayAutoTrigger.scan({ ignoreInterval: true });

    expect(notify.send).toHaveBeenCalledTimes(1);
    expect(notify.send.mock.calls[0][0]).toBe('replay_auto_trigger_recovered');
    expect(notify.send.mock.calls[0][2]).toContain('连续失败：3 轮');
    // 去重键必须一并删除：否则恢复后再次失败会被上一段故障留下的键抑制
    expect(redis.del).toHaveBeenCalledWith(`replay:auto-trigger:fail-notify:${PRINCIPAL}`);
  });

  test('入队异常不影响同主播其他记录', async () => {
    mockSettings();
    mockDb({
      sessions: [session],
      records: [
        { id: 31, status: 'pending', start_time: '2026-11-27T12:58:00.000Z' },
        { id: 32, status: 'pending', start_time: '2026-11-27T12:58:30.000Z' },
      ],
    });
    replayQueue.enqueue.mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce({ skipped: false });

    const result = await ReplayAutoTrigger.scan({ ignoreInterval: true });

    expect(result.principals[0]).toMatchObject({ enqueued: 1, skipped: 1 });
  });

  test('房间已软删/非快手：没有存活房间则跳过', async () => {
    mockSettings();
    mockDb({ rooms: [{ id: 9, room_url: 'https://www.huya.com/123' }], sessions: [session] });

    const result = await ReplayAutoTrigger.scan({ ignoreInterval: true });

    expect(result.principals[0]).toMatchObject({ skipped: 'no_room' });
    expect(ReplayService.syncRecords).not.toHaveBeenCalled();
  });

  test('手动扫描与后台会话扫描互斥，不重复请求同一主播', async () => {
    mockSettings();
    mockDb({ sessions: [] });

    let releaseBackground;
    pool.query.mockImplementation(async (sql) => {
      if (sql.includes("key = 'auto_trigger'")) {
        await new Promise((resolve) => {
          releaseBackground = resolve;
        });
      }
      return { rows: [{ principal_id: PRINCIPAL }] };
    });

    ReplayAutoTrigger.scanSessionsInBackground();
    await new Promise((resolve) => setImmediate(resolve));
    const result = await ReplayAutoTrigger.scan({ ignoreInterval: true });

    expect(result).toMatchObject({ skipped: 'running', scheduled: [] });
    expect(ReplayService.syncRecords).not.toHaveBeenCalled();
    releaseBackground();
    await new Promise((resolve) => setImmediate(resolve));
  });

  test('手动扫描与后台定时扫描互斥', async () => {
    mockSettings();
    mockDb({ scheduled: [{ principal_id: 'p1', expr: '* * * * *' }] });

    let releaseBackground;
    ReplayService.syncRecords.mockImplementation(async () => {
      await new Promise((resolve) => {
        releaseBackground = resolve;
      });
      return { created: 0, updated: 0 };
    });

    ReplayAutoTrigger.scheduledTick();
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    const result = await ReplayAutoTrigger.scan({ ignoreInterval: true });

    expect(result).toMatchObject({ skipped: 'running', scheduled: [] });
    releaseBackground();
    await new Promise((resolve) => setImmediate(resolve));
  });

  test('手动扫描异常后释放互斥锁，后台仍可继续扫描', async () => {
    mockSettings();
    mockDb({ sessions: [] });
    pool.query.mockRejectedValueOnce(new Error('database unavailable'));

    await expect(ReplayAutoTrigger.scan({ ignoreInterval: true })).rejects.toThrow('database unavailable');

    ReplayAutoTrigger.scanSessionsInBackground();
    await new Promise((resolve) => {
      pool.query.mockImplementation(async (sql) => {
        if (String(sql).includes("key = 'auto_trigger'")) resolve();
        return { rows: [] };
      });
    });
    const principalQueries = pool.query.mock.calls.filter((call) =>
      String(call[0]).includes("WHERE key = 'auto_trigger' AND value = 'true'")
    );
    expect(principalQueries).toHaveLength(1);
  });

  test('scanSessionsInBackground 是 fire-and-forget：会话扫描异常不外抛', async () => {
    mockSettings();
    mockDb({ sessions: [session] });
    ReplayService.syncRecords.mockRejectedValue(new Error('网络错误'));

    expect(() => ReplayAutoTrigger.scanSessionsInBackground()).not.toThrow();
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    // 单轮失败只记连续失败轮数，不再直接打扰（阈值见 recordSyncFailure）
    expect(redis.incr).toHaveBeenCalledWith(`replay:auto-trigger:fail-streak:${PRINCIPAL}`);
    expect(notify.send).not.toHaveBeenCalled();
  });

  test('scanSessionsInBackground 在上一轮未结束时不重入', async () => {
    mockSettings();
    mockDb({ sessions: [] });

    ReplayAutoTrigger.scanSessionsInBackground();
    ReplayAutoTrigger.scanSessionsInBackground();
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    const principalQueries = pool.query.mock.calls.filter((call) => String(call[0]).includes("key = 'auto_trigger'"));
    expect(principalQueries.length).toBe(1);
  });

  test('会话模式超过 3 个主播时轮转扫描，后面的主播不会永远轮不到', async () => {
    mockSettings();
    const principals = ['p1', 'p2', 'p3', 'p4'];
    mockDb({
      principals,
      rooms: principals.map((p) => ({
        id: p.charCodeAt(1),
        room_url: `https://live.kuaishou.com/u/${p}`,
        polling_enabled: false,
      })),
      sessions: [session],
      records: [],
    });
    ReplayService.extractPrincipalId.mockImplementation((url) => {
      const match = /live\.kuaishou\.com\/u\/([^/?#]+)/.exec(String(url || ''));
      return match ? match[1] : null;
    });

    await ReplayAutoTrigger.scan({ ignoreInterval: true });
    await ReplayAutoTrigger.scan({ ignoreInterval: true });

    const synced = ReplayService.syncRecords.mock.calls.map((call) => call[0].principal_id);
    expect(new Set(synced).size).toBe(4);
  });

  test('会话模式卡住时，scheduledTick 仍能单独跑定时模式', async () => {
    mockSettings();
    const scheduled = [{ principal_id: 'jvhao', expr: '* * * * *' }];
    pool.query.mockImplementation(async (sql) => {
      if (sql.includes('FROM replay_settings')) {
        if (sql.includes('auto_trigger_schedule')) {
          return { rows: scheduled.map((s) => ({ principal_id: s.principal_id, value: s.expr })) };
        }
        return { rows: [{ principal_id: PRINCIPAL }] };
      }
      if (sql.includes('FROM rooms')) {
        return { rows: [{ id: 7, room_url: 'https://live.kuaishou.com/u/p1', polling_enabled: false }] };
      }
      if (sql.includes('FROM recording_sessions')) return { rows: [session] };
      if (sql.includes('FROM replay_records')) return { rows: [] };
      return { rows: [] };
    });

    let releaseSessionSync;
    ReplayService.syncRecords.mockImplementation(async (args) => {
      if (args.principal_id === PRINCIPAL) {
        await new Promise((resolve) => {
          releaseSessionSync = resolve;
        });
        return { created: 0, updated: 0 };
      }
      return { created: 1, updated: 0 };
    });

    ReplayAutoTrigger.scanSessionsInBackground();
    await new Promise((resolve) => setTimeout(resolve, 20));
    ReplayAutoTrigger.scheduledTick();
    await new Promise((resolve) => setTimeout(resolve, 20));

    const scheduledSyncs = ReplayService.syncRecords.mock.calls.filter((call) => call[0].principal_id === 'jvhao');
    expect(scheduledSyncs.length).toBeGreaterThanOrEqual(1);

    releaseSessionSync();
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  test('parsePositiveInt 非法值回退默认', () => {
    const { parsePositiveInt } = ReplayAutoTrigger._internals;
    expect(parsePositiveInt('30', 1800)).toBe(30);
    expect(parsePositiveInt('0', 1800)).toBe(1800);
    expect(parsePositiveInt('-5', 1800)).toBe(1800);
    expect(parsePositiveInt(undefined, 1800)).toBe(1800);
  });
});

describe('ReplayAutoTrigger 同步失败告警阈值与恢复', () => {
  const { recordSyncFailure, recordSyncSuccess } = ReplayAutoTrigger._internals;
  const STREAK_KEY = `replay:auto-trigger:fail-streak:${PRINCIPAL}`;
  const NOTIFY_KEY = `replay:auto-trigger:fail-notify:${PRINCIPAL}`;

  beforeEach(() => {
    jest.clearAllMocks();
    redis.set.mockResolvedValue('OK');
    redis.get.mockResolvedValue(null);
    redis.del.mockResolvedValue(0);
    redis.incr.mockResolvedValue(1);
    redis.expire.mockResolvedValue(1);
    notify.send.mockResolvedValue(undefined);
  });

  test('第 1 轮失败：只计数不告警，日志写明未达阈值', async () => {
    redis.incr.mockResolvedValue(1);

    const result = await recordSyncFailure(PRINCIPAL, 'API 响应格式异常 | HTTP 200');

    expect(result).toEqual({ streak: 1, notified: false });
    expect(notify.send).not.toHaveBeenCalled();
    expect(redis.expire).toHaveBeenCalledWith(STREAK_KEY, 24 * 60 * 60);
    expect(String(moduleLog.warn.mock.calls.at(-1)[0])).toContain('连续第 1 轮同步失败，未达 2 轮告警阈值');
  });

  test('第 2 轮失败：达到阈值，告警内容含连续失败轮数', async () => {
    redis.incr.mockResolvedValue(2);

    const result = await recordSyncFailure(PRINCIPAL, 'cookie 失效');

    expect(result).toEqual({ streak: 2, notified: true });
    expect(notify.send).toHaveBeenCalledTimes(1);
    expect(notify.send.mock.calls[0][0]).toBe('replay_auto_trigger_failed');
    expect(notify.send.mock.calls[0][2]).toContain('连续失败：2 轮');
    expect(notify.send.mock.calls[0][2]).toContain('cookie 失效');
    expect(redis.set).toHaveBeenCalledWith(NOTIFY_KEY, '2', { NX: true, EX: 6 * 60 * 60 });
  });

  test('故障持续：去重键已存在时不再重复推送', async () => {
    redis.incr.mockResolvedValue(5);
    redis.set.mockResolvedValue(null);

    const result = await recordSyncFailure(PRINCIPAL, 'cookie 失效');

    expect(result).toEqual({ streak: 5, notified: false });
    expect(notify.send).not.toHaveBeenCalled();
  });

  test('去重键不可用（Redis 抛错）：退化为无去重直接推送，不静默吞掉真实故障', async () => {
    redis.incr.mockResolvedValue(2);
    redis.set.mockRejectedValue(new Error('redis down'));

    const result = await recordSyncFailure(PRINCIPAL, 'cookie 失效');

    expect(result).toEqual({ streak: 2, notified: true });
    expect(notify.send).toHaveBeenCalledTimes(1);
    expect(notify.send.mock.calls[0][0]).toBe('replay_auto_trigger_failed');
    expect(moduleLog.warn.mock.calls.map((call) => String(call[0])).join('\n')).toContain('去重键不可用');
    // 不能把 Redis 故障谎报成「在去重窗口内」
    expect(moduleLog.info).not.toHaveBeenCalledWith(expect.stringContaining('去重窗口内'));
  });

  test('连续失败计数不可用（Redis 抛错）：不计轮数但照样推送', async () => {
    redis.incr.mockRejectedValue(new Error('redis down'));

    const result = await recordSyncFailure(PRINCIPAL, 'cookie 失效');

    expect(result).toEqual({ streak: null, notified: true });
    expect(notify.send).toHaveBeenCalledTimes(1);
    expect(notify.send.mock.calls[0][2]).not.toContain('连续失败');
  });

  test('成功但计数未达阈值：只清计数，不打扰', async () => {
    redis.get.mockResolvedValue('1');

    const result = await recordSyncSuccess(PRINCIPAL);

    expect(result).toEqual({ streak: 1, recovered: false });
    // 计数键与去重键都清掉：去重键无条件删除，让下一段故障能重新告警
    expect(redis.del.mock.calls.map((call) => call[0])).toEqual([STREAK_KEY, NOTIFY_KEY]);
    expect(notify.send).not.toHaveBeenCalled();
  });

  test('计数缺失（从未失败过）：清计数同样不打扰', async () => {
    redis.get.mockResolvedValue(null);

    const result = await recordSyncSuccess(PRINCIPAL);

    expect(result).toEqual({ streak: 0, recovered: false });
    expect(notify.send).not.toHaveBeenCalled();
  });

  test('恢复：补一条恢复通知，并删掉计数键与 6 小时去重键', async () => {
    redis.get.mockResolvedValue('4');
    // DEL 计数键返回 1 = 这段故障的计数确实还在（即告过警）
    redis.del.mockResolvedValueOnce(1).mockResolvedValue(0);

    const result = await recordSyncSuccess(PRINCIPAL);

    expect(result).toEqual({ streak: 4, recovered: true });
    expect(notify.send).toHaveBeenCalledTimes(1);
    expect(notify.send.mock.calls[0][0]).toBe('replay_auto_trigger_recovered');
    expect(notify.send.mock.calls[0][2]).toContain('连续失败：4 轮');
    expect(redis.del.mock.calls.map((call) => call[0])).toEqual([STREAK_KEY, NOTIFY_KEY]);
  });

  test('恢复通知去重：并发读到同一份计数时，只有 DEL 拿到计数键的那次推通知', async () => {
    redis.get.mockResolvedValue('2');
    // 第一次成功 DEL 计数键返回 1（唯一拿到者）→ 推恢复；并发的第二次返回 0 → 不再重复推
    redis.del.mockResolvedValueOnce(1).mockResolvedValue(0);

    const first = await recordSyncSuccess(PRINCIPAL);
    const second = await recordSyncSuccess(PRINCIPAL);

    expect(first.recovered).toBe(true);
    expect(second.recovered).toBe(false);
    expect(notify.send).toHaveBeenCalledTimes(1);
  });

  test('读计数失败（Redis 抖动）：照常清零计数，不误发恢复通知', async () => {
    redis.get.mockRejectedValue(new Error('redis down'));

    const result = await recordSyncSuccess(PRINCIPAL);

    expect(result).toEqual({ streak: 0, recovered: false });
    expect(redis.del.mock.calls.map((call) => call[0])).toEqual([STREAK_KEY, NOTIFY_KEY]);
    expect(notify.send).not.toHaveBeenCalled();
  });

  test('失败 → 成功 → 再次失败：计数清零，新故障重新按「连续 2 轮」告警', async () => {
    // 第一段故障
    redis.incr.mockResolvedValue(2);
    await recordSyncFailure(PRINCIPAL, '第一段故障');
    expect(notify.send).toHaveBeenCalledTimes(1);

    // 恢复：计数与去重键都被清掉
    redis.get.mockResolvedValue('2');
    redis.del.mockResolvedValueOnce(1).mockResolvedValue(0);
    await recordSyncSuccess(PRINCIPAL);
    expect(notify.send).toHaveBeenCalledTimes(2);
    expect(notify.send.mock.calls[1][0]).toBe('replay_auto_trigger_recovered');

    // 第二段故障第 1 轮：计数从 1 重新开始 → 不告警
    redis.incr.mockResolvedValue(1);
    await recordSyncFailure(PRINCIPAL, '第二段故障');
    expect(notify.send).toHaveBeenCalledTimes(2);

    // 第二段故障第 2 轮：去重键已被恢复流程删除 → 重新告警
    redis.incr.mockResolvedValue(2);
    await recordSyncFailure(PRINCIPAL, '第二段故障');
    expect(notify.send).toHaveBeenCalledTimes(3);
    expect(notify.send.mock.calls[2][0]).toBe('replay_auto_trigger_failed');
  });
});

describe('ReplayAutoTrigger HTTP 手动扫描入口', () => {
  const express = require('express');
  const request = require('supertest');

  function createApp() {
    const app = express();
    app.use(express.json());
    app.use('/api', require('../server/router/replay'));
    return app;
  }

  beforeEach(() => {
    jest.clearAllMocks();
    ReplayAutoTrigger._internals.resetRunning();
    ReplayAutoTrigger._internals.resetCache();
    mockSettings({ replay_auto_trigger_enabled: 'false' });
  });

  test('总开关关闭时返回 disabled，不执行外部同步', async () => {
    const res = await request(createApp()).post('/api/replay/auto-trigger/scan').send({});

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ skipped: 'disabled' });
    expect(ReplayService.syncRecords).not.toHaveBeenCalled();
  });

  test('扫描异常返回 500，而不是未处理 Promise rejection', async () => {
    mockSettings();
    DataService.getSetting.mockRejectedValueOnce(new Error('settings unavailable'));

    const res = await request(createApp()).post('/api/replay/auto-trigger/scan').send({});

    expect(res.status).toBe(500);
    expect(res.body).toEqual({ status: 'Error', message: 'settings unavailable' });
  });
});

describe('ReplayAutoTrigger 定时拉取（cron 模式）', () => {
  const SCHEDULED = [{ principal_id: 'jvhao', expr: '30 6 * * *' }];

  beforeEach(() => {
    jest.clearAllMocks();
    ReplayAutoTrigger._internals.resetRunning();
    ReplayAutoTrigger._internals.resetCache();
    ReplayAutoTrigger._internals.resetScanRound();
    ReplayService.extractPrincipalId.mockImplementation((url) =>
      /live\.kuaishou\.com/.test(String(url || '')) ? PRINCIPAL : null
    );
    redis.set.mockResolvedValue('OK');
    redis.get.mockResolvedValue(null);
    // del 默认返回 0 = 键不存在（未告过警）：recordSyncSuccess 用原子 DEL 的返回值判断是否补恢复通知
    redis.del.mockResolvedValue(0);
    redis.incr.mockResolvedValue(1);
    redis.expire.mockResolvedValue(1);
    redis.exists.mockResolvedValue(0);
    ReplayService.syncRecords.mockResolvedValue({ created: 1, updated: 0 });
    ReplayService.getSettings.mockResolvedValue({ max_count_per_run: '3' });
    notify.send.mockResolvedValue(undefined);
    replayQueue.enqueue.mockResolvedValue({ skipped: false });
    replayQueue.enqueuePrincipal.mockResolvedValue({ enqueued: 2, skipped: 0 });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function mockScheduledDb({ rooms = [] } = {}) {
    pool.query.mockImplementation(async (sql) => {
      if (sql.includes('FROM replay_settings')) {
        return { rows: SCHEDULED.map((s) => ({ principal_id: s.principal_id, value: s.expr })) };
      }
      if (sql.includes('FROM rooms')) return { rows: rooms };
      return { rows: [] };
    });
  }

  test('cronMatches：标准五字段与步进/周日语义', () => {
    const { cronMatches, parseCronField } = ReplayAutoTrigger._internals;
    const at = (h, m, day = 1, month = 1, year = 2026) => new Date(year, month - 1, day, h, m, 0, 0);

    expect(cronMatches('30 6 * * *', at(6, 30))).toBe(true);
    expect(cronMatches('30 6 * * *', at(6, 31))).toBe(false);
    expect(cronMatches('30 6 * * *', at(7, 30))).toBe(false);
    expect(cronMatches('*/15 * * * *', at(8, 45))).toBe(true);
    expect(cronMatches('*/15 * * * *', at(8, 46))).toBe(false);
    expect(cronMatches('0 6 * * 1-5', at(6, 0, 5, 1, 2026))).toBe(true); // 2026-01-05 是周一
    expect(cronMatches('0 6 * * 1-5', at(6, 0, 10, 1, 2026))).toBe(false); // 2026-01-10 是周六
    expect(cronMatches('30 6 * * 0', at(6, 30, 4, 1, 2026))).toBe(true); // 2026-01-04 是周日（getDay=0）
    expect(cronMatches('30 6 * * 7', at(6, 30, 4, 1, 2026))).toBe(true); // 7 与 0 同义
    expect(cronMatches('bad expr', at(6, 30))).toBe(false);
    expect(cronMatches('30 6 * * * *', at(6, 30))).toBe(false);
    expect(parseCronField('5,10,20', 0, 59).has(10)).toBe(true);
  });

  test('parseCronField 拒绝多斜杠/多连字符等非法输入', () => {
    const { parseCronField } = ReplayAutoTrigger._internals;
    expect(parseCronField('*/2/3', 0, 59)).toBeNull();
    expect(parseCronField('1-2-3', 0, 59)).toBeNull();
  });

  test('定时模式逐个判定所有配置了 cron 的主播，不被 MAX 截断', async () => {
    mockSettings();
    const scheduled = ['a', 'b', 'c', 'd'].map((principal_id) => ({ principal_id, expr: '30 6 * * *' }));
    pool.query.mockImplementation(async (sql) => {
      if (sql.includes('FROM replay_settings')) {
        return { rows: scheduled.map((s) => ({ principal_id: s.principal_id, value: s.expr })) };
      }
      if (sql.includes('FROM rooms')) return { rows: [] };
      return { rows: [] };
    });

    const result = await ReplayAutoTrigger.scan({ ignoreInterval: true, now: new Date(2026, 0, 5, 6, 30, 0, 0) });

    expect(result.scheduled).toHaveLength(4);
    expect(result.scheduled.every((item) => item.mode === 'scheduled')).toBe(true);
    expect(ReplayService.syncRecords).toHaveBeenCalledTimes(4);
  });

  test('前一主播同步跨过分钟边界时，后一主播仍按实际分钟触发', async () => {
    mockSettings();
    const scheduled = [
      { principal_id: 'a', expr: '* * * * *' },
      { principal_id: 'b', expr: '1 6 * * *' },
    ];
    pool.query.mockImplementation(async (sql) => {
      if (sql.includes('FROM replay_settings')) {
        return { rows: scheduled.map((s) => ({ principal_id: s.principal_id, value: s.expr })) };
      }
      if (sql.includes('FROM rooms')) return { rows: [] };
      return { rows: [] };
    });

    // 06:00:00 开始本轮，a 的外网同步在 06:01:05 才完成；b 必须在 06:01 命中。
    jest.useFakeTimers().setSystemTime(new Date(2026, 0, 5, 6, 0, 0, 0));
    ReplayService.syncRecords.mockImplementationOnce(async () => {
      jest.setSystemTime(new Date(2026, 0, 5, 6, 1, 5, 0));
      return { created: 0, updated: 0 };
    });

    const result = await ReplayAutoTrigger.scan({ ignoreInterval: true });

    expect(result.scheduled[1]).toMatchObject({ principal_id: 'b', mode: 'scheduled', enqueued: 2 });
    expect(ReplayService.syncRecords).toHaveBeenCalledWith({ principal_id: 'b', count: 3 });
    jest.useRealTimers();
  });

  test('cron 命中：同步 + 按主播 max_count_per_run 入队，无需录制会话', async () => {
    mockSettings();
    mockScheduledDb();

    const result = await ReplayAutoTrigger.scan({ ignoreInterval: true, now: new Date(2026, 0, 5, 6, 30, 0, 0) });

    expect(ReplayService.syncRecords).toHaveBeenCalledWith({ principal_id: 'jvhao', count: 3 });
    expect(replayQueue.enqueuePrincipal).toHaveBeenCalledWith({
      principalId: 'jvhao',
      count: 3,
      skipCompleted: true,
      allowedStatuses: ['pending', 'extracted', 'downloaded', 'cut', 'fixed', 'upload_started'],
    });
    expect(result.scheduled[0]).toMatchObject({ principal_id: 'jvhao', mode: 'scheduled', enqueued: 2 });
  });

  test('cron 未命中：不取号、不查房间、不打快手接口', async () => {
    mockSettings();
    mockScheduledDb();

    const result = await ReplayAutoTrigger.scan({ ignoreInterval: true, now: new Date(2026, 0, 5, 7, 0, 0, 0) });

    expect(result.scheduled[0]).toMatchObject({ skipped: 'not_due' });
    expect(ReplayService.syncRecords).not.toHaveBeenCalled();
    expect(replayQueue.enqueuePrincipal).not.toHaveBeenCalled();
  });

  test('同一分钟第二次触发被去重（分钟锁已存在）', async () => {
    mockSettings();
    mockScheduledDb();
    redis.set.mockResolvedValue(null);

    const result = await ReplayAutoTrigger.scan({ ignoreInterval: true, now: new Date(2026, 0, 5, 6, 30, 0, 0) });

    expect(result.scheduled[0]).toMatchObject({ skipped: 'already_ran' });
    expect(ReplayService.syncRecords).not.toHaveBeenCalled();
  });

  test('定时模式不受扫描周期取号影响：周期锁未拿到时照样判 cron', async () => {
    mockSettings();
    mockScheduledDb();
    redis.set.mockImplementation(async (key) =>
      String(key).startsWith('replay:auto-trigger:scheduled:') ? 'OK' : null
    );

    const result = await ReplayAutoTrigger.scan({ now: new Date(2026, 0, 5, 6, 30, 0, 0) });

    expect(result.skipped).toBe('not_due');
    expect(result.scheduled[0]).toMatchObject({ mode: 'scheduled', enqueued: 2 });
  });

  test('有房间且确定在播：定时拉取本轮跳过', async () => {
    mockSettings();
    mockScheduledDb({ rooms: [{ id: 42, room_url: 'https://live.kuaishou.com/u/jvhao', polling_enabled: true }] });
    ReplayService.extractPrincipalId.mockImplementation(
      (url) => /live\.kuaishou\.com\/u\/([^/?#]+)/.exec(String(url))?.[1] || null
    );
    redis.get.mockResolvedValue(JSON.stringify({ isLive: true, lastPolledAt: new Date().toISOString() }));

    const result = await ReplayAutoTrigger.scan({ ignoreInterval: true, now: new Date(2026, 0, 5, 6, 30, 0, 0) });

    expect(result.scheduled[0]).toMatchObject({ skipped: 'live', mode: 'scheduled' });
    expect(ReplayService.syncRecords).not.toHaveBeenCalled();
  });

  test('定时主播配置列表 60s 缓存：短时间重复扫描不重复查库', async () => {
    mockSettings();
    mockScheduledDb();

    const now = new Date(2026, 0, 5, 6, 30, 0, 0);
    await ReplayAutoTrigger.scan({ ignoreInterval: true, now });
    const replaySettingsQueriesAfterFirst = pool.query.mock.calls.filter((call) =>
      String(call[0]).includes('auto_trigger_schedule')
    ).length;

    await ReplayAutoTrigger.scan({ ignoreInterval: true, now: new Date(now.getTime() + 30 * 1000) });
    const replaySettingsQueriesAfterSecond = pool.query.mock.calls.filter((call) =>
      String(call[0]).includes('auto_trigger_schedule')
    ).length;

    expect(replaySettingsQueriesAfterFirst).toBe(1);
    expect(replaySettingsQueriesAfterSecond).toBe(1); // 命中缓存，不再查库
  });

  test('定时模式同步失败：与会话模式共用同一份连续失败计数，达阈值才告警', async () => {
    mockSettings();
    mockScheduledDb();
    ReplayService.syncRecords.mockRejectedValue(new Error('cookie 失效'));
    redis.incr.mockResolvedValue(1);

    const result = await ReplayAutoTrigger.scan({ ignoreInterval: true, now: new Date(2026, 0, 5, 6, 30, 0, 0) });

    expect(result.scheduled[0]).toMatchObject({ skipped: 'sync_error', mode: 'scheduled' });
    expect(notify.send).not.toHaveBeenCalled();
    expect(redis.incr).toHaveBeenCalledWith(`replay:auto-trigger:fail-streak:${SCHEDULED[0].principal_id}`);

    // 第 2 轮达阈值 → 告警（redis mock 无状态，同一分钟的分钟锁不会拦第二次扫描）
    redis.incr.mockResolvedValue(2);
    await ReplayAutoTrigger.scan({ ignoreInterval: true, now: new Date(2026, 0, 5, 6, 30, 0, 0) });
    expect(notify.send).toHaveBeenCalledTimes(1);
    expect(notify.send.mock.calls[0][0]).toBe('replay_auto_trigger_failed');
  });

  test('定时模式同步成功：清零连续失败计数', async () => {
    mockSettings();
    mockScheduledDb();
    redis.get.mockResolvedValue('2');
    redis.del.mockResolvedValueOnce(1).mockResolvedValue(0);

    await ReplayAutoTrigger.scan({ ignoreInterval: true, now: new Date(2026, 0, 5, 6, 30, 0, 0) });

    const principalId = SCHEDULED[0].principal_id;
    expect(redis.del).toHaveBeenCalledWith(`replay:auto-trigger:fail-streak:${principalId}`);
    expect(redis.del).toHaveBeenCalledWith(`replay:auto-trigger:fail-notify:${principalId}`);
    expect(notify.send).toHaveBeenCalledTimes(1);
    expect(notify.send.mock.calls[0][0]).toBe('replay_auto_trigger_recovered');
  });
});
