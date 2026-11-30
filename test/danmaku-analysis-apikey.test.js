/**
 * AI Key 读取链单测：页面密文优先 → env 兜底；解密失败 fail-closed。
 * 通过 mock 依赖驱动 analyzeSession，验证传给 LLM 客户端的 apiKey。
 */

jest.mock('../server/db/index', () => ({ query: jest.fn() }));
jest.mock('../server/db/redis', () => ({
  get: jest.fn(),
  set: jest.fn(),
  setEx: jest.fn(),
  del: jest.fn(),
}));
jest.mock('../server/services/DataService', () => ({ getSetting: jest.fn() }));
jest.mock('../server/config/config', () => ({ AI_ANALYSIS_API_KEY: '', AI_ANALYSIS_FALLBACK_MODELS: '' }));
jest.mock('../server/lib/core/llm/litellm-client', () => ({
  completeWithFallback: jest.fn(),
  DEFAULT_MODEL: 'deepseek-v4.1-flash',
  DEFAULT_FALLBACK_MODELS: ['glm-5.3-flash'],
  DEFAULT_TEMPERATURE: 0.3,
  DEFAULT_MAX_TOKENS: 8000,
}));

const fs = require('fs');
const os = require('os');
const path = require('path');

// tool.js 在模块加载时读取 VIDEO_DOWNLOAD_DIR，必须在 require 服务之前设置
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'analysis-key-'));
process.env.VIDEO_DOWNLOAD_DIR = TMP_DIR;
fs.mkdirSync(path.join(TMP_DIR, 'danmaku'), { recursive: true });
const DataService = require('../server/services/DataService');
const llm = require('../server/lib/core/llm/litellm-client');
const svc = require('../server/services/DanmakuAnalysisService');
const { encryptSecret } = require('../server/lib/utils/secret-crypto');

const KEY = 'a'.repeat(64);
const SESSION_ID = 9001;
let tmpDir;
let previousKey;

beforeAll(() => {
  process.env.SECRET_ENCRYPTION_KEY = KEY;
  tmpDir = TMP_DIR;
  // 造一条有弹幕的 JSONL，让流程走到 LLM 调用点
  const jsonl = Array.from({ length: 30 }, (_, i) =>
    JSON.stringify({ type: 'comment', ts_ms: 1000 + i * 1000, text: `弹幕${i}`, user_id: `u${i}`, username: '观众' })
  ).join('\n');
  fs.writeFileSync(path.join(tmpDir, 'danmaku', `${SESSION_ID}.jsonl`), jsonl);
});

afterAll(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

beforeEach(() => {
  previousKey = process.env.AI_ANALYSIS_API_KEY;
  process.env.AI_ANALYSIS_API_KEY = 'sk-from-env';
  require('../server/config/config').AI_ANALYSIS_API_KEY = 'sk-from-env';
  jest.clearAllMocks();
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  DataService.getSetting.mockImplementation(async (key, def) => {
    if (key === 'ai_analysis_base_url') return 'https://llm.example.com/v1';
    if (key === 'ai_analysis_api_key') return '';
    if (key === 'ai_analysis_model') return 'test-model';
    return def;
  });
  llm.completeWithFallback.mockResolvedValue({
    data: {
      session_summary: '测试总结',
      atmosphere_tags: ['热闹'],
      fan_nicknames: [],
      fan_concerns: [],
      highlights: [],
    },
    model: 'test-model',
  });
});

afterEach(() => {
  jest.restoreAllMocks();
  if (previousKey === undefined) delete process.env.AI_ANALYSIS_API_KEY;
  else process.env.AI_ANALYSIS_API_KEY = previousKey;
});

async function runAnalysis() {
  // 直接驱动流水线核心：只依赖 JSONL 文件、DataService 与 LLM 客户端（均已 mock）。
  return svc._runPipeline(String(SESSION_ID), { room_url: 'https://live.kuaishou.com/u/test' });
}

describe('analyzeSession AI Key 读取链', () => {
  test('页面密文优先于 env key', async () => {
    DataService.getSetting.mockImplementation(async (key, def) => {
      if (key === 'ai_analysis_base_url') return 'https://llm.example.com/v1';
      if (key === 'ai_analysis_api_key') return encryptSecret('sk-from-page');
      if (key === 'ai_analysis_model') return 'test-model';
      return def;
    });

    await runAnalysis();

    const call = llm.completeWithFallback.mock.calls[0]?.[0];
    expect(call?.apiKey).toBe('sk-from-page');
  });

  test('settings 为空时回落到 env key', async () => {
    await runAnalysis();

    const call = llm.completeWithFallback.mock.calls[0]?.[0];
    expect(call?.apiKey).toBe('sk-from-env');
  });

  test('密文篡改时跳过 LLM，llm_error 含解密失败', async () => {
    DataService.getSetting.mockImplementation(async (key, def) => {
      if (key === 'ai_analysis_base_url') return 'https://llm.example.com/v1';
      if (key === 'ai_analysis_api_key') return 'v1:bad:bad:bad';
      return def;
    });

    const res = await runAnalysis();

    expect(llm.completeWithFallback).not.toHaveBeenCalled();
    expect(res.llm_error).toMatch(/解密失败/);
    expect(JSON.stringify(res)).not.toContain('v1:bad:bad:bad');
  });
});
