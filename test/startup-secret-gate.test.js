const fs = require('fs');
const path = require('path');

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
});
