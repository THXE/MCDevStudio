'use strict';

/**
 * 开发者平台「数据概览」客户端（Electron 主进程侧，只用 Node 内置模块，无第三方依赖）。
 *
 * 实现契约：docs/开发者数据.md 第二节
 *   2.1 端点（必须带尾部斜杠）/ 2.2 请求头 / 2.3 响应外壳 / 2.4 状态判定 / 2.5 字段清单
 * 参考实现：BitterLemonn/MCDevManager 的 UnifiedExceptionHandler.parseData 与 OverviewVO.kt
 *
 * 证据来源：
 *   - 端点与尾斜杠：真实请求 mc-launcher.webapp.163.com，无斜杠实测 308、带斜杠 200；
 *   - 未登录形态：真实请求实测 HTTP 200 + {"msg":"未登录","status":"no_login"}；
 *   - 状态判定表与 14 个字段名：逐个对齐参考实现源码（文档 2.4 / 2.5）。
 *
 * 与参考实现的刻意差异（契约要求，别改回去）：
 *   1. 尾斜杠写死在路径里，不做 URL 重写插件：只有一个端点，插件是多余抽象；
 *   2. 校验只做一次：外部响应在本模块入口转成内部 camelCase 结构，之后各层直接信任；
 *   3. 缺字段报错而不填 0：静默填默认值会把「接口改版」伪装成「收益 0」，
 *      用户看到的是错误数据而不是错误。
 */

const https = require('node:https');
const http = require('node:http');

/** 开发者平台接口主机（契约 2.1） */
const DEVELOPER_HOST = 'mc-launcher.webapp.163.com';

/**
 * 数据概览路径（契约 2.1）。
 * 尾部斜杠是接口要求：去掉会被 308 重定向到带斜杠的地址，白白多一次往返。
 */
const OVERVIEW_PATH = '/data_analysis/overview/';

/** 默认基地址 */
const DefaultBaseUrl = `https://${DEVELOPER_HOST}`;

/** 单次请求上限，与 mcs.js 的默认值取同一量级 */
const DefaultTimeoutMs = 12000;

/** 成功状态值（契约 2.4）：服务端把结果放在 body 的 status 里，不看 HTTP 码 */
const SUCCESS_STATUSES = ['200', '201', 'ok', 'OK', 'Ok'];

/** 登录过期状态值（契约 2.4） */
const EXPIRED_STATUSES = ['401', 'no_login'];

/** 请求头里的软件标识（契约 2.2） */
const UserAgent = 'MCDevStudio/0.1.0';

/**
 * 字段映射：接口用 snake_case，主进程转成 camelCase 后交给渲染层（契约 2.5）。
 * 顺序与文档表格一致，缺任何一个都不算成功响应。
 */
const OVERVIEW_FIELDS = [
  ['day_diamond_diff', 'dayDiamondDiff'],
  ['day_download_diff', 'dayDownloadDiff'],
  ['month_diamond_diff', 'monthDiamondDiff'],
  ['month_download_diff', 'monthDownloadDiff'],
  ['yesterday_diamond', 'yesterdayDiamond'],
  ['yesterday_download', 'yesterdayDownload'],
  ['this_month_diamond', 'thisMonthDiamond'],
  ['this_month_download', 'thisMonthDownload'],
  ['last_month_diamond', 'lastMonthDiamond'],
  ['last_month_download', 'lastMonthDownload'],
  ['days_14_average_diamond', 'days14AverageDiamond'],
  ['days_14_average_download', 'days14AverageDownload'],
  ['days_14_total_diamond', 'days14TotalDiamond'],
  ['days_14_total_download', 'days14TotalDownload']
];

/**
 * 数据概览统一错误。code 取值：
 *   DEVDATA_NO_LOGIN   本地无凭据，或服务端判定登录失效（401 / no_login）
 *   DEVDATA_HTTP       非 2xx 的 HTTP 响应（含尾斜杠缺失导致的 308）
 *   DEVDATA_BAD_JSON   响应体不是可解析的 JSON
 *   DEVDATA_STATUS     业务失败（status 既非成功也非登录过期）
 *   DEVDATA_SHAPE      响应外壳或字段结构不符合契约
 *   DEVDATA_NETWORK    连接层错误与超时
 *
 * 调用层按 code 判定分支，不要按中文文案判定。
 */
class DevStatsError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'DevStatsError';
    this.code = code;
  }
}

/**
 * 拼数据概览完整 URL。
 *
 * baseUrl 允许带 http(s) 前缀与路径前缀（自测时指向本地 http 服务器），
 * 结果始终以 OVERVIEW_PATH 结尾，且不会出现双斜杠。
 * @param {string} [baseUrl]
 * @returns {string}
 */
function buildOverviewUrl(baseUrl = DefaultBaseUrl) {
  return `${String(baseUrl).replace(/\/+$/, '')}${OVERVIEW_PATH}`;
}

/**
 * 把业务错误信息摊成一行可读文案（契约 2.4：优先 errors 展开、其次 msg、最后 status）。
 *
 * errors 是嵌套对象，形如 {"category": ["数据不能为空"]}；
 * 直接 String(errors) 只会得到 [object Object]，所以按键展开。
 * @param {object} payload 已解析的响应体
 * @returns {string}
 */
function describeStatusError(payload) {
  const errors = payload.errors;
  if (errors && typeof errors === 'object') {
    const parts = [];
    for (const [field, value] of Object.entries(errors)) {
      const text = Array.isArray(value) ? value.join('、') : String(value);
      parts.push(`${field}: ${text}`);
    }
    if (parts.length > 0) return parts.join('；');
  }
  if (payload.msg != null && String(payload.msg).trim()) return String(payload.msg).trim();
  return `status=${payload.status == null ? '缺失' : String(payload.status)}`;
}

