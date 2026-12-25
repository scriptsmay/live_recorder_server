'use strict';

/**
 * 快手回放 API 客户端
 * 参考 wuyan-replay/lib/api.js 实现，适配 live_recorder_server 环境
 */

const ReplayService = require('../../../services/ReplayService');
const { writeLog } = require('../../utils/proc-log');

const KUAISHOU_API_BASE = 'https://live.kuaishou.com/live_api/playback/list';

// 响应摘要长度上限：摘要会随错误原因进入日志与告警通知，必须限长
const BODY_PREVIEW_MAX = 300;
// 结构摘要里每层最多列出的键数
const STRUCTURE_KEY_MAX = 12;

/**
 * 敏感字段脱敏：摘要里只允许出现键名，绝不允许出现值。
 *
 * 请求头（cookie / Authorization / kww）本就不在摘要输出范围内，这里再兜一层——
 * 快手风控页 / 跳转串可能把 token、签名参数塞进响应体或 URL，
 * 用「键名 + 分隔符」定位值并替换为 `<redacted>`。
 */
const SENSITIVE_KEY_NAMES = [
  // 裸键
  'cookie',
  'token',
  'authorization',
  'auth',
  'session_id',
  'sessionId',
  'sessionid',
  'secret',
  'password',
  'passwd',
  'signature',
  'sign',
  // 「前缀 + token/key」复合键：下划线与 camelCase 两种写法都要覆盖
  'access_token',
  'accessToken',
  'refresh_token',
  'refreshToken',
  'auth_token',
  'authToken',
  'id_token',
  'idToken',
  'client_token',
  'clientToken',
  'access_key',
  'accessKey',
  'api_key',
  'apiKey',
  // 快手专有访问态
  'kww',
  'kwfv1',
  'kwssectoken',
  'kwscode',
  'bfb1s',
  'web_st',
  'web_ph',
  'hxfalcon',
];

/**
 * 「键名 + 分隔符 + 值」：值替换为 `<redacted>`，键名保留（便于判断是哪个字段泄出来的）。
 *
 * 前置 `(?<![A-Za-z0-9])` 允许 `_` / `-` 前缀，这样 `access_token` 里的 `token`、
 * `__NS_hxfalcon` 里的 `hxfalcon` 都能命中，同时挡住 `design` 这类「敏感词被字母包住」的误伤；
 * 后置 `(?![A-Za-z0-9_])` 挡住 `tokenizer` 这类后缀误伤。
 * 键名表是 denylist：宁可多脱一点（只影响诊断可读性），不可漏脱。
 */
const SENSITIVE_KEY_PATTERN = new RegExp(
  `((?<![A-Za-z0-9])(?:${SENSITIVE_KEY_NAMES.join('|')})(?![A-Za-z0-9_])\\s*["']?\\s*[:=]\\s*)("[^"]*"|'[^']*'|[^"',;\\s&}]+)`,
  'gi'
);

/**
 * 头风格写法（`Authorization: Bearer xxx` / `Cookie: a=b; c=d`）：
 * 这类值可能含空格，前一条只吃得到第一个词，剩下半截会漏出去，所以单独再吃一遍直到值终止符。
 * 终止符含引号，避免把后面的 JSON 结构一起吞掉。
 */
const SENSITIVE_HEADER_PATTERN = new RegExp(
  `((?<![A-Za-z0-9])(?:authorization|proxy-authorization|cookie|set-cookie)\\s*[:=]\\s*)[^;,"}]*`,
  'gi'
);

/**
 * 把响应文本里的敏感值替换为 `<redacted>`。
 */
function sanitizeResponseText(text) {
  return String(text ?? '')
    .replace(SENSITIVE_KEY_PATTERN, (_match, prefix) => `${prefix}<redacted>`)
    .replace(SENSITIVE_HEADER_PATTERN, (_match, prefix) => `${prefix}<redacted>`);
}

/**
 * 描述任意 JSON 值的结构（只保留键名与值类型，不保留值内容）。
 * @param {*} value - 待描述的 JSON 值
 * @param {number} depth - 还能向下展开的层数，0 时只报类型与键数量
 */
function describeValueShape(value, depth) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return `array(${value.length})`;
  const type = typeof value;
  if (type !== 'object') return type;

  const keys = Object.keys(value);
  if (depth <= 0) return `object(${keys.length})`;
  const shown = keys.slice(0, STRUCTURE_KEY_MAX);
  const omitted = keys.length > shown.length ? `,+${keys.length - shown.length}` : '';
  return `{${shown.map((key) => `${key}:${describeValueShape(value[key], depth - 1)}`).join(',')}${omitted}}`;
}

