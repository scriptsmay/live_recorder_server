const { spawnSync } = require('child_process');
const path = require('path');

const ROOT = path.join(__dirname, '..');

function renderProduction(env = {}) {
  return spawnSync(
    'docker',
    [
      'compose',
      '-f',
      'docker/docker-compose.yml',
      '-f',
      'docker/docker-compose.prod.yml',
      '-f',
      'docker/docker-compose.cron.yml',
      'config',
      '--format',
      'json',
    ],
    {
      cwd: ROOT,
      encoding: 'utf8',
      env: {
        ...process.env,
        APP_VERSION: 'v-test',
        EXTERNAL_NETWORK_NAME: 'test-network',
        ...env,
      },
    }
  );
}

describe('生产 Compose 加密主密钥门禁', () => {
  test('未配置 SECRET_ENCRYPTION_KEY 时 config 拒绝渲染', () => {
    const env = { ...process.env, APP_VERSION: 'v-test', EXTERNAL_NETWORK_NAME: 'test-network' };
    delete env.SECRET_ENCRYPTION_KEY;
    const result = spawnSync(
      'docker',
      [
        'compose',
        '-f',
        'docker/docker-compose.yml',
        '-f',
        'docker/docker-compose.prod.yml',
        '-f',
        'docker/docker-compose.cron.yml',
        'config',
        '--quiet',
      ],
      { cwd: ROOT, encoding: 'utf8', env }
    );

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('SECRET_ENCRYPTION_KEY');
  });

  test('配置后实际注入主服务环境，而不是仅用于 Compose 插值', () => {
    const marker = 'ab'.repeat(32);
    const result = renderProduction({ SECRET_ENCRYPTION_KEY: marker });

    expect(result.status).toBe(0);
    const config = JSON.parse(result.stdout);
    expect(config.services.live_recorder_server.environment.SECRET_ENCRYPTION_KEY).toBe(marker);
    expect(result.stderr).not.toContain(marker);
  });
});
