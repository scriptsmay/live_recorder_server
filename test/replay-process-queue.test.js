jest.mock('../server/db/redis', () => ({
  lPush: jest.fn(),
  rPop: jest.fn(),
  lLen: jest.fn(),
  lRange: jest.fn(),
  keys: jest.fn(),
  get: jest.fn(),
  set: jest.fn(),
  del: jest.fn(),
  incr: jest.fn(),
  decr: jest.fn(),
}));

jest.mock('../server/db/index', () => ({
  query: jest.fn(),
}));

jest.mock('../server/services/ReplayService', () => ({
  getRecord: jest.fn(),
  updateRecordStatus: jest.fn(),
  listRecords: jest.fn(),
}));

jest.mock('../server/lib/core/replay/video-processor', () => ({
  extract: jest.fn(),
  download: jest.fn(),
  cut: jest.fn(),
  fix: jest.fn(),
}));

jest.mock('../server/lib/core/replay/ReplayUploadService', () => ({
  executeUpload: jest.fn(),
  getBlockingUploadRecord: jest.fn(),
}));

jest.mock('fs', () => {
  const actual = jest.requireActual('fs');
  return {
    ...actual,
    statSync: jest.fn(),
  };
});

const fs = require('fs');
const redis = require('../server/db/redis');
const pool = require('../server/db/index');
const ReplayService = require('../server/services/ReplayService');
const videoProcessor = require('../server/lib/core/replay/video-processor');
const ReplayUploadService = require('../server/lib/core/replay/ReplayUploadService');
const replayQueue = require('../server/lib/core/ReplayProcessQueue');

beforeEach(() => {
  jest.clearAllMocks();
  fs.statSync.mockImplementation(() => ({ isFile: () => true }));
  redis.keys.mockResolvedValue([]);
  redis.get.mockResolvedValue(null);
  redis.set.mockResolvedValue('OK');
  ReplayUploadService.getBlockingUploadRecord.mockResolvedValue(null);
  replayQueue.isRunning = false;
  replayQueue.concurrency = 1;
  replayQueue.activeTasks.clear();
});