/**
 * 生成「脱敏后的响应结构摘要」，用于区分风控页 / 限流 / 接口改版。
 *
 * 输出三类信息：HTTP 状态与 content-type、body 长度、JSON 结构（键名 + 值类型），
 * 以及清洗过敏感值并截断的 body 前若干字符。
 * 请求头一律不进入摘要（cookie / Authorization / kww 都只存在于请求头）。
 *
 * @param {Response} response - fetch 响应对象
 * @param {string} rawBody - 已读出的响应体文本
 * @param {*} parsedJson - JSON.parse 结果；解析失败传 undefined
 * @returns {string} 形如 `HTTP 200 content-type=application/json bodyLen=57 structure={...} body="..."`
 */
function describeResponse(response, rawBody, parsedJson) {
  const raw = String(rawBody ?? '');
  const collapsed = raw.replace(/\s+/g, ' ').trim();

  const status = response?.status ?? '?';
  const statusText = response?.statusText ? ` ${response.statusText}` : '';
  const contentType = response?.headers?.get?.('content-type') || '';

  const parts = [`HTTP ${status}${statusText}`];
  if (contentType) parts.push(`content-type=${contentType}`);
  // bodyLen 用原始长度（风控页只有几百字节、正常列表几万字节，长度本身就是判据）
  parts.push(`bodyLen=${raw.length}`);
  parts.push(parsedJson === undefined ? 'structure=非JSON' : `structure=${describeValueShape(parsedJson, 2)}`);

  if (collapsed) {
    const sanitized = sanitizeResponseText(collapsed);
    const preview = sanitized.slice(0, BODY_PREVIEW_MAX);
    parts.push(`body="${preview}${sanitized.length > BODY_PREVIEW_MAX ? '…' : ''}"`);
  }

  return parts.join(' ');
}

/**
 * 响应异常时把摘要写进日志（生产期由 logger.js 的 console 覆写镜像进 server.log）。
 */
function logResponseAnomaly(principalId, detail) {
  console.warn(`[KuaishouReplay] 回放列表响应异常 principal=${principalId} ${detail}`);
}

/**
 * 获取快手访问态配置。
 */
async function getKuaishouCookies() {
  const env = process.env;
  return { cookie: env.POLLING_KUAISHOU_COOKIE || '' };
}

/**
 * 构建快手 API 请求头
 */
function buildHeaders(cookies, principalId) {
  const cookieParts = [];
  if (cookies.cookie) cookieParts.push(cookies.cookie);
  if (cookies.kwfv1) cookieParts.push(`kwfv1=${cookies.kwfv1}`);
  if (cookies.kwssectoken) cookieParts.push(`kwssectoken=${cookies.kwssectoken}`);
  if (cookies.kwscode) cookieParts.push(`kwscode=${cookies.kwscode}`);
  if (cookies.bfb1s) cookieParts.push(`kuaishou.live.bfb1s=${cookies.bfb1s}`);
  if (cookies.webSt) cookieParts.push(`kuaishou.live.web_st=${cookies.webSt}`);
  if (cookies.webPh) cookieParts.push(`kuaishou.live.web_ph=${cookies.webPh}`);

  return {
    accept: 'application/json, text/plain, */*',
    'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8,zh-TW;q=0.7',
    kww: cookies.kww || '',
    'sec-ch-ua': '"Chromium";v="146", "Not-A.Brand";v="24", "Google Chrome";v="146"',
    'sec-ch-ua-mobile': '?0',
    'sec-ch-ua-platform': '"Windows"',
    'sec-fetch-dest': 'empty',
    'sec-fetch-mode': 'cors',
    'sec-fetch-site': 'same-origin',
    cookie: cookieParts.join('; '),
    Referer: `https://live.kuaishou.com/profile/${principalId}`,
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36',
  };
}

/**
 * 生成 __NS_hxfalcon 参数
 */
function generateHxfalcon(kww) {
  if (!kww) return '';
  const timestamp = Date.now();
  const randomStr = Math.random().toString(36).substring(2, 15);
  return `HUDR_sFnX-DtsB0FXsbDPQXTMP-sk0is9B7dAtQleg__VsxK3cJBScjfyoZuJDKCd0dFhpVOXKHFtTrFSOUNZnJTTlJFc98xCkEx5ZgnSHUamh8T1mQj2KahjLnk5k4h7AzVSQOFDJx_cz7yJPw1Sk0LdBXDB7EldiNpP-bUrhQif$HE_${timestamp.toString(16)}${randomStr}`;
}

function formatTimestamp(timestamp) {
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return '';
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
  const parts = formatter.formatToParts(date);
  const get = (type) => parts.find((part) => part.type === type)?.value || '00';
  return `${get('year')}-${get('month')}-${get('day')}_${get('hour')}_${get('minute')}_${get('second')}`;
}

