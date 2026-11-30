jest.mock('../server/db/index', () => ({
  query: jest.fn(),
}));

const DanmakuRecorder = require('../server/lib/core/danmaku/DanmakuRecorder');

// ============================================================
// _normalizeEvent 时间戳处理测试
// ============================================================

/**
 * v1.15.0：全局弹幕开关迁移到 danmaku_enabled，旧的 kuaishou_danmaku_enabled
 * 保留作为兼容回退（下版本弃用）。这两个用例锁住「新键优先、旧键兜底」。
 */
describe('DanmakuRecorder 全局弹幕开关读取（新键优先 / 旧键兼容）', () => {
  const DataService = require('../server/services/DataService');

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('_startCapture 读取 danmaku_enabled=true 时不读取旧键', async () => {
    const pool = require('../server/db/index');
    const prevDir = process.env.VIDEO_DOWNLOAD_DIR;
    process.env.VIDEO_DOWNLOAD_DIR = '/tmp/xhs-danmaku-enabled-test';

    const spy = jest
      .spyOn(DataService, 'getSetting')
      .mockImplementation(async (key, defaultValue) => (key === 'danmaku_enabled' ? 'true' : defaultValue));
    const fs = require('fs');
    jest.spyOn(fs, 'existsSync').mockReturnValue(true);
    jest.spyOn(fs, 'openSync').mockReturnValue(99);
    pool.query.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [{ id: 1234 }] });

    try {
      const captureId = await DanmakuRecorder.startCapture({
        sessionId: 81,
        roomId: 31,
        roomUrl: 'https://www.huya.com/81181',
        platform: 'huya',
        recordingStartedAt: 1700000000000,
      });
      expect(captureId).toBe(1234);
      expect(spy).toHaveBeenCalledWith('danmaku_enabled', null);
      expect(spy).not.toHaveBeenCalledWith('kuaishou_danmaku_enabled', 'false');
      expect(spy).not.toHaveBeenCalledWith('danmaku_enabled', 'true');
    } finally {
      if (prevDir === undefined) delete process.env.VIDEO_DOWNLOAD_DIR;
      else process.env.VIDEO_DOWNLOAD_DIR = prevDir;
    }
  });

  test('danmaku_enabled=false 明确关闭时，即使旧键 kuaishou_danmaku_enabled=true 也不采集', async () => {
    const fs = require('fs');
    const DataService = require('../server/services/DataService');
    jest
      .spyOn(DataService, 'getSetting')
      .mockImplementation(async (key, _defaultValue) => (key === 'danmaku_enabled' ? 'false' : 'true'));
    const openSpy = jest.spyOn(fs, 'openSync');

    const captureId = await DanmakuRecorder.startCapture({
      sessionId: 82,
      roomId: 32,
      roomUrl: 'https://www.huya.com/82282',
      platform: 'huya',
      recordingStartedAt: 1700000000000,
    });

    expect(captureId).toBeNull();
    expect(openSpy).not.toHaveBeenCalled();
    expect(DataService.getSetting).toHaveBeenCalledWith('danmaku_enabled', null);
    expect(DataService.getSetting).not.toHaveBeenCalledWith('kuaishou_danmaku_enabled', 'false');
  });

  test('_writeOrphanBatch 在 danmaku_enabled 缺失时回退读取旧键 kuaishou_danmaku_enabled', async () => {
    const DataService = require('../server/services/DataService');
    jest
      .spyOn(DataService, 'getSetting')
      .mockImplementation(async (key, defaultValue) => (key === 'kuaishou_danmaku_enabled' ? 'true' : defaultValue));
    const fs = require('fs');
    jest.spyOn(fs, 'existsSync').mockReturnValue(true);
    jest.spyOn(fs, 'appendFileSync').mockImplementation(() => {});
    const pool = require('../server/db/index');
    pool.query
      .mockReset()
      .mockResolvedValueOnce({ rowCount: 0, rows: [] })
      .mockResolvedValueOnce({ rows: [{ id: 5678 }] });

    const res = await DanmakuRecorder.writeBatch('https://live.kuaishou.com/u/legacy-switch-test', [
      { ts_abs_ms: 1700000005000, type: 'comment', user: 'Legacy', text: 'old-key-fallback' },
    ]);
    expect(res.orphan).toMatchObject({ id: 5678, event_count: 1 });
    expect(DataService.getSetting).toHaveBeenCalledWith('danmaku_enabled', null);
    expect(DataService.getSetting).toHaveBeenCalledWith('kuaishou_danmaku_enabled', 'false');
  });
});

