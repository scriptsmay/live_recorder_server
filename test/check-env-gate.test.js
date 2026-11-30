const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

describe('check-env 主密钥门禁', () => {
  test('check-env.sh 必填清单含 SECRET_ENCRYPTION_KEY 且校验 64 位 hex', () => {
    const script = fs.readFileSync(path.join(ROOT, 'scripts/check-env.sh'), 'utf8');
    const section5 = script.slice(script.indexOf('# ─── 5.'), script.indexOf('# ─── 6.'));
    expect(section5).toMatch(/check_env\s+"SECRET_ENCRYPTION_KEY"/);
    expect(section5).toMatch(/\[0-9a-fA-F\]\{64\}/);
  });

  test('.env.example 标注 SECRET_ENCRYPTION_KEY 必填与 64 位', () => {
    const example = fs.readFileSync(path.join(ROOT, '.env.example'), 'utf8');
    expect(example).toMatch(/^SECRET_ENCRYPTION_KEY=/m);
    const lines = example.split('\n');
    const idx = lines.findIndex((line) => line.startsWith('SECRET_ENCRYPTION_KEY='));
    const context = lines.slice(Math.max(0, idx - 3), idx).join('\n');
    expect(context).toMatch(/必填/);
    expect(context).toMatch(/64/);
  });

  test('check-env.sh 不回显主密钥值', () => {
    const script = fs.readFileSync(path.join(ROOT, 'scripts/check-env.sh'), 'utf8');
    expect(script).not.toMatch(/log_(pass|fail|warn).*SECRET_ENCRYPTION_KEY.*\$SECRET_ENCRYPTION_KEY/);
  });
});