/**
 * 获取回放列表（单页）
 */
async function fetchLiveList(principalId, cookies, count = 12, cursor = '') {
  const hxfalcon = generateHxfalcon(cookies.kww);
  const url = new URL(KUAISHOU_API_BASE);
  url.searchParams.set('__NS_hxfalcon', hxfalcon);
  url.searchParams.set('caver', '2');
  url.searchParams.set('count', String(count));
  url.searchParams.set('cursor', cursor);
  url.searchParams.set('hasMore', 'true');
  url.searchParams.set('principalId', principalId);

  const headers = buildHeaders(cookies, principalId);

  try {
    const response = await fetch(url.toString(), { method: 'GET', headers, signal: AbortSignal.timeout(15000) });
    // 先读文本再自行 JSON.parse：解析失败时也要能拿到 body 摘要（response.json() 抛错会丢掉原文）
    let rawBody = '';
    try {
      rawBody = await response.text();
    } catch (err) {
      // 读 body 阶段失败（响应头已到但传输超时 / 连接中断）：如实报真实原因，
      // 不能吞成空串后按「响应非 JSON」上报（那会把超时误报成风控页 / 接口改版）
      const detail = describeResponse(response, rawBody, undefined);
      logResponseAnomaly(principalId, detail);
      return { error: `${err.name ? `${err.name}: ` : ''}${err.message} | ${detail}` };
    }

    let parsed;
    let parseError = null;
    try {
      parsed = JSON.parse(rawBody);
    } catch (err) {
      parseError = err;
    }

    if (!response.ok) {
      const detail = describeResponse(response, rawBody, parsed);
      logResponseAnomaly(principalId, detail);
      return { error: `HTTP ${response.status}: ${response.statusText} | ${detail}` };
    }

    if (parseError) {
      const detail = describeResponse(response, rawBody, undefined);
      logResponseAnomaly(principalId, detail);
      return { error: `响应非 JSON: ${parseError.message} | ${detail}` };
    }

    const data = parsed;
    if (!data || !data.data || !Array.isArray(data.data.list)) {
      const detail = describeResponse(response, rawBody, data);
      logResponseAnomaly(principalId, detail);
      return { error: `API 响应格式异常 | ${detail}` };
    }
    return { data: data.data };
  } catch (err) {
    return { error: err.message };
  }
}

/**
 * 获取回放列表并写入数据库
 * @param {string} principalId - 主播 ID
 * @param {number} count - 拉取条数
 * @param {string} [principalName] - 主播名称
 * @returns {Promise<{created: number, updated: number, records: Array}>}
 */
async function syncReplays(principalId, count = 12, principalName) {
  const settings = await ReplayService.getSettings(principalId);
  const displayName = settings.principal_name || principalName || principalId;
  const cookies = await getKuaishouCookies();

  const result = await fetchLiveList(principalId, cookies, Math.min(count, 50));
  if (result.error) {
    throw new Error(`获取回放列表失败: ${result.error}`);
  }

  const items = result.data.list || [];
  let created = 0;
  let updated = 0;

  for (const item of items) {
    const replayId = item.id || item.photoId || '';
    if (!replayId) continue;

    console.log(`[syncReplays] replayId=${replayId} poster=${item.poster || '(empty)'} duration=${item.duration || 0}`);

    const existing = await ReplayService.getRecordByReplayId(principalId, replayId);
    const timePart = item.createTime ? formatTimestamp(item.createTime) : '';
    const recordData = {
      principal_id: principalId,
      principal_name: displayName,
      replay_id: replayId,
      play_url: item.playUrl || `https://live.kuaishou.com/playback/${replayId}`,
      poster: item.poster || '',
      video_file_name: timePart ? `${displayName}_${timePart}` : `${displayName}_${replayId}`,
      status: 'pending',
      start_time: item.createTime ? new Date(item.createTime) : null,
      duration: item.duration || 0,
    };

    if (existing) {
      updated++;
    } else {
      created++;
    }
    await ReplayService.upsertRecord(recordData);
  }

  return { created, updated, records: items };
}

/**
 * 通过 HTTP API 提取 m3u8 URL（尝试 playback/detail 接口）
 * API 失败时自动降级到 Playwright 浏览器方案
 * @param {object} record - 回放记录
 * @returns {Promise<{success: boolean, m3u8Url?: string, duration?: number, error?: string}>}
 */
