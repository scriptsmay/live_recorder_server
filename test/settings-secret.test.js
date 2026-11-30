jest.mock('../server/db/index', () => ({ query: jest.fn() }));
jest.mock('../server/lib/core/TranscodeQueue', () => ({ reloadConcurrency: jest.fn() }));

const express = require('express');
const request = require('supertest');

const pool = require('../server/db/index');
const { encryptSecret, validateMasterKey } = require('../server/lib/utils/secret-crypto');

const KEY = 'a'.repeat(64);
const SECRET_KEY = 'ai_analysis_api_key';

let app;
let previousKey;

beforeAll(() => {
  const instance = express();
  instance.use(express.json());
  instance.use('/api', require('../server/router/settings'));
  app = instance;
});

beforeEach(() => {
  previousKey = process.env.SECRET_ENCRYPTION_KEY;
  process.env.SECRET_ENCRYPTION_KEY = KEY;
  jest.clearAllMocks();
});

afterEach(() => {
  if (previousKey === undefined) delete process.env.SECRET_ENCRYPTION_KEY;
  else process.env.SECRET_ENCRYPTION_KEY = previousKey;
});

describe('settings 路由 API Key 脱敏读写', () => {
  test('GET /api/settings 只返回脱敏串，不含明文或密文', async () => {
    const cipher = encryptSecret('sk-abcdef123456');
    pool.query.mockResolvedValueOnce({
      rows: [
        { key: SECRET_KEY, value: cipher },
        { key: 'other', value: 'plain' },
      ],
    });

    const res = await request(app).get('/api/settings');

    expect(res.status).toBe(200);
    expect(res.body.map[SECRET_KEY]).toBe('****3456');
    expect(res.body.data.find((r) => r.key === SECRET_KEY).value).toBe('****3456');
    const body = JSON.stringify(res.body);
    expect(body).not.toContain('sk-abcdef123456');
    expect(body).not.toContain(cipher);
  });

  test('全量 PUT /api/settings 跳过 ai_analysis_api_key', async () => {
    pool.query.mockResolvedValueOnce({ rows: [] });

    const res = await request(app).put('/api/settings').send({ ai_analysis_api_key: '****3456', other: '1' });

    expect(res.status).toBe(200);
    const values = pool.query.mock.calls[0][1];
    expect(values).not.toContain(SECRET_KEY);
    expect(values).not.toContain('****3456');
    expect(values).toContain('other');
    expect(values).toContain('1');
  });

  test('单项 PUT 传空串不写库', async () => {
    const res = await request(app).put(`/api/settings/${SECRET_KEY}`).send({ value: '   ' });

    expect(res.status).toBe(200);
    expect(pool.query).not.toHaveBeenCalled();
  });

  test('显式 clear=true 清除页面 Key，响应不再返回脱敏串', async () => {
    pool.query.mockResolvedValueOnce({ rows: [] });

    const res = await request(app).put(`/api/settings/${SECRET_KEY}`).send({ clear: true });

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ key: SECRET_KEY, cleared: true, masked: '' });
    expect(pool.query).toHaveBeenCalledWith('DELETE FROM settings WHERE key = $1', [SECRET_KEY]);
  });

  test('显式清除不需要主密钥，可用于主密钥轮换后的恢复', async () => {
    delete process.env.SECRET_ENCRYPTION_KEY;
    pool.query.mockResolvedValueOnce({ rows: [] });

    const res = await request(app).put(`/api/settings/${SECRET_KEY}`).send({ clear: true });

    expect(res.status).toBe(200);
    expect(res.body.data.cleared).toBe(true);
  });

  test('单项 PUT 传新值写入 v1 密文，解密后为明文', async () => {
    pool.query.mockResolvedValueOnce({ rows: [{ key: SECRET_KEY }] });

    const res = await request(app).put(`/api/settings/${SECRET_KEY}`).send({ value: 'sk-new' });

    expect(res.status).toBe(200);
    const values = pool.query.mock.calls[0][1];
    expect(values).toContain(SECRET_KEY);
    const cipher = values[1];
    expect(cipher).toMatch(/^v1:/);
    const { decryptSecret } = require('../server/lib/utils/secret-crypto');
    expect(decryptSecret(cipher)).toBe('sk-new');
    expect(cipher).not.toContain('sk-new');
    // 响应只回脱敏串，供前端局部更新，避免重新拉全量设置覆盖未保存编辑
    expect(res.body.data).toEqual({ key: SECRET_KEY, masked: '****-new' });
  });

  test('单项 PUT 主密钥无效时返回 400，不写库', async () => {
    delete process.env.SECRET_ENCRYPTION_KEY;
    expect(validateMasterKey().ok).toBe(false);

    const res = await request(app).put(`/api/settings/${SECRET_KEY}`).send({ value: 'sk-new' });

    expect(res.status).toBe(400);
    expect(pool.query).not.toHaveBeenCalled();
  });

  test('主密钥无效时 GET 该 key 返回空串且不报错', async () => {
    const cipher = encryptSecret('sk-abc'); // 先用有效 key 生成密文夹具
    delete process.env.SECRET_ENCRYPTION_KEY;
    pool.query.mockResolvedValueOnce({ rows: [{ key: SECRET_KEY, value: cipher }] });

    const res = await request(app).get('/api/settings');

    expect(res.status).toBe(200);
    expect(res.body.map[SECRET_KEY]).toBe('');
  });

  test('解密失败的密文在 GET 时返回空串', async () => {
    pool.query.mockResolvedValueOnce({ rows: [{ key: SECRET_KEY, value: 'v1:aaaa:bbbb:cccc' }] });

    const res = await request(app).get('/api/settings');

    expect(res.status).toBe(200);
    expect(res.body.map[SECRET_KEY]).toBe('');
    expect(JSON.stringify(res.body)).not.toContain('v1:aaaa:bbbb:cccc');
  });
});
