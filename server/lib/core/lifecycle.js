const migrate = require('../../db/migrate');
const redis = require('../../db/redis');
const watchdog = require('./watchdog');
const fileCleanupScheduler = require('./FileCleanupScheduler');
const { pollingManager } = require('./polling');
const RecorderService = require('../../services/RecorderService');
const SeasonService = require('../../services/SeasonService');
const transcodeQueue = require('./TranscodeQueue');
const replayProcessQueue = require('./ReplayProcessQueue');
const { ensureAdminCredentials } = require('./auth-init');
const { getAccessLogStream, getServerLogStream } = require('./logger');
const LogCleanupService = require('../../services/LogCleanupService');
const hlsCleanupService = require('../../services/HLSCleanupService');
const { validateMasterKey } = require('../../lib/utils/secret-crypto');

const logCleanupService = new LogCleanupService();

async function bootstrap(app, port) {
  const keyCheck = validateMasterKey();
  if (!keyCheck.ok) {
    console.error('[启动失败] SECRET_ENCRYPTION_KEY 未配置或格式非法（需 64 位 hex，可用 openssl rand -hex 32 生成）');
    process.exit(1);
  }
  try {
    await migrate();
    await ensureAdminCredentials();

    const keys = await redis.keys('active_task:*');
    for (const key of keys) {
      await redis.del(key);
    }

    await RecorderService.cleanupStaleRecordings();
    await RecorderService.cleanupStaleUploads();
    await SeasonService.resumePending();
    await logCleanupService.cleanup();
    logCleanupService.start();
    await transcodeQueue.init();
    await replayProcessQueue.init();
    watchdog.start();
    fileCleanupScheduler.start();
    hlsCleanupService.start();

    app.listen(port, () => {
      console.log(`K-Recorder 已启动，端口 ${port}`);
    });

    pollingManager.start().catch((err) => {
      console.error('[PollingManager] 启动失败:', err.message);
    });
  } catch (err) {
    console.error('[启动失败] 初始化出错:', err);
    process.exit(1);
  }
}

async function gracefulShutdown(signal) {
  console.log(`[退出] 收到 ${signal}，正在关闭服务...`);

  try {
    await pollingManager.stop();
    watchdog.stop();
    fileCleanupScheduler.stop();
    hlsCleanupService.stop();
    logCleanupService.stop();

    const serverLogStream = getServerLogStream();
    if (serverLogStream) {
      serverLogStream.end();
    }

    const accessLogStream = getAccessLogStream();
    if (accessLogStream) {
      accessLogStream.end();
    }

    // 优雅关闭 Redis 连接（M11 修复）
    try {
      await redis.disconnect();
    } catch (redisErr) {
      console.warn('[退出] Redis 断开失败:', redisErr.message);
    }

    console.log('[退出] 所有资源已清理');
  } catch (err) {
    console.error('[退出] 清理资源时出错:', err);
  } finally {
    process.exit(0);
  }
}

function registerShutdownHandlers() {
  process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
  process.on('SIGINT', () => gracefulShutdown('SIGINT'));

  process.on('uncaughtException', (err) => {
    console.error('[未捕获的异常]:', err);
    gracefulShutdown('uncaughtException');
  });

  process.on('unhandledRejection', (reason) => {
    console.error('[未处理的Promise拒绝]:', reason);
    gracefulShutdown('unhandledRejection');
  });
}

module.exports = {
  bootstrap,
  gracefulShutdown,
  registerShutdownHandlers,
};