describe('ReplayProcessQueue', () => {
  test('init 读取并发配置并重置 processing counter', async () => {
    pool.query.mockResolvedValueOnce({ rows: [{ value: '3' }] });
    redis.del.mockResolvedValue(1);

    await replayQueue.init();

    expect(replayQueue.concurrency).toBe(3);
    expect(redis.del).toHaveBeenCalledWith('replay_process_processing_count');
  });

  test('enqueue 写入 Redis 队列', async () => {
    redis.lPush.mockResolvedValue(1);

    await replayQueue.enqueue({ replayRecordId: 10, action: 'extract' });

    expect(redis.set).toHaveBeenCalledWith('replay:queued:record:10', expect.any(String), { NX: true, EX: 86400 });
    expect(redis.lPush).toHaveBeenCalledWith(
      'replay_process_queue',
      JSON.stringify({ replayRecordId: 10, action: 'extract' })
    );
  });

  test('enqueue 已在队列中时跳过重复入队', async () => {
    redis.set.mockResolvedValueOnce(null);

    const result = await replayQueue.enqueue({ replayRecordId: 10, action: 'all' });

    expect(result.skipped).toBe(true);
    expect(result.reason).toBe('queued');
    expect(redis.lPush).not.toHaveBeenCalled();
  });

  test('enqueue 已有上传中记录时跳过重复入队', async () => {
    ReplayUploadService.getBlockingUploadRecord.mockResolvedValueOnce({ id: 7, status: 'uploading' });

    const result = await replayQueue.enqueue({ replayRecordId: 10, action: 'all' });

    expect(result.skipped).toBe(true);
    expect(result.reason).toBe('upload_uploading');
    expect(redis.lPush).not.toHaveBeenCalled();
  });

  test('enqueuePrincipal 返回实际入队和跳过数量', async () => {
    ReplayService.listRecords.mockResolvedValue({
      rows: [
        { id: 10, status: 'pending' },
        { id: 11, status: 'completed' },
        { id: 12, status: 'pending' },
      ],
      total: 3,
    });
    ReplayUploadService.getBlockingUploadRecord
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 9, status: 'uploading' });

    const result = await replayQueue.enqueuePrincipal({ principalId: 'abc', count: 3 });

    expect(result).toEqual({ enqueued: 1, skipped: 1 });
    expect(redis.lPush).toHaveBeenCalledTimes(1);
  });

  test('enqueuePrincipal 支持 allowedStatuses 白名单（自动触发用，排除 failed/cancelled/uploaded）', async () => {
    ReplayService.listRecords.mockResolvedValue({
      rows: [
        { id: 10, status: 'pending' },
        { id: 11, status: 'failed' },
        { id: 12, status: 'cancelled' },
        { id: 13, status: 'uploaded' },
        { id: 14, status: 'downloaded' },
      ],
      total: 5,
    });
    ReplayUploadService.getBlockingUploadRecord.mockResolvedValue(null);

    const result = await replayQueue.enqueuePrincipal({
      principalId: 'abc',
      count: 5,
      allowedStatuses: ['pending', 'extracted', 'downloaded', 'cut', 'fixed', 'upload_started'],
    });

    expect(result).toEqual({ enqueued: 2, skipped: 0 });
    expect(redis.lPush).toHaveBeenCalledTimes(2);
  });

  test('processTask 获取不到记录时直接返回', async () => {
    ReplayService.getRecord.mockResolvedValue(null);

    await replayQueue.processTask({ replayRecordId: 10, action: 'extract' });

    expect(redis.set).not.toHaveBeenCalled();
  });

  test('processTask 记录锁存在时跳过处理', async () => {
    ReplayService.getRecord.mockResolvedValue({ id: 10, principal_id: 'abc' });
    redis.set.mockResolvedValueOnce(null);

    await replayQueue.processTask({ replayRecordId: 10, action: 'extract' });

    expect(videoProcessor.extract).not.toHaveBeenCalled();
  });

  test('runAction extract 成功后更新状态', async () => {
    const record = { id: 10, principal_id: 'abc', m3u8_url: 'https://example.com/a.m3u8' };
    videoProcessor.extract.mockResolvedValue({ success: true, m3u8Url: record.m3u8_url });
    ReplayService.updateRecordStatus.mockResolvedValue({ ...record, status: 'extracted' });

    await replayQueue.runAction(record, 'extract');

    expect(ReplayService.updateRecordStatus).toHaveBeenCalledWith(10, 'extracted', {
      m3u8_url: record.m3u8_url,
      error_message: '',
    });
  });

  test('runAction extract 支持 force 重新提取 m3u8', async () => {
    const record = { id: 10, principal_id: 'abc', m3u8_url: 'https://example.com/old.m3u8' };
    videoProcessor.extract.mockResolvedValue({ success: true, m3u8Url: 'https://example.com/new.m3u8' });
    ReplayService.updateRecordStatus.mockResolvedValue({ ...record, status: 'extracted' });

    await replayQueue.runAction(record, 'extract', { force: true });

    expect(videoProcessor.extract).toHaveBeenCalledWith(
      record,
      expect.objectContaining({
        force: true,
      })
    );
    expect(ReplayService.updateRecordStatus).toHaveBeenCalledWith(10, 'extracted', {
      m3u8_url: 'https://example.com/new.m3u8',
      error_message: '',
    });
  });

  test('runAction download 步骤成功后更新状态', async () => {
    const record = { id: 10, principal_id: 'abc', m3u8_url: 'https://example.com/a.m3u8' };
    videoProcessor.download.mockResolvedValue({ success: true, rawFilePath: '/tmp/a.mp4', fileSize: 2048 });
    ReplayService.updateRecordStatus.mockResolvedValue({
      ...record,
      status: 'downloaded',
      raw_file_path: '/tmp/a.mp4',
    });

    await replayQueue.runAction(record, 'download');

    expect(ReplayService.updateRecordStatus).toHaveBeenCalledWith(10, 'downloaded', {
      raw_file_path: '/tmp/a.mp4',
      file_size: 2048,
      error_message: '',
    });
  });

  test('runAction 步骤失败时抛出错误', async () => {
    const record = { id: 10, principal_id: 'abc' };
    videoProcessor.extract.mockResolvedValue({ success: false, error: 'm3u8 提取失败' });

    await expect(replayQueue.runAction(record, 'extract')).rejects.toThrow('m3u8 提取失败');
  });

  test('runAction unknown action 抛出错误', async () => {
    const record = { id: 10, principal_id: 'abc' };

    await expect(replayQueue.runAction(record, 'unknown_action')).rejects.toThrow('未知回放动作');
  });

  test('runAction backup 步骤已移除，抛出未知动作错误', async () => {
    const record = { id: 10, principal_id: 'abc' };

    // backup 已移除，应抛出未知动作错误
    await expect(replayQueue.runAction(record, 'backup')).rejects.toThrow('未知回放动作');
  });

  test('runAction all 执行完整 pipeline', async () => {
    const record = { id: 10, principal_id: 'abc', cut_file_paths: '["/tmp/a.mkv"]' };
    videoProcessor.extract.mockResolvedValue({ success: true, m3u8Url: 'https://example.com/a.m3u8' });
    videoProcessor.download.mockResolvedValue({ success: true, rawFilePath: '/tmp/a.mp4', fileSize: 1024 });
    videoProcessor.cut.mockResolvedValue({ success: true, cutFilePaths: ['/tmp/a_part.mkv'] });
    videoProcessor.fix.mockResolvedValue({
      success: true,
      fixedFilePaths: ['/tmp/a_fixed.mp4'],
      finalFilePaths: ['/tmp/a_fixed.mp4'],
    });

    ReplayUploadService.executeUpload.mockResolvedValue({ success: true });

    ReplayService.updateRecordStatus.mockImplementation((id, status, fields) => {
      return Promise.resolve({ id, status, ...fields, cut_file_paths: JSON.stringify(['/tmp/a_part.mkv']) });
    });

    await replayQueue.runAction(record, 'all', { force: true });

    expect(videoProcessor.extract).toHaveBeenCalled();
    expect(videoProcessor.download).toHaveBeenCalled();
    expect(videoProcessor.cut).toHaveBeenCalled();
    expect(videoProcessor.fix).not.toHaveBeenCalled();
    expect(ReplayUploadService.executeUpload).toHaveBeenCalled();
  });

  test('runAction all 默认复用已有切片产物并直接投稿', async () => {
    const record = {
      id: 10,
      principal_id: 'abc',
      status: 'failed',
      m3u8_url: 'https://example.com/a.m3u8',
      raw_file_path: '/tmp/missing.ts',
      cut_file_paths: '["/tmp/a_part.mkv"]',
    };
    fs.statSync.mockImplementation((filePath) => {
      if (filePath === '/tmp/a_part.mkv') return { isFile: () => true };
      throw new Error('ENOENT');
    });

    ReplayUploadService.executeUpload.mockResolvedValue({ error: false, upload_record_id: 1 });

    await replayQueue.runAction(record, 'all');

    expect(videoProcessor.extract).not.toHaveBeenCalled();
    expect(videoProcessor.download).not.toHaveBeenCalled();
    expect(videoProcessor.cut).not.toHaveBeenCalled();
    expect(ReplayUploadService.executeUpload).toHaveBeenCalledWith(10, { force: false });
  });

  test('runAction all force=true 从头执行并传递 force 给下载步骤', async () => {
    const record = {
      id: 10,
      principal_id: 'abc',
      status: 'cut',
      m3u8_url: 'https://example.com/old.m3u8',
      cut_file_paths: '["/tmp/a_part.mkv"]',
    };
    videoProcessor.extract.mockResolvedValue({ success: true, m3u8Url: 'https://example.com/new.m3u8' });
    videoProcessor.download.mockResolvedValue({ success: true, rawFilePath: '/tmp/a.mp4', fileSize: 1024 });
    videoProcessor.cut.mockResolvedValue({ success: true, cutFilePaths: ['/tmp/a_part.mkv'] });
    ReplayUploadService.executeUpload.mockResolvedValue({ error: false, upload_record_id: 1 });
    ReplayService.updateRecordStatus.mockImplementation((id, status, fields) =>
      Promise.resolve({ ...record, id, status, ...fields })
    );

    await replayQueue.runAction(record, 'all', { force: true });

    expect(videoProcessor.extract).toHaveBeenCalledWith(
      expect.objectContaining({ id: 10 }),
      expect.objectContaining({ force: true })
    );
    expect(videoProcessor.download).toHaveBeenCalledWith(
      expect.objectContaining({ id: 10 }),
      expect.objectContaining({ force: true })
    );
    expect(videoProcessor.cut).toHaveBeenCalled();
    expect(ReplayUploadService.executeUpload).toHaveBeenCalledWith(10, { force: true });
  });

  test('enqueue 缺少 replayRecordId 时抛出错误', async () => {
    await expect(replayQueue.enqueue({})).rejects.toThrow('缺少 replayRecordId');
    await expect(replayQueue.enqueue(null)).rejects.toThrow('缺少 replayRecordId');
  });

  test('getStatus 返回队列状态', async () => {
    redis.lLen.mockResolvedValue(3);
    redis.get.mockResolvedValue('1');
    replayQueue.activeTasks.set(10, {
      recordId: 10,
      principalId: 'abc',
      action: 'download',
      step: 'download',
      pid: 1234,
      command: 'yt-dlp url',
      startedAt: '2026-06-18T00:00:00.000Z',
    });

    const status = await replayQueue.getStatus();

    expect(status.queue_length).toBe(3);
    expect(status.processing).toBe(1);
    expect(status.concurrency).toBe(1);
    expect(status.active).toEqual([
      {
        record_id: 10,
        principal_id: 'abc',
        action: 'download',
        step: 'download',
        pid: 1234,
        command: 'yt-dlp url',
        started_at: '2026-06-18T00:00:00.000Z',
      },
    ]);
  });

  test('cancelRecord 终止运行中的子进程并更新状态', async () => {
    jest.useFakeTimers();
    const proc = {
      pid: 4321,
      exitCode: null,
      signalCode: null,
      killed: false,
      kill: jest.fn(),
    };
    replayQueue.activeTasks.set(10, {
      recordId: 10,
      principalId: 'abc',
      action: 'all',
      step: 'download',
      proc,
      pid: 4321,
      command: 'yt-dlp url',
      startedAt: '2026-06-18T00:00:00.000Z',
      runtime: { cancelled: false },
      logStream: { write: jest.fn() },
    });
    ReplayService.updateRecordStatus.mockResolvedValue({ id: 10, status: 'cancelled' });

    const result = await replayQueue.cancelRecord(10);

    expect(result.cancelled).toBe(true);
    expect(proc.kill).toHaveBeenCalledWith('SIGTERM');
    jest.advanceTimersByTime(5000);
    expect(proc.kill).toHaveBeenCalledWith('SIGKILL');
    expect(ReplayService.updateRecordStatus).toHaveBeenCalledWith(10, 'cancelled', {
      error_message: '用户取消任务',
    });
    expect(replayQueue.activeTasks.get(10).runtime.cancelled).toBe(true);
    jest.useRealTimers();
  });

  test('cancelRecord 非运行任务返回未取消', async () => {
    const result = await replayQueue.cancelRecord(999);

    expect(result.cancelled).toBe(false);
    expect(result.message).toBe('回放任务未在运行中');
  });
});
