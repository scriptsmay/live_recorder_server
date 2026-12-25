'use strict';

jest.mock('../server/db/index', () => ({ query: jest.fn() }));
jest.mock('../server/db/redis', () => ({ get: jest.fn(), set: jest.fn(), del: jest.fn() }));
jest.mock('../server/services/DataService', () => ({
  getSetting: jest.fn(async () => ''),
}));
jest.mock('../server/services/ReplayService', () => ({
  upsertRecord: jest.fn(async () => ({ id: 1 })),
  getRecordByReplayId: jest.fn(async () => null),
  getSettings: jest.fn(async () => ({ principal_name: '' })),
}));

const ReplayService = require('../server/services/ReplayService');
const {
  generateHxfalcon,
  buildHeaders,
  getKuaishouCookies,
  formatTimestamp,
  selectBestStreamFromV3,
  syncReplays,
  fetchLiveList,
  describeResponse,
  describeValueShape,
  sanitizeResponseText,
} = require('../server/lib/core/replay/KuaishouReplayClient');

/**
 * 构造 fetch 响应替身：KuaishouReplayClient 先 text() 再自行 JSON.parse，
 * 因此必须在 text() 上给全文而不是 json()。
 */
function fakeResponse(body, { status = 200, statusText = 'OK', contentType = 'application/json' } = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText,
    headers: { get: (name) => (String(name).toLowerCase() === 'content-type' ? contentType : null) },
    text: async () => text,
  };
}

// 与 KuaishouReplayClient.BODY_PREVIEW_MAX 对齐：摘要里 body 前缀的最大长度
const BODY_PREVIEW_MAX = 300;

let warnSpy;

beforeEach(() => {
  jest.clearAllMocks();
  delete process.env.POLLING_KUAISHOU_COOKIE;
  // 响应异常会 console.warn（生产期镜像进 server.log），测试里静音并断言
  warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  warnSpy.mockRestore();
});