/**
 * 解析数据概览响应体（契约 2.3 / 2.4 / 2.5）。
 *
 * 入参是 JSON.parse 之后的对象，属于外部不可信数据：本函数是它进入系统的
 * 唯一一道边界，状态、外壳与 14 个字段都在这里校验一次，之后各层直接信任返回值。
 *
 * @param {object} payload 响应体
 * @returns {object} camelCase 的 14 字段概览
 * @throws {DevStatsError} DEVDATA_SHAPE / DEVDATA_NO_LOGIN / DEVDATA_STATUS
 */
function parseOverviewPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new DevStatsError('开发者数据格式无效：响应不是对象。', 'DEVDATA_SHAPE');
  }

  // status 可能是字符串也可能是数字，统一按字符串比对，状态表本身只认这 7 个值
  const status = payload.status == null ? '' : String(payload.status);
  if (EXPIRED_STATUSES.includes(status)) {
    throw new DevStatsError('登录已过期，请重新登录开发者账号。', 'DEVDATA_NO_LOGIN');
  }
  if (!SUCCESS_STATUSES.includes(status)) {
    throw new DevStatsError(`开发者数据接口报错：${describeStatusError(payload)}`, 'DEVDATA_STATUS');
  }

  const data = payload.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new DevStatsError('开发者数据格式无效：data 不是对象。', 'DEVDATA_SHAPE');
  }

  const overview = {};
  for (const [sourceName, targetName] of OVERVIEW_FIELDS) {
    const value = data[sourceName];
    if (!Number.isFinite(value)) {
      // 缺字段与非法值合并成同一类：都意味着接口改版或数据异常，界面要显示「不可用」
      throw new DevStatsError(
        `开发者数据格式无效：字段 ${sourceName} 不是有效数字。`,
        'DEVDATA_SHAPE'
      );
    }
    overview[targetName] = value;
  }
  return overview;
}

/** 把连接层错误包成带稳定 code 的 DevStatsError */
function wrapNetworkError(error) {
  if (error instanceof DevStatsError) return error;
  const code = error && error.code ? error.code : 'UNKNOWN';
  const wrapped = new DevStatsError(`开发者数据网络错误（${code}）。`, 'DEVDATA_NETWORK');
  wrapped.cause = error;
  return wrapped;
}

/**
 * 发一次 GET 并收全响应体。只用于这种体积很小的 JSON 接口。
 * @param {string} url
 * @param {object} headers
 * @param {number} timeoutMs
 * @returns {Promise<{statusCode: number, body: string}>}
 */
function requestText(url, headers, timeoutMs) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const transport = target.protocol === 'https:' ? https : http;
    const request = transport.request(target, { method: 'GET', headers }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('error', (error) => reject(wrapNetworkError(error)));
      response.on('end', () => {
        resolve({
          statusCode: response.statusCode,
          body: Buffer.concat(chunks).toString('utf8')
        });
      });
    });

    // 契约里没有独立的超时错误码：超时与连接失败同属「网络层没拿到响应」
    request.setTimeout(timeoutMs, () => {
      request.destroy(
        new DevStatsError(`开发者数据请求超时（${timeoutMs} 毫秒）。`, 'DEVDATA_NETWORK')
      );
    });
    request.on('error', (error) => reject(wrapNetworkError(error)));
    request.end();
  });
}

/**
 * 拉取开发者平台的数据概览。
 *
 * @param {string} cookie 由 session-store.buildCookieHeader() 生成的 Cookie，不出主进程
 * @param {{baseUrl?: string, timeoutMs?: number}} [options]
 *   baseUrl   默认开发者平台，可指向本地 http 服务器（自测用）
 *   timeoutMs 默认 12000
 * @returns {Promise<object>} camelCase 的 14 字段概览
 * @throws {DevStatsError}
 */
async function fetchOverview(cookie, options = {}) {
  // 没有凭据就不发请求：服务端只会回 no_login，省一次往返
  if (!cookie) {
    throw new DevStatsError('请先登录开发者账号。', 'DEVDATA_NO_LOGIN');
  }

  const url = buildOverviewUrl(options.baseUrl || DefaultBaseUrl);
  const timeoutMs = options.timeoutMs || DefaultTimeoutMs;
  const headers = {
    Accept: 'application/json',
    Origin: 'https://mcdev.webapp.163.com',
    Referer: 'https://mcdev.webapp.163.com/',
    'User-Agent': UserAgent,
    Cookie: cookie
  };

  const response = await requestText(url, headers, timeoutMs);
  // 成功与业务失败都是 HTTP 200（契约 2.3）；非 2xx 说明请求本身没到业务层，
  // 例如尾斜杠缺失时的 308 就是从这里暴露出来
  if (response.statusCode < 200 || response.statusCode >= 300) {
    throw new DevStatsError(
      `开发者数据接口返回 HTTP ${response.statusCode}。`,
      'DEVDATA_HTTP'
    );
  }

  let payload;
  try {
    payload = JSON.parse(response.body.replace(/^\uFEFF/, ''));
  } catch (error) {
    const wrapped = new DevStatsError('开发者数据不是可解析的 JSON。', 'DEVDATA_BAD_JSON');
    wrapped.cause = error;
    throw wrapped;
  }

  return parseOverviewPayload(payload);
}

module.exports = {
  OVERVIEW_PATH,
  DEVELOPER_HOST,
  SUCCESS_STATUSES,
  EXPIRED_STATUSES,

  DevStatsError,
  buildOverviewUrl,
  parseOverviewPayload,
  fetchOverview
};