async function extractM3u8(record, options = {}) {
  const logStream = options.logStream;
  if (record.m3u8_url && !options.force) {
    writeLog(logStream, `已有 m3u8_url，跳过提取: ${record.m3u8_url}`);
    return { success: true, m3u8Url: record.m3u8_url };
  }
  if (record.m3u8_url && options.force) {
    writeLog(logStream, `force=true，忽略旧 m3u8_url 并重新提取: ${record.m3u8_url}`);
  }

  const replayId = record.replay_id;
  if (!replayId) {
    return { success: false, error: '缺少 replay_id，无法提取 m3u8' };
  }

  const cookies = await getKuaishouCookies();
  writeLog(logStream, `开始提取 m3u8 replay_id=${replayId}`);
  writeLog(
    logStream,
    `Cookie 配置: ${cookies.cookie ? 'POLLING_KUAISHOU_COOKIE 已配置' : 'POLLING_KUAISHOU_COOKIE 为空'}`
  );

  // 方案 2: Playwright 浏览器兜底 — 打开回放页面拦截 API/网络请求
  try {
    const { extractM3u8WithBrowser } = require('./m3u8-extractor');
    const playbackUrl = record.play_url || `https://live.kuaishou.com/playback/${replayId}`;
    const cookieStr = cookies.cookie || '';

    console.log(`[KuaishouReplay] 使用浏览器方案提取 m3u8: ${playbackUrl}`);
    writeLog(logStream, `浏览器方案开始: ${playbackUrl}`);
    const result = await extractM3u8WithBrowser(playbackUrl, cookieStr, { logStream });

    if (result.m3u8Url) {
      writeLog(logStream, `浏览器方案提取成功: ${result.m3u8Url} resolution=${result.resolution || '-'}`);
      return { success: true, m3u8Url: result.m3u8Url, duration: result.duration, resolution: result.resolution || '' };
    }

    const detail = result.error || '浏览器方案也未能提取到 m3u8 地址';
    writeLog(logStream, `浏览器方案失败: ${detail}`);
    return { success: false, error: detail };
  } catch (err) {
    writeLog(logStream, `浏览器提取异常: ${err.message}`);
    return { success: false, error: `浏览器提取 m3u8 失败: ${err.message}` };
  }
}

/**
 * 从 playUrlV3 结构中选择最佳流（优先 H264 + 最高分辨率）
 * 参考 wuyan-replay/lib/browser.js selectBestStreamFromV3
 */
function selectBestStreamFromV3(playUrlV3) {
  const candidates = [];

  const collectFromAdaptation = (adaptationSets, codec) => {
    if (!Array.isArray(adaptationSets)) return;
    for (const adaptation of adaptationSets) {
      const representations = adaptation.representation || [];
      for (const rep of representations) {
        if (rep.hidden) continue;
        candidates.push({
          url: rep.url,
          width: rep.width || 0,
          height: rep.height || 0,
          resolution: rep.width && rep.height ? `${rep.width}x${rep.height}` : null,
          maxBitrate: rep.maxBitrate || 0,
          codec,
        });
      }
    }
  };

  collectFromAdaptation(playUrlV3.h264?.adaptationSet, 'h264');
  collectFromAdaptation(playUrlV3.hevc?.adaptationSet, 'hevc');

  if (candidates.length === 0) return null;

  // 排序：像素数降序 → H264 优先 → 码率降序
  candidates.sort((a, b) => {
    const pixelsA = a.width * a.height;
    const pixelsB = b.width * b.height;
    if (pixelsB !== pixelsA) return pixelsB - pixelsA;
    if (a.codec !== b.codec) return a.codec === 'h264' ? -1 : 1;
    return b.maxBitrate - a.maxBitrate;
  });

  return candidates[0];
}

/**
 * 获取单条回放详情（从 list API 获取 poster）
 * @param {string} replayId - 回放 ID
 * @param {Object} cookies - 快手 cookies
 * @param {string} principalId - 主播 ID
 * @returns {Promise<{success: boolean, poster?: string, duration?: number, error?: string}>}
 */
async function fetchReplayDetail(replayId, cookies, principalId) {
  try {
    const result = await fetchLiveList(principalId, cookies, 50);
    if (result.error) {
      return { success: false, error: result.error };
    }

    const items = result.data?.list || [];
    const item = items.find((i) => (i.id || i.photoId) === replayId);

    if (!item) {
      return { success: false, error: `未找到 replayId=${replayId} 的记录` };
    }

    return {
      success: true,
      poster: item.poster || '',
      duration: item.duration || null,
    };
  } catch (err) {
    return { success: false, error: err.message };
  }
}

module.exports = {
  fetchLiveList,
  syncReplays,
  extractM3u8,
  fetchReplayDetail,
  getKuaishouCookies,
  buildHeaders,
  generateHxfalcon,
  formatTimestamp,
  selectBestStreamFromV3,
  // 响应摘要（脱敏）：单测直接覆盖，合入前确认不会把 cookie/token 写进日志
  describeResponse,
  sanitizeResponseText,
  describeValueShape,
};
