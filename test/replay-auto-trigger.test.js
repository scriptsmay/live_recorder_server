/**
 * v1.15.0 回放自动触发单测
 *
 * 覆盖：全局总开关、replay_enabled、扫描限频、无主播、直播中跳过、
 * 无已结束会话、窗口内无回放、状态白名单、双回放、同步失败节流通知、
 * scanInBackground 的 fire-and-forget 语义。
 */

jest.mock('../server/db/index', () => ({ query: jest.fn() }));
jest.mock('../server/db/redis', () => ({ get: jest.fn(), set: jest.fn(), del: jest.fn() }));
jest.mock('../server/services/DataService', () => ({ getSetting: jest.fn() }));
jest.mock('../server/services/ReplayService', () => ({
  extractPrincipalId: jest.fn(),
  syncRecords: jest.fn(),
}));
jest.mock('../server/lib/core/notify', () => ({ send: jest.fn() }));
jest.mock('../server/lib/core/ReplayProcessQueue', () => ({ enqueue: jest.fn() }));
jest.mock('../server/lib/core/logger', () => {
  const noop = () => {};
  return { createModuleLogger: () => ({ info: noop, warn: noop, error: noop, debug: noop }) };
});

const pool = require('../server/db/index');
const redis = require('../server/db/redis');
const DataService = require('../server/services/DataService');
const ReplayService = require('../server/services/ReplayService');
const notify = require('../server/lib/core/notify');
const replayQueue = require('../server/lib/core/ReplayProcessQueue');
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
  rooms = [{ id: 7, room_url: 'https://live.kuaishou.com/u/p1' }],
  sessions,
  records = [],
} = {}) {
  pool.query.mockImplementation(async (sql) => {
    if (sql.includes('FROM replay_settings')) return { rows: principals.map((p) => ({ principal_id: p })) };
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
    ReplayService.extractPrincipalId.mockImplementation((url) =>
      /live\.kuaishou\.com/.test(String(url || '')) ? PRINCIPAL : null
    );
    redis.set.mockResolvedValue('OK');
    redis.get.mockResolvedValue(null);
    ReplayService.syncRecords.mockResolvedValue({ created: 1, updated: 0 });
    notify.send.mockResolvedValue(undefined);
    replayQueue.enqueue.mockResolvedValue({ skipped: false });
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

  test('扫描限频：取号失败则本轮跳过', async () => {
    mockSettings();
    mockDb();
    redis.set.mockResolvedValue(null);

    const result = await ReplayAutoTrigger.scan();

    expect(result).toEqual({ skipped: 'not_due' });
    expect(redis.set).toHaveBeenCalledWith(
      'replay:auto-trigger:scan-lock',
      expect.any(String),
      expect.objectContaining({ NX: true, EX: 1800 })
    );
    expect(pool.query).not.toHaveBeenCalled();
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

    expect(result).toEqual({ skipped: 'no_principal', principals: [] });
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

  test('同步失败：本轮跳过并发一次失败通知，6 小时内不重复通知', async () => {
    mockSettings();
    mockDb({ sessions: [session] });
    ReplayService.syncRecords.mockRejectedValue(new Error('cookie 失效'));

    const result = await ReplayAutoTrigger.scan({ ignoreInterval: true });
    expect(result.principals[0]).toMatchObject({ skipped: 'sync_error', error: 'cookie 失效' });
    expect(notify.send).toHaveBeenCalledTimes(1);
    expect(notify.send.mock.calls[0][0]).toBe('replay_auto_trigger_failed');

    // 节流键已存在 → 第二次不再通知
    redis.set.mockResolvedValue(null);
    await ReplayAutoTrigger.scan({ ignoreInterval: true });
    expect(notify.send).toHaveBeenCalledTimes(1);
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

  test('scanInBackground 是 fire-and-forget：同步异常不外抛', async () => {
    mockSettings();
    mockDb({ sessions: [session] });
    ReplayService.syncRecords.mockRejectedValue(new Error('网络错误'));

    expect(() => ReplayAutoTrigger.scanInBackground()).not.toThrow();
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    expect(notify.send).toHaveBeenCalled();
  });

  test('scanInBackground 在上一轮未结束时不重入', async () => {
    mockSettings();
    mockDb({ sessions: [] });

    ReplayAutoTrigger.scanInBackground();
    ReplayAutoTrigger.scanInBackground();
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    const principalQueries = pool.query.mock.calls.filter((call) => String(call[0]).includes('FROM replay_settings'));
    expect(principalQueries.length).toBe(1);
  });

  test('parsePositiveInt 非法值回退默认', () => {
    const { parsePositiveInt } = ReplayAutoTrigger._internals;
    expect(parsePositiveInt('30', 1800)).toBe(30);
    expect(parsePositiveInt('0', 1800)).toBe(1800);
    expect(parsePositiveInt('-5', 1800)).toBe(1800);
    expect(parsePositiveInt(undefined, 1800)).toBe(1800);
  });
});