/**
 * 迁移 SQL 采用静态检查：migrate() 依赖真实 pg client，这里锁住「存量库旧键=true 时继承到新键」的
 * SQL 语义以及默认值存在性，防止后续改动误删这段兼容逻辑。
 */
describe('migrate.js 中 danmaku_enabled 迁移继承', () => {
  const fs = require('fs');
  const path = require('path');
  const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'db', 'migrate.js'), 'utf8');

  test('迁移保留 kuaishou_danmaku_enabled 兼容键（不删除、不改存量值）', () => {
    expect(src).toContain("['kuaishou_danmaku_enabled', 'false']");
  });

  test('首次插入 danmaku_enabled 时继承旧键当前值，且不覆盖用户后续修改', () => {
    expect(src).toMatch(/INSERT\s+INTO\s+settings\s*\(key,\s*value\)\s+VALUES\s*\('danmaku_enabled'/);
    expect(src).toMatch(/SELECT\s+value\s+FROM\s+settings\s+WHERE\s+key\s*=\s*'kuaishou_danmaku_enabled'/);
    expect(src).toMatch(/COALESCE\(NULLIF\(/);
    expect(src).toMatch(/ON\s+CONFLICT\s*\(key\)\s+DO\s+NOTHING/);
    expect(src).not.toMatch(/UPDATE\s+settings\s+AS\s+new/);
  });
});

describe('DanmakuRecorder._normalizeEvent — 时间戳优先级', () => {
  const SESSION_START = 1700000000000; // 固定基准时间

  test('ts_abs_ms 优先于 ts_ms', () => {
    const event = {
      ts_abs_ms: SESSION_START + 5000,
      ts_ms: 99999, // 应该被忽略
      type: 'comment',
      user: 'Alice',
      text: 'hello',
    };

    const result = DanmakuRecorder._normalizeEvent(event, SESSION_START);
    expect(result.ts_ms).toBe(5000);
  });

  test('ts_ms > 0 时作为合法时间戳使用', () => {
    const event = {
      ts_ms: SESSION_START + 3000,
      type: 'comment',
      user: 'Bob',
      text: 'test',
    };

    const result = DanmakuRecorder._normalizeEvent(event, SESSION_START);
    expect(result.ts_ms).toBe(3000);
  });

  test('ts_ms = 0 不被当作合法值（falsy bug 修复）', () => {
    const event = {
      ts_ms: 0,
      type: 'comment',
      user: 'Charlie',
      text: 'zero-ts',
    };

    // 不提供 _receivedAt，会 fallback 到 Date.now()
    const nowBefore = Date.now();
    const result = DanmakuRecorder._normalizeEvent(event, SESSION_START);
    const nowAfter = Date.now();

    // tsRelative 应该基于 Date.now() - SESSION_START，是一个很大的正数
    expect(result.ts_ms).toBeGreaterThanOrEqual(nowBefore - SESSION_START);
    expect(result.ts_ms).toBeLessThanOrEqual(nowAfter - SESSION_START);
  });

  test('ts_ms = 0 时使用 _receivedAt 兜底', () => {
    const receivedAt = SESSION_START + 8000;
    const event = {
      ts_ms: 0,
      _receivedAt: receivedAt,
      type: 'comment',
      user: 'Dave',
      text: 'with-receivedAt',
    };

    const result = DanmakuRecorder._normalizeEvent(event, SESSION_START);
    expect(result.ts_ms).toBe(8000);
  });

  test('ts_ms 和 ts_abs_ms 都为 0 时回退到 _receivedAt', () => {
    const receivedAt = SESSION_START + 12000;
    const event = {
      ts_ms: 0,
      ts_abs_ms: 0,
      _receivedAt: receivedAt,
      type: 'comment',
      user: 'Eve',
      text: 'all-zero',
    };

    const result = DanmakuRecorder._normalizeEvent(event, SESSION_START);
    expect(result.ts_ms).toBe(12000);
  });

  test('ts_ms 和 ts_abs_ms 都为 undefined 时回退到 _receivedAt', () => {
    const receivedAt = SESSION_START + 15000;
    const event = {
      _receivedAt: receivedAt,
      type: 'comment',
      user: 'Frank',
      text: 'no-ts',
    };

    const result = DanmakuRecorder._normalizeEvent(event, SESSION_START);
    expect(result.ts_ms).toBe(15000);
  });

  test('时间戳不会被截断为负数', () => {
    // 事件时间早于会话开始
    const event = {
      ts_abs_ms: SESSION_START - 5000,
      type: 'comment',
      user: 'Grace',
      text: 'early-event',
    };

    const result = DanmakuRecorder._normalizeEvent(event, SESSION_START);
    expect(result.ts_ms).toBe(0); // Math.max(0, ...) 保护
  });

  test('sessionStartMs = 0 时直接使用绝对时间戳', () => {
    const event = {
      ts_abs_ms: 1700000005000,
      type: 'comment',
      user: 'Hank',
      text: 'no-session',
    };

    const result = DanmakuRecorder._normalizeEvent(event, 0);
    expect(result.ts_ms).toBe(1700000005000);
  });
});

// ============================================================
// _normalizeEvent 事件类型测试
// ============================================================

describe('DanmakuRecorder._normalizeEvent — 事件类型', () => {
  const SESSION_START = 1700000000000;

  test('comment 类型正确提取 username、user_id 和 text', () => {
    const event = {
      ts_abs_ms: SESSION_START + 1000,
      type: 'comment',
      user: 'TestUser',
      userId: 'uid_123',
      text: 'Hello World',
    };

    const result = DanmakuRecorder._normalizeEvent(event, SESSION_START);
    expect(result.type).toBe('comment');
    expect(result.username).toBe('TestUser');
    expect(result.user_id).toBe('uid_123');
    expect(result.text).toBe('Hello World');
  });

  test('comment 兼容 username 字段名', () => {
    const event = {
      ts_abs_ms: SESSION_START + 1500,
      type: 'comment',
      username: 'CompatUser',
      user_id: 'uid_compat',
      text: 'test compat',
    };

    const result = DanmakuRecorder._normalizeEvent(event, SESSION_START);
    expect(result.username).toBe('CompatUser');
    expect(result.user_id).toBe('uid_compat');
  });

  test('gift 类型正确提取 username、gift_name 和 count', () => {
    const event = {
      ts_abs_ms: SESSION_START + 2000,
      type: 'gift',
      user: 'Gifter',
      userId: 'uid_gift',
      giftName: 'rocket',
      count: 5,
    };

    const result = DanmakuRecorder._normalizeEvent(event, SESSION_START);
    expect(result.type).toBe('gift');
    expect(result.username).toBe('Gifter');
    expect(result.user_id).toBe('uid_gift');
    expect(result.gift_name).toBe('rocket');
    expect(result.count).toBe(5);
  });

  test('like 类型正确提取 count', () => {
    const event = {
      ts_abs_ms: SESSION_START + 3000,
      type: 'like',
      count: 42,
    };

    const result = DanmakuRecorder._normalizeEvent(event, SESSION_START);
    expect(result.type).toBe('like');
    expect(result.count).toBe(42);
  });

  test('username 字段超长被截断到 64 字符', () => {
    const event = {
      ts_abs_ms: SESSION_START + 4000,
      type: 'comment',
      user: 'A'.repeat(100),
      text: 'test',
    };

    const result = DanmakuRecorder._normalizeEvent(event, SESSION_START);
    expect(result.username.length).toBe(64);
  });

  test('text 字段超长被截断到 512 字符', () => {
    const event = {
      ts_abs_ms: SESSION_START + 5000,
      type: 'comment',
      user: 'test',
      text: 'B'.repeat(600),
    };

    const result = DanmakuRecorder._normalizeEvent(event, SESSION_START);
    expect(result.text.length).toBe(512);
  });
});

// ============================================================
// writeBatch 批次时间戳分配测试
// ============================================================

describe('DanmakuRecorder.writeBatch — 批次时间戳分配', () => {
  const fs = require('fs');

  beforeEach(() => {
    // 模拟一个活跃的 session
    DanmakuRecorder.activeSessions.set('http://test-room', {
      sessionId: 1,
      captureId: 1,
      fd: null, // 不需要真实文件描述符
      startedAt: 1700000000000,
      eventCount: 0,
      outputDir: '/tmp/test',
      rawPath: '/tmp/test/danmaku.jsonl',
    });

    // mock fs.writeSync 以捕获写入内容
    jest.spyOn(fs, 'writeSync').mockImplementation(() => {});
  });

  afterEach(() => {
    DanmakuRecorder.activeSessions.clear();
    jest.restoreAllMocks();
  });

  test('ts_ms=0 的批量事件获得不同的 _receivedAt', () => {
    const events = [
      { ts_ms: 0, type: 'comment', user: 'A', text: 'msg1' },
      { ts_ms: 0, type: 'comment', user: 'B', text: 'msg2' },
      { ts_ms: 0, type: 'comment', user: 'C', text: 'msg3' },
    ];

    // 捕获 _normalizeEvent 的输入
    const normalizeSpy = jest.spyOn(DanmakuRecorder, '_normalizeEvent');

    DanmakuRecorder.writeBatch('http://test-room', events);

    // 每条事件都应该被处理
    expect(normalizeSpy).toHaveBeenCalledTimes(3);

    // 检查分配给每条事件的 _receivedAt 是递增的
    const receivedAts = normalizeSpy.mock.calls.map((call) => call[0]._receivedAt);
    expect(receivedAts[0]).toBeDefined();
    expect(receivedAts[1]).toBeDefined();
    expect(receivedAts[2]).toBeDefined();
    expect(receivedAts[1]).toBeGreaterThan(receivedAts[0]);
    expect(receivedAts[2]).toBeGreaterThan(receivedAts[1]);

    normalizeSpy.mockRestore();
  });

  test('已有合法 ts_ms 的事件不会被分配 _receivedAt', () => {
    const events = [
      { ts_ms: 1700000005000, type: 'comment', user: 'A', text: 'has-ts' },
      { ts_ms: 0, type: 'comment', user: 'B', text: 'no-ts' },
    ];

    const normalizeSpy = jest.spyOn(DanmakuRecorder, '_normalizeEvent');

    DanmakuRecorder.writeBatch('http://test-room', events);

    // 第一条有合法 ts_ms，不应被分配 _receivedAt
    expect(normalizeSpy.mock.calls[0][0]._receivedAt).toBeUndefined();
    // 第二条 ts_ms=0，应该被分配 _receivedAt
    expect(normalizeSpy.mock.calls[1][0]._receivedAt).toBeDefined();

    normalizeSpy.mockRestore();
  });

  test('有合法 ts_abs_ms 的事件不会被分配 _receivedAt', () => {
    const events = [{ ts_abs_ms: 1700000010000, type: 'comment', user: 'A', text: 'has-abs-ts' }];

    const normalizeSpy = jest.spyOn(DanmakuRecorder, '_normalizeEvent');

    DanmakuRecorder.writeBatch('http://test-room', events);

    expect(normalizeSpy.mock.calls[0][0]._receivedAt).toBeUndefined();

    normalizeSpy.mockRestore();
  });

  test('writeBatch 对带追踪参数的小红书直播间 URL 自动规范化后命中活跃采集会话', async () => {
    DanmakuRecorder.activeSessions.set('https://www.xiaohongshu.com/livestream/570523582342626238', {
      sessionId: 42,
      captureId: 99,
      fd: 10,
      startedAt: 1700000000000,
      eventCount: 0,
      rawPath: '/tmp/test/42.jsonl',
    });

    const res = await DanmakuRecorder.writeBatch(
      'https://www.xiaohongshu.com/livestream/570523582342626238?track_id=live_a2a_chat&source=web_feed&xsec_token=abc',
      [{ ts_abs_ms: 1700000005000, type: 'comment', user: 'XhsUser', userId: 'u_xhs', text: '加油' }]
    );

    expect(res).toEqual({ written: 1, error: null });
    expect(
      DanmakuRecorder.activeSessions.get('https://www.xiaohongshu.com/livestream/570523582342626238').eventCount
    ).toBe(1);
  });

  test('writeBatch 能命中以 dynpath 旧形式注册的活跃采集会话', async () => {
    DanmakuRecorder.activeSessions.set('https://www.xiaohongshu.com/livestream/dynpathX/570523582342626238', {
      sessionId: 43,
      captureId: 100,
      fd: 11,
      startedAt: 1700000000000,
      eventCount: 0,
      rawPath: '/tmp/test/43.jsonl',
    });

    const res = await DanmakuRecorder.writeBatch(
      'https://www.xiaohongshu.com/livestream/570523582342626238?xsec_token=abc',
      [{ ts_abs_ms: 1700000005000, type: 'comment', user: 'XhsUser', text: '旧键命中' }]
    );

    expect(res).toEqual({ written: 1, error: null });
    expect(
      DanmakuRecorder.activeSessions.get('https://www.xiaohongshu.com/livestream/dynpathX/570523582342626238')
        .eventCount
    ).toBe(1);
  });

  test('_writeOrphanBatch 对小红书直播间登记 platform=xiaohongshu 而非硬编码 kuaishou', async () => {
    const pool = require('../server/db/index');
    const DataService = require('../server/services/DataService');
    const prevDir = process.env.VIDEO_DOWNLOAD_DIR;
    process.env.VIDEO_DOWNLOAD_DIR = '/tmp/xhs-orphan-test';

    jest.spyOn(DataService, 'getSetting').mockResolvedValueOnce('true');
    const fs = require('fs');
    jest.spyOn(fs, 'existsSync').mockReturnValue(true);
    jest.spyOn(fs, 'appendFileSync').mockImplementation(() => {});
    pool.query.mockResolvedValueOnce({ rowCount: 0, rows: [] }).mockResolvedValueOnce({ rows: [{ id: 777 }] });

    try {
      const res = await DanmakuRecorder.writeBatch(
        'https://www.xiaohongshu.com/livestream/570523582342626238?xsec_token=abc',
        [{ ts_abs_ms: 1700000005000, type: 'comment', user: 'XhsUser', text: '孤儿弹幕' }]
      );

      expect(res.error).toBe('no_active_session');
      expect(res.orphan).toMatchObject({ id: 777, event_count: 1 });
      expect(pool.query).toHaveBeenLastCalledWith(
        expect.stringContaining('INSERT INTO danmaku_capture_records'),
        expect.arrayContaining(['https://www.xiaohongshu.com/livestream/570523582342626238', 'xiaohongshu'])
      );
    } finally {
      if (prevDir === undefined) delete process.env.VIDEO_DOWNLOAD_DIR;
      else process.env.VIDEO_DOWNLOAD_DIR = prevDir;
    }
  });

  test('startCapture 在全局开关关闭但房间级 extensionDanmakuEnabled=true 时仍正常启动采集', async () => {
    const pool = require('../server/db/index');
    const DataService = require('../server/services/DataService');
    const prevDir = process.env.VIDEO_DOWNLOAD_DIR;
    process.env.VIDEO_DOWNLOAD_DIR = '/tmp/xhs-capture-test';

    jest.spyOn(DataService, 'getSetting').mockResolvedValueOnce('false');
    const fs = require('fs');
    jest.spyOn(fs, 'existsSync').mockReturnValue(true);
    jest.spyOn(fs, 'openSync').mockReturnValue(99);
    pool.query.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [{ id: 888 }] });

    try {
      const captureId = await DanmakuRecorder.startCapture({
        sessionId: 71,
        roomId: 25,
        roomUrl: 'https://www.xiaohongshu.com/livestream/570523582342626238',
        platform: 'xiaohongshu',
        recordingStartedAt: 1700000000000,
        extensionDanmakuEnabled: true,
      });

      expect(captureId).toBe(888);
      expect(DanmakuRecorder.isCapturing('https://www.xiaohongshu.com/livestream/570523582342626238')).toBe(true);
    } finally {
      if (prevDir === undefined) delete process.env.VIDEO_DOWNLOAD_DIR;
      else process.env.VIDEO_DOWNLOAD_DIR = prevDir;
    }
  });

  test('extensionDanmakuEnabled 对非扩展采集平台（huya）不启动采集', async () => {
    const DataService = require('../server/services/DataService');
    jest.spyOn(DataService, 'getSetting').mockResolvedValueOnce('false');
    const openSpy = jest.spyOn(fs, 'openSync');

    const captureId = await DanmakuRecorder.startCapture({
      sessionId: 72,
      roomId: 22,
      roomUrl: 'https://www.huya.com/721931',
      platform: 'huya',
      recordingStartedAt: 1700000000000,
      extensionDanmakuEnabled: true,
    });

    expect(captureId).toBeNull();
    expect(openSpy).not.toHaveBeenCalled();
    expect(DanmakuRecorder.isCapturing('https://www.huya.com/721931')).toBe(false);
  });

  test('同一房间同一录制会话重复 startCapture 幂等，不会重复打开文件描述符', async () => {
    const pool = require('../server/db/index');
    const DataService = require('../server/services/DataService');
    const prevDir = process.env.VIDEO_DOWNLOAD_DIR;
    process.env.VIDEO_DOWNLOAD_DIR = '/tmp/xhs-idempotent-test';

    jest.spyOn(DataService, 'getSetting').mockResolvedValue('false');
    const fs = require('fs');
    jest.spyOn(fs, 'existsSync').mockReturnValue(true);
    const openSpy = jest.spyOn(fs, 'openSync').mockReturnValue(99);
    pool.query.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [{ id: 999 }] });

    try {
      const params = {
        sessionId: 73,
        roomId: 26,
        roomUrl: 'https://www.xiaohongshu.com/livestream/570523582342626239',
        platform: 'xiaohongshu',
        recordingStartedAt: 1700000000000,
        extensionDanmakuEnabled: true,
      };

      const first = await DanmakuRecorder.startCapture(params);
      const second = await DanmakuRecorder.startCapture(params);

      expect(first).toBe(999);
      expect(second).toBe(999);
      expect(openSpy).toHaveBeenCalledTimes(1);
    } finally {
      if (prevDir === undefined) delete process.env.VIDEO_DOWNLOAD_DIR;
      else process.env.VIDEO_DOWNLOAD_DIR = prevDir;
    }
  });
});
