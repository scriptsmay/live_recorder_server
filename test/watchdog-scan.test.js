// 看门狗主循环应记录「扫描开始 / 扫描完成（含耗时）」info 日志。
// v1.7.19 将扫描边界日志从 important 降级为 info，避免 2880 行/天镜像进 server.log。
// 通过 mock logger 捕获 watchdog 模块日志器的 info 调用，避免运行真实内部任务。
jest.mock('../server/db/index', () => ({ query: jest.fn().mockResolvedValue({ rows: [] }) }));
jest.mock('../server/services/DataService', () => ({ getSetting: jest.fn().mockResolvedValue('30') }));
jest.mock('../server/services/UploadService', () => ({ scanPendingAutoUpload: jest.fn().mockResolvedValue() }));
jest.mock('../server/lib/core/downloaders/DownloaderFactory', () => ({ getActiveDownloader: jest.fn() }));
jest.mock('../server/lib/core/scan-files', () => ({ scanRecordingFiles: jest.fn().mockResolvedValue({}) }));
jest.mock('../server/lib/core/TranscodeQueue', () => ({ enqueue: jest.fn() }));
jest.mock('../server/lib/core/hls-generator', () => ({
  generateForRecording: jest.fn().mockResolvedValue({ success: true }),
}));
jest.mock('../server/lib/core/logger', () => ({
  createModuleLogger: jest.fn(() => ({
    info: jest.fn(),
    important: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  })),
}));

const { createModuleLogger } = require('../server/lib/core/logger');
const { runWatchdog, stop } = require('../server/lib/core/watchdog');

describe('watchdog scan boundary logs', () => {
  afterEach(() => {
    stop(); // 清除 setTimeout，避免打开句柄 / 测试挂起
    jest.restoreAllMocks();
    jest.clearAllMocks();
  });

  test('logs scan start and completion (with duration) as info', async () => {
    await runWatchdog();

    expect(createModuleLogger).toHaveBeenCalledWith('watchdog');
    // v1.15.0：watchdog 顶部新增了 ReplayAutoTrigger，它也会建一个模块 logger，
    // 因此不能再用 mock.results[0]，必须按模块名取对应的 logger
    const watchdogLoggerIndex = createModuleLogger.mock.calls.findIndex((c) => c[0] === 'watchdog');
    const logger = createModuleLogger.mock.results[watchdogLoggerIndex].value;
    const infoCalls = logger.info.mock.calls.map((c) => c[0]);

    expect(infoCalls.some((m) => m.includes('扫描开始'))).toBe(true);

    const completion = infoCalls.find((m) => m.includes('扫描完成'));
    expect(completion).toBeDefined();
    expect(completion).toMatch(/扫描完成.*耗时\s*\d+\s*ms/);
  });
});
