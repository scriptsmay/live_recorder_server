const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');

describe('启动期主密钥门禁', () => {
  test('lifecycle.bootstrap 在启动前调用 validateMasterKey 并失败退出', () => {
    const src = fs.readFileSync(path.join(ROOT, 'server/lib/core/lifecycle.js'), 'utf8');
    expect(src).toMatch(/validateMasterKey\(\)/);
    const validateIdx = src.indexOf('validateMasterKey()');
    const listenIdx = src.indexOf('app.listen(');
    expect(validateIdx).toBeGreaterThan(-1);
    expect(listenIdx).toBeGreaterThan(validateIdx);
    expect(src.slice(validateIdx, listenIdx)).toMatch(/process\.exit\(1\)/);
  });

  test('真实 app 进程缺少主密钥时退出，且不触发 DB 迁移', () => {
    const result = spawnSync(
      process.execPath,
      [
        '-e',
        `const Module = require('module');
         const original = Module._load;
         Module._load = function(request, parent, main) {
           if (parent && parent.filename.endsWith('/server/lib/core/lifecycle.js') && request === '../../db/migrate') {
             return { migrate: async () => { console.log('MIGRATION_CALLED'); } };
           }
           return original.call(this, request, parent, main);
         };
         require('./server/app');`,
      ],
      {
        cwd: ROOT,
        encoding: 'utf8',
        env: { ...process.env, SECRET_ENCRYPTION_KEY: '', NODE_ENV: 'test' },
        timeout: 10000,
      }
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('SECRET_ENCRYPTION_KEY');
    expect(result.stdout).not.toContain('MIGRATION_CALLED');
  });
});