describe('KuaishouReplayClient', () => {
  describe('generateHxfalcon', () => {
    test('空 kww 返回空字符串', () => {
      expect(generateHxfalcon('')).toBe('');
      expect(generateHxfalcon(null)).toBe('');
      expect(generateHxfalcon(undefined)).toBe('');
    });

    test('生成以 HUDR_ 开头的字符串', () => {
      const result = generateHxfalcon('test-kww-value');
      expect(result).toMatch(/^HUDR_/);
    });

    test('每次生成不同的值', () => {
      const a = generateHxfalcon('test');
      const b = generateHxfalcon('test');
      expect(a).not.toBe(b);
    });
  });

  describe('formatTimestamp', () => {
    test('固定使用 Asia/Shanghai 时区', () => {
      expect(formatTimestamp('2026-06-17T11:30:05.000Z')).toBe('2026-06-17_19_30_05');
    });
  });

  describe('syncReplays', () => {
    test('使用 principal_name 设置生成可读文件名', async () => {
      global.fetch = jest.fn(async () =>
        fakeResponse({
          data: {
            list: [
              {
                id: 'r1',
                playUrl: 'https://live.kuaishou.com/playback/r1',
                createTime: '2026-06-17T11:30:05.000Z',
                duration: 60,
              },
            ],
          },
        })
      );
      ReplayService.getSettings.mockResolvedValueOnce({ principal_name: '主播名' });

      await syncReplays('abc', 1);

      expect(ReplayService.getSettings).toHaveBeenCalledWith('abc');
      expect(ReplayService.upsertRecord).toHaveBeenCalledWith(
        expect.objectContaining({
          principal_name: '主播名',
          video_file_name: '主播名_2026-06-17_19_30_05',
        })
      );
    });
  });

  describe('响应异常摘要（脱敏）', () => {
    const PRINCIPAL = '3xhpa8nk4a7xdg6';

    test('格式异常：摘要含 HTTP 状态、结构层与 body 前缀', async () => {
      global.fetch = jest.fn(async () => fakeResponse({ result: 400002, message: '请求过快，请稍后再试' }));

      const result = await fetchLiveList(PRINCIPAL, { cookie: 'did=web_x' }, 3);

      expect(result.error).toContain('API 响应格式异常');
      expect(result.error).toContain('HTTP 200');
      expect(result.error).toContain('content-type=application/json');
      expect(result.error).toContain('bodyLen=');
      // 顶层 result=400002 是快手风控码，结构摘要要能看出来
      expect(result.error).toContain('structure={result:number,message:string}');
      expect(result.error).toContain('请求过快');

      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(String(warnSpy.mock.calls[0][0])).toContain(PRINCIPAL);
      expect(String(warnSpy.mock.calls[0][0])).toContain('structure={result:number,message:string}');
    });

    test('data 存在但 list 不是数组：结构摘要能定位到具体层级', async () => {
      global.fetch = jest.fn(async () => fakeResponse({ data: { result: 1, list: null } }));

      const result = await fetchLiveList(PRINCIPAL, { cookie: '' }, 3);

      expect(result.error).toContain('structure={data:{result:number,list:null}}');
    });

    test('风控 HTML（非 JSON）：报「响应非 JSON」并带 content-type', async () => {
      global.fetch = jest.fn(async () =>
        fakeResponse('<html><title>验证码</title></html>', { contentType: 'text/html; charset=utf-8' })
      );

      const result = await fetchLiveList(PRINCIPAL, { cookie: '' }, 3);

      expect(result.error).toContain('响应非 JSON');
      expect(result.error).toContain('content-type=text/html; charset=utf-8');
      expect(result.error).toContain('structure=非JSON');
      expect(result.error).toContain('<title>验证码</title>');
    });

    test('HTTP 非 2xx：错误信息带状态码与响应摘要', async () => {
      global.fetch = jest.fn(async () =>
        fakeResponse('{"error":"too many requests"}', { status: 429, statusText: 'Too Many Requests' })
      );

      const result = await fetchLiveList(PRINCIPAL, { cookie: '' }, 3);

      expect(result.error).toContain('HTTP 429: Too Many Requests');
      expect(result.error).toContain('structure={error:string}');
      expect(warnSpy).toHaveBeenCalledTimes(1);
    });

    test('同步失败抛出的错误里带上摘要（随日志与告警一起出去）', async () => {
      global.fetch = jest.fn(async () => fakeResponse({ result: 400002 }));
      ReplayService.getSettings.mockResolvedValueOnce({ principal_name: '主播' });

      await expect(syncReplays('abc', 1)).rejects.toThrow(/获取回放列表失败: API 响应格式异常 \| HTTP 200/);
    });

    test('body 前缀的脱敏是接线的：摘要与日志里都不出现敏感值明文', async () => {
      // 风控跳转串：同时含 cookie、access_token、__NS_hxfalcon 与 Authorization 风格写法
      const body =
        '{"url":"https://live.kuaishou.com/verify?__NS_hxfalcon=HUDR_REAL_SIGN&cookie=did=web_secret",' +
        '"access_token":"at-secret","Authorization":"Bearer jwt-secret.payload"}';
      global.fetch = jest.fn(async () => fakeResponse(body));

      const result = await fetchLiveList(PRINCIPAL, { cookie: '' }, 3);

      expect(result.error).toContain('API 响应格式异常');

      const logged = String(warnSpy.mock.calls[0][0]);
      // 摘要同时走「错误串（→ 告警 + API 响应）」与「日志行」两条路，两条都不许出现明文
      for (const text of [result.error, logged]) {
        expect(text).toContain('HTTP 200');
        expect(text).not.toContain('REAL_SIGN');
        expect(text).not.toContain('did=web_secret');
        expect(text).not.toContain('at-secret');
        expect(text).not.toContain('jwt-secret');
        expect(text).toContain('<redacted>');
      }
    });

    test('读 body 阶段超时/中断：如实报传输层原因，不误报成「响应非 JSON」', async () => {
      const abort = new Error('The operation was aborted due to timeout');
      abort.name = 'TimeoutError';
      global.fetch = jest.fn(async () => ({
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: { get: () => 'application/json' },
        text: async () => {
          throw abort;
        },
      }));

      const result = await fetchLiveList(PRINCIPAL, { cookie: '' }, 3);

      expect(result.error).toContain('TimeoutError: The operation was aborted due to timeout');
      expect(result.error).not.toContain('响应非 JSON');
      // 仍然给出响应摘要，便于确认「头已到、body 没读完」
      expect(result.error).toContain('HTTP 200');
      expect(result.error).toContain('bodyLen=0');
      expect(warnSpy).toHaveBeenCalledTimes(1);
    });

    test('正常响应：不写 warn、不产生 error', async () => {
      global.fetch = jest.fn(async () => fakeResponse({ data: { list: [] } }));

      const result = await fetchLiveList(PRINCIPAL, { cookie: '' }, 3);

      expect(result.error).toBeUndefined();
      expect(result.data).toEqual({ list: [] });
      expect(warnSpy).not.toHaveBeenCalled();
    });

    test('超长 body 被截断，摘要不会无限膨胀', async () => {
      const longMessage = 'x'.repeat(2000);
      global.fetch = jest.fn(async () => fakeResponse({ result: 400002, message: longMessage }));

      const result = await fetchLiveList(PRINCIPAL, { cookie: '' }, 3);

      const preview = result.error.split('body="')[1];
      expect(preview).toHaveLength(BODY_PREVIEW_MAX + 2); // 前缀字符 + 省略号 + 结尾引号
      expect(preview.endsWith('…"')).toBe(true);
      expect(result.error).not.toContain(longMessage);
    });
  });

  describe('sanitizeResponseText', () => {
    test('JSON 里的 cookie / token 值被替换，键名保留', () => {
      const sanitized = sanitizeResponseText('{"cookie":"did=web_abc; kwfv1=secret","token":"abcdef","sid":"ok"}');

      expect(sanitized).toContain('"cookie":<redacted>');
      expect(sanitized).toContain('"token":<redacted>');
      expect(sanitized).toContain('"sid":"ok"');
      expect(sanitized).not.toContain('did=web_abc');
      expect(sanitized).not.toContain('abcdef');
    });

    test('查询串形式的 token / sign 被替换，普通参数保留', () => {
      const sanitized = sanitizeResponseText('https://x/y?token=abc123&sign=deadbeef&other=keep');

      expect(sanitized).toContain('token=<redacted>');
      expect(sanitized).toContain('sign=<redacted>');
      expect(sanitized).toContain('other=keep');
      expect(sanitized).not.toContain('deadbeef');
    });

    test('含 sign 子串的普通键（design）不被误伤', () => {
      expect(sanitizeResponseText('{"design":"v1"}')).toBe('{"design":"v1"}');
    });

    test('「前缀 + token/key」复合键与 camelCase 写法都不漏（access_token / refreshToken / apiKey）', () => {
      const sanitized = sanitizeResponseText(
        '{"access_token":"at-1","accessToken":"at-2","refresh_token":"rt-1","refreshToken":"rt-2",' +
          '"auth_token":"au-1","idToken":"id-1","client_token":"ct-1","api_key":"ak-1","apiKey":"ak-2"}'
      );

      for (const plain of ['at-1', 'at-2', 'rt-1', 'rt-2', 'au-1', 'id-1', 'ct-1', 'ak-1', 'ak-2']) {
        expect(sanitized).not.toContain(plain);
      }
      expect(sanitized).toContain('"access_token":<redacted>');
      expect(sanitized).toContain('"refreshToken":<redacted>');
    });

    test('快手签名参数 __NS_hxfalcon 的下划线前缀不会让 hxfalcon 规则失效', () => {
      const sanitized = sanitizeResponseText('{"url":"https://x/y?__NS_hxfalcon=REAL_SIGN&caver=2"}');

      expect(sanitized).not.toContain('REAL_SIGN');
      expect(sanitized).toContain('__NS_hxfalcon=<redacted>');
    });

    test('头风格写法（Authorization: Bearer、Cookie: a=b; c=d）整段值都被吃掉', () => {
      const sanitized = sanitizeResponseText(
        '{"note":"Authorization: Bearer jwt.payload.sig; Cookie: did=web_1; sid=2"}'
      );

      expect(sanitized).not.toContain('jwt.payload.sig');
      expect(sanitized).not.toContain('web_1');
      expect(sanitized).toContain('<redacted>');
    });

    test('后缀形式的普通词（tokenizer）不被误伤', () => {
      expect(sanitizeResponseText('{"tokenizer":"v2"}')).toBe('{"tokenizer":"v2"}');
    });

    test('describeValueShape 只输出键名与类型，不输出任何值', () => {
      const shape = describeValueShape({ data: { list: [1, 2, 3], name: 'secret-name' } }, 2);

      expect(shape).toBe('{data:{list:array(3),name:string}}');
      expect(shape).not.toContain('secret-name');
    });

    test('结构摘要里的大列表只报元素个数，不回放条目内容', () => {
      const shape = describeValueShape(
        { data: { list: Array.from({ length: 12 }, (_, i) => ({ id: `secret-${i}` })) } },
        2
      );

      expect(shape).toBe('{data:{list:array(12)}}');
      expect(shape).not.toContain('secret-');
    });

    test('describeResponse 不携带请求头信息（cookie / kww 只在请求头里）', () => {
      const response = { status: 200, statusText: 'OK', headers: { get: () => 'application/json' } };

      const detail = describeResponse(response, '{"a":1}', { a: 1 });

      expect(detail).not.toContain('kww');
      expect(detail).not.toContain('cookie');
      expect(detail).not.toContain('user-agent');
    });
  });

  describe('buildHeaders', () => {
    test('getKuaishouCookies 复用 POLLING_KUAISHOU_COOKIE', async () => {
      process.env.POLLING_KUAISHOU_COOKIE = 'did=web_x; client_key=abc';

      const cookies = await getKuaishouCookies();

      expect(cookies.cookie).toBe('did=web_x; client_key=abc');
    });

    test('构建包含所有必需头的对象', () => {
      const cookies = {
        cookie: 'test_cookie',
        kwfv1: 'fv1',
        kwssectoken: 'sectoken',
        kwscode: 'scode',
        bfb1s: 'bfb',
        webSt: 'st',
        webPh: 'ph',
        kww: 'kww-value',
      };
      const headers = buildHeaders(cookies, 'principal123');

      expect(headers.accept).toContain('application/json');
      expect(headers.kww).toBe('kww-value');
      expect(headers.cookie).toContain('test_cookie');
      expect(headers.cookie).toContain('kwfv1=fv1');
      expect(headers.cookie).toContain('kwssectoken=sectoken');
      expect(headers.Referer).toContain('principal123');
    });

    test('空 cookie 字段被跳过', () => {
      const cookies = { cookie: '', kwfv1: '', kwssectoken: '', kwscode: '', bfb1s: '', webSt: '', webPh: '', kww: '' };
      const headers = buildHeaders(cookies, 'test');

      expect(headers.cookie).toBe('');
    });
  });

  describe('selectBestStreamFromV3', () => {
    test('优先选择 H264 + 最高分辨率', () => {
      const playUrlV3 = {
        h264: {
          adaptationSet: [
            {
              representation: [
                { url: 'https://h264-720p.m3u8', width: 1280, height: 720, maxBitrate: 3000 },
                { url: 'https://h264-1080p.m3u8', width: 1920, height: 1080, maxBitrate: 5000 },
              ],
            },
          ],
        },
        hevc: {
          adaptationSet: [
            {
              representation: [{ url: 'https://hevc-1080p.m3u8', width: 1920, height: 1080, maxBitrate: 4000 }],
            },
          ],
        },
      };
      const result = selectBestStreamFromV3(playUrlV3);
      expect(result.url).toBe('https://h264-1080p.m3u8');
      expect(result.resolution).toBe('1920x1080');
    });

    test('hidden 流被跳过', () => {
      const playUrlV3 = {
        h264: {
          adaptationSet: [
            {
              representation: [
                { url: 'https://hidden.m3u8', width: 1920, height: 1080, maxBitrate: 8000, hidden: true },
                { url: 'https://visible.m3u8', width: 1280, height: 720, maxBitrate: 3000 },
              ],
            },
          ],
        },
      };
      const result = selectBestStreamFromV3(playUrlV3);
      expect(result.url).toBe('https://visible.m3u8');
      expect(result.resolution).toBe('1280x720');
    });

    test('空 adaptationSet 返回 null', () => {
      const playUrlV3 = { h264: {}, hevc: {} };
      expect(selectBestStreamFromV3(playUrlV3)).toBeNull();
    });

    test('仅有 HEVC 时也能返回', () => {
      const playUrlV3 = {
        hevc: {
          adaptationSet: [
            {
              representation: [{ url: 'https://hevc-only.m3u8', width: 1920, height: 1080, maxBitrate: 5000 }],
            },
          ],
        },
      };
      const result = selectBestStreamFromV3(playUrlV3);
      expect(result.url).toBe('https://hevc-only.m3u8');
      expect(result.resolution).toBe('1920x1080');
    });
  });
});
