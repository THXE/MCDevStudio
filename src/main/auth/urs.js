'use strict';

/**
 * URS（网易统一登录）协议栈：常量、加密信封、六个端点、cookie 合并、nextUrls 消费、错误映射。
 *
 * 实现契约：docs/登录与下载.md 第二节（2.1 常量、2.2 信封、2.6 cookie 与 nextUrls、2.7 447、2.9 错误文案）
 * 证据来源：.temp/mcdev_income/lib/core/login_service.dart 源码直读
 *
 * 边界：
 *   - 本文件不含登录时序（那是 login.js），也不创建任何窗口（那是 captcha.js / captcha-window.js）；
 *   - 447 只抛异常，验证由调用方注入的回调完成；
 *   - HTTP 用 node:https 手写，为了精确控制 header 与原始 set-cookie。
 *
 * 未核验项（见 docs 第六节）：
 *   - 无凭据实测只到 `ini` 返回 {"ret":"401"}；其余端点行为来自源码直读，未实机验证。
 */

const https = require('node:https');
const { URL } = require('node:url');
const nodeCrypto = require('node:crypto');

const { createProtocolError, sm4EncryptHex, rsaEncryptPassword } = require('../crypto/crypto');

/* ============================================================
   2.1 常量（客户端静态常量，仅协议混淆，不是密钥保护）
   ============================================================ */

/** 开发者平台站点：pkht 与 topURL 都用它 */
const MCDevHost = 'mcdev.webapp.163.com';

/** 海外登录与开发者平台会话确认 */
const LauncherHost = 'mc-launcher.webapp.163.com';

/** URS 主机 */
const UrsHost = 'dl.reg.163.com';

/** 参数 pd（产品号） */
const UrsProduct = 'x19_developer';

/** 参数 pkid（产品 key） */
const UrsPromark = 'kBSLIYY';

/** SM4/ECB 密钥，16 字节 hex */
const UrsSm4Key = 'BC60B8B9E4FFEFFA219E5AD77F11F9E2';

/** RSA-1024 公钥模数，512 hex */
const UrsRsaModulus = 'b982c1fe000e1758e341e530dc51dfb10b3ede8ce14764a95c643c7ea45d62ec'
  + '6b2f8b5be3c89a10851b514a7f79d31e3df15524c7bad4c60d7f49c0557eb471'
  + '40e67cc450727b7a630337dbdb6f910ae600a5256927738edcab04b8a1317edc'
  + 'fda0506fdde8f13e561ce72abb62204ef179539d037449ae11e2a84f3b723631';

/** RSA 公钥指数 */
const UrsRsaExponent = '010001';

/** URS 请求固定 Referer */
const UrsReferer = `https://${UrsHost}/webzj/v1.0.1/pub/index_dl2.html`;

/** URS 端点路径前缀 */
const UrsPathPrefix = '/dl/zj/mail/';

/** 六个端点，除这六个之外不得臆造 */
const URS_ENDPOINTS = Object.freeze(['ini', 'vfscp', 'powGetP', 'gt', 'l', 'go']);

/** 默认接受集（参考实现 _postUrsJson 的默认值） */
const DEFAULT_ACCEPTED_RETURNS = Object.freeze(['201', '200', '202', '102', '104']);

/** vfscp 验证通过后的接受集，收紧为仅 201 */
const CAPTCHA_ACCEPTED_RETURNS = Object.freeze(['201']);

/** /users/login 之后开发者平台认为成功的 status 取值（参考实现：缺省 / ok / 200） */
const DEVELOPER_LOGIN_OK_STATUS = Object.freeze(['ok', '200']);

/** 请求超时（参考实现 _LoginHttpClient 为 45 秒） */
const URS_TIMEOUT_MS = 45000;

/* ============================================================
   错误类型
   ============================================================ */

/**
 * 447 风控挑战。
 *
 * 任何 URS 响应 ret == '447' 都会抛它；调用方必须原样上抛给验证回调，
 * 不得在内部静默重试或当作普通失败。
 */
class LoginChallengeError extends Error {
  /**
   * @param {string} ret 服务端 ret
   * @param {{capId?: string, endpoint?: string, retDt?: string}} [detail]
   */
  constructor(ret, detail = {}) {
    super('网易要求安全验证，请在登录界面完成验证后继续');
    this.name = 'LoginChallengeError';
    this.code = 'AUTH_CHALLENGE';
    this.ret = String(ret == null ? '447' : ret);
    this.capId = detail.capId || '';
    this.endpoint = detail.endpoint || '';
    this.retDt = detail.retDt || '';
  }
}

/**
 * URS 业务错误（ret / ret-dt 命中映射）。
 *
 * code 形如 AUTH_401 / AUTH_412（契约 2.9 要求每个错误带 code 字段）。
 */
class UrsError extends Error {
  /**
   * @param {string} code 形如 AUTH_401
   * @param {string} message 中文文案（已含 ret 后缀）
   * @param {{ret?: string, dt?: string, endpoint?: string, serverMessage?: string}} [detail]
   */
  constructor(code, message, detail = {}) {
    super(message);
    this.name = 'UrsError';
    this.code = code;
    this.ret = detail.ret || '';
    this.dt = detail.dt || '';
    this.endpoint = detail.endpoint || '';
    this.serverMessage = detail.serverMessage || '';
  }
}

/* ============================================================
   2.9 错误文案
   ============================================================ */

/**
 * ret 与 ret-dt 复合键错误文案。
 * 复合键优先命中，其次单 ret（见 explainUrsError）。
 *
 * 覆盖契约 2.9 点名的码：401 402 408 409 412~420 423 427 428 441~445 447 500 503 505。
 * 未核验：`415` 在参考实现与本项目证据里都没有对应条目，不做臆造，落到
 * 「未映射 ret」的兜底文案（保留服务端 msg 与 ret，便于定位）。
 */
const URS_ERROR_MESSAGES = Object.freeze({
  // 401 系
  '401': '登录参数错误或会话已过期，请重试',
  '401-10': '账号格式错误',

  // 402 指纹异常
  '402': '当前登录指纹异常，请稍后重试',

  // 408 登录保护
  '408': '已开启登录保护，请打开网易账号管家完成验证',

  // 409 频率
  '409': '您登录过于频繁，请稍后再试',

  // 412~420 错误/成功次数超限与账号不存在
  '412': '您登录错误次数过多，请稍后再试',
  '412-01': '您登录错误次数过多，请稍后再试',
  '412-02': '您登录错误次数过多，请明天再试',
  '413': '您登录密码错误次数过多，请稍后再试',
  '413-01': '您登录密码错误次数过多，请稍后再试',
  '413-02': '您登录密码错误次数过多，请明天再试',
  '413-03': '您的 IP 登录密码错误次数过多，请稍后再试',
  '414': '您的 IP 登录错误次数过多，请稍后再试',
  '414-01': '您的 IP 登录错误次数过多，请稍后再试',
  '414-02': '您的 IP 登录错误次数过多，请明天再试',
  '416': '您的 IP 登录过于频繁，请稍后再试',
  '417': '您的 IP 登录成功次数过多，请稍后再试',
  '417-01': '您的 IP 登录成功次数过多，请稍后再试',
  '417-02': '您的 IP 登录成功次数过多，请明天再试',
  '418': '您登录成功次数过多，请稍后再试',
  '418-01': '您登录成功次数过多，请稍后再试',
  '418-02': '您登录成功次数过多，请明天再试',
  '419': '您登录过于频繁，请稍后再试',
  '419-01': '您登录过于频繁，请稍后再试',
  '419-02': '您的 IP 登录过于频繁，请稍后再试',
  '420': '账号不存在',

  // 423 / 427 / 428 风险
  '423': '当前登录存在风险，请进行安全验证',
  '427': '当前登录存在风险，请进行安全验证',
  '428': '当前登录存在风险，请稍后再试',

  // 441~445 各类验证码
  '441': '网易要求图形验证码，请通过网易官方页面完成验证',
  '442': '请输入正确的验证码',
  '443': '请输入正确的短信验证码',
  '444': '网易要求滑动验证码，请通过网易官方页面完成验证',
  '445': '网易要求安全验证码，请通过网易官方页面完成验证',

  // 447 风控
  '447': '网易要求安全验证，请在登录界面完成验证后继续',

  // 5xx 服务端
  '500': '系统繁忙，请稍后再试',
  '503': '服务器繁忙，请稍后再试',
  '505': '次数超限，请稍后再试',

  // 806 不在参考实现的映射表里，是本项目实测遇到的业务码。
  //
  // 重要教训（2026-11-28）：它曾被映射成「账号不存在或当前无法登录」，
  // 于是真实账号 + 正确密码登录失败时，被误判成账号问题去排查账号，
  // 实际根因是 VDF 迭代次数异常（见 crypto.js solveVdfPower 的注释）。
  // 因此文案必须保持**中性**：只说明服务端拒绝了本次登录，不断言原因。
  '806': '网易拒绝了本次登录，请稍后重试（若持续失败请检查客户端版本）',

  // 803 / 409 与 VDF 证明相关（实测）：
  //   803 = spendTime 超出 maxTime 窗口
  //   409 = 缺少有效证明，或 spendTime 未达 minTime
  '803': '登录安全校验未通过，请稍后重试',
  '409': '您登录过于频繁，请稍后再试'
});

/** 服务端下发的 msg / message，参考实现 _messageFromResponse 的取值顺序 */
function serverMessageOf(decoded) {
  if (!decoded || typeof decoded !== 'object') return '';
  if (decoded.msg != null) return String(decoded.msg);
  if (decoded.message != null) return String(decoded.message);
  if (decoded.status != null) return String(decoded.status);
  return '';
}

/**
 * 把 URS 响应体翻译成 { code, message, ret, dt, serverMessage }。
 * 复合键 `ret-dt` 命中优先，其次单 `ret`；都未命中则用服务端 msg 或通用兜底。
 *
 * @param {object} decoded 已解析的响应 JSON
 * @returns {{code:string, message:string, ret:string, dt:string, serverMessage:string}}
 */
function explainUrsError(decoded) {
  const ret = decoded && decoded.ret != null ? String(decoded.ret) : '';
  const dt = decoded && decoded.dt != null ? String(decoded.dt) : '';
  const combined = dt ? `${ret}-${dt}` : ret;
  const mapped = URS_ERROR_MESSAGES[combined] || URS_ERROR_MESSAGES[ret];
  const serverMessage = serverMessageOf(decoded);
  const suffix = ret ? `（ret=${ret}${dt ? `, dt=${dt}` : ''}）` : '';
  return {
    code: ret ? `AUTH_${ret}` : 'AUTH_UNKNOWN_RET',
    message: `${mapped || serverMessage || '网易登录失败'}${suffix}`,
    ret,
    dt,
    serverMessage
  };
}

/* ============================================================
   HTTP 基础：node:https 手写，精确控制 header 与原始 set-cookie
   ============================================================ */

/**
 * 发一个 HTTPS 请求。
 *
 * @param {string} url 完整 URL（必须 https）
 * @param {{method?: string, headers?: object, body?: string, timeoutMs?: number}} [options]
 * @returns {Promise<{statusCode:number, headers:object, rawHeaders:object, body:string}>}
 */
function request(url, options = {}) {
  const target = new URL(url);
  if (target.protocol !== 'https:') {
    throw createProtocolError('AUTH_INSECURE_URL', `拒绝非 HTTPS 请求：${url}`);
  }
  const method = options.method || 'GET';
  const headers = Object.assign({}, options.headers || {});
  const body = options.body;
  if (body != null) {
    headers['Content-Length'] = Buffer.byteLength(body);
  }
  const timeoutMs = options.timeoutMs || URS_TIMEOUT_MS;

  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        method,
        hostname: target.hostname,
        port: target.port || 443,
        path: `${target.pathname}${target.search}`,
        headers
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('error', reject);
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode,
            headers: res.headers,
            rawHeaders: res.rawHeaders,
            body: Buffer.concat(chunks).toString('utf8')
          });
        });
      }
    );

    req.setTimeout(timeoutMs, () => {
      req.destroy(createProtocolError('AUTH_TIMEOUT', `网易登录请求超时（${timeoutMs} 毫秒）`));
    });
    req.on('error', (error) => {
      reject(
        error.code === 'AUTH_TIMEOUT'
          ? error
          : createProtocolError('AUTH_NETWORK', `网易登录网络请求失败：${error.message}`, { cause: error })
      );
    });
    if (body != null) req.write(body);
    req.end();
  });
}

/* ============================================================
   2.6 Cookie
   ============================================================ */

/**
 * 拆分 set-cookie 原始串。
 *
 * 难点：`Expires=Wed, 21 Oct 2025 07:28:00 GMT` 内部有逗号，不能当分隔符。
 *
 * 判定规则：逗号只有在「其后紧跟 `名字=`，且名字里不含空白/分号/逗号/等号」时
 * 才是下一个 cookie 的起点。这条规则同时满足两个方向：
 *   - Expires 日期里的逗号（`Wed, 21 Oct 2025…`、`Sunday, 06-Nov-94…`）
 *     后面跟的是数字或带空格的日期，不含紧跟的 `=`，因此不拆；
 *   - 真正分隔两个 cookie 的逗号后必然是 `名字=`，因此一定拆。
 *
 * 注：参考实现用的是「进入 expires= 后直到分号才允许拆」的状态机，但 Expires 通常是
 * cookie 的最后一个属性，其后的分隔逗号之前不会再出现分号，状态机会卡在「不可拆」，
 * 导致带 Expires 的多 cookie 头被并成一个。本项目改用上述前瞻判定，规避该缺陷。
 *
 * @param {string} raw 原始 set-cookie 串（多 cookie 用逗号连接）
 * @returns {string[]} 每个 cookie 的完整片段
 */
function splitSetCookieHeader(raw) {
  const text = String(raw == null ? '' : raw);
  const result = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== ',') continue;
    const next = text.slice(i + 1);
    if (/^[ \t]*[^;,=\s]+=/.test(next)) {
      result.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  result.push(text.slice(start).trim());
  return result.filter((value) => value.length > 0);
}

/**
 * 合并响应里的 set-cookie 到 cookie 表。
 *
 * 契约 2.6：空值语义化为删除该 cookie（服务端用空值表示清除）。
 *
 * @param {Map<string,string>|object} cookies 原地修改的 cookie 表
 * @param {string[]|string|undefined} setCookieHeaders
 */
function mergeSetCookieHeaders(cookies, setCookieHeaders) {
  if (!setCookieHeaders) return;
  const segments = Array.isArray(setCookieHeaders)
    ? setCookieHeaders.flatMap((raw) => splitSetCookieHeader(raw))
    : splitSetCookieHeader(setCookieHeaders);

  for (const cookie of segments) {
    const pair = cookie.split(';')[0];
    const index = pair.indexOf('=');
    if (index <= 0) continue;
    const name = pair.slice(0, index).trim();
    const value = pair.slice(index + 1).trim();
    if (!name) continue;
    if (value === '') {
      // 空值 = 删除
      if (cookies instanceof Map) cookies.delete(name);
      else delete cookies[name];
    } else if (cookies instanceof Map) {
      cookies.set(name, value);
    } else {
      cookies[name] = value;
    }
  }
}

/**
 * 拼 Cookie 请求头，跳过空键值（参考实现 _buildCookieHeader）。
 * @param {Map<string,string>|object} cookies
 * @returns {string}
 */
function buildCookieHeader(cookies) {
  const entries = cookies instanceof Map ? [...cookies.entries()] : Object.entries(cookies || {});
  return entries
    .filter(([name, value]) => name && value)
    .map(([name, value]) => `${name}=${value}`)
    .join('; ');
}

/**
 * 把 nextUrls 里的 query **原样**拆成字段（不做 URL 解码）。
 * 参考实现 `_rawQueryParameters`：`opaque%2Bvalue` 保持原样。
 * @param {string} query
 * @returns {object}
 */
function rawQueryParameters(query) {
  const result = {};
  const text = String(query == null ? '' : query);
  if (!text) return result;
  for (const part of text.split('&')) {
    if (!part) continue;
    const index = part.indexOf('=');
    if (index < 0) result[part] = '';
    else result[part.slice(0, index)] = part.slice(index + 1);
  }
  return result;
}

/* ============================================================
   2.2 统一加密信封
   ============================================================ */

/**
 * 32 位随机字母数字串（rtid）。
 * 参考实现 _randomString 用 [0-9A-Za-z]。
 * @param {number} [length]
 * @returns {string}
 */
function randomString(length = 32) {
  const alphabet = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
  let output = '';
  for (let i = 0; i < length; i++) {
    output += alphabet[nodeCrypto.randomInt(0, alphabet.length)];
  }
  return output;
}

/**
 * 把明文 JSON 打成 URS 信封：补 channel/topURL/rtid → SM4 → {"encParams": hex}。
 *
 * @param {object} data 业务字段
 * @returns {string} 请求体字符串
 */
function buildUrsEnvelope(data) {
  const payload = Object.assign({}, data);
  // 契约 2.2：channel 缺则补 0，已有则保留
  if (payload.channel == null) payload.channel = 0;
  payload.topURL = `https://${MCDevHost}/`;
  payload.rtid = randomString(32);
  const encParams = sm4EncryptHex(JSON.stringify(payload), UrsSm4Key);
  return JSON.stringify({ encParams });
}

/**
 * URS 请求头。契约 2.2 要求固定 Origin / Referer，有 cookie 时带 Cookie。
 * @param {Map<string,string>|object} cookies
 * @param {{accept?: string, contentType?: string}} [options]
 * @returns {object}
 */
function buildUrsHeaders(cookies, options = {}) {
  const headers = {
    Accept: options.accept || 'application/json',
    'Content-Type': options.contentType || 'application/json',
    Origin: `https://${UrsHost}`,
    Referer: UrsReferer
  };
  const cookieHeader = buildCookieHeader(cookies);
  if (cookieHeader) headers.Cookie = cookieHeader;
  return headers;
}

/* ============================================================
   2.3 / 2.7 URS 客户端
   ============================================================ */

/**
 * URS 客户端：持有 cookie 表，所有请求都走统一信封。
 *
 * 用法（login.js 内部）：
 *   const urs = createUrsClient();
 *   const ini = await urs.post('ini', { pd, pkid, pkht });
 *   await urs.post('l', data);            // 可能抛 LoginChallengeError
 */
class UrsClient {
  /**
   * @param {{timeoutMs?: number, cookies?: Map<string,string>|object}} [options]
   */
  constructor(options = {}) {
    /** @type {Map<string,string>} cookie 表，跨请求累积 */
    this.cookies = options.cookies instanceof Map
      ? options.cookies
      : new Map(Object.entries(options.cookies || {}));
    this.timeoutMs = options.timeoutMs || URS_TIMEOUT_MS;
  }

  /** @returns {string} */
  buildCookieHeader() {
    return buildCookieHeader(this.cookies);
  }

  /** 取 cookie 的普通对象快照（供落盘/传递） */
  cookieSnapshot() {
    return Object.fromEntries(this.cookies.entries());
  }

  /**
   * 调用一个 URS 端点。
   *
   * @param {'ini'|'vfscp'|'powGetP'|'gt'|'l'|'go'} endpoint
   * @param {object} data 业务字段（信封会自动补 channel/topURL/rtid）
   * @param {{acceptedReturns?: string[]|Set<string>}} [options]
   * @returns {Promise<object>} 已解析的响应 JSON
   */
  async post(endpoint, data, options = {}) {
    if (!URS_ENDPOINTS.includes(endpoint)) {
      // 契约：只有六个端点，拼错或臆造要立刻炸，不能发出请求
      throw createProtocolError('AUTH_BAD_ENDPOINT', `不支持的 URS 端点：${endpoint}`);
    }
    const url = `https://${UrsHost}${UrsPathPrefix}${endpoint}`;
    const body = buildUrsEnvelope(data);
    const headers = buildUrsHeaders(this.cookies);
    headers['Content-Length'] = Buffer.byteLength(body);

    const response = await request(url, {
      method: 'POST',
      headers,
      body,
      timeoutMs: this.timeoutMs
    });

    return this.absorb(endpoint, url, response, options.acceptedReturns);
  }

  /**
   * 消费 nextUrls 里的普通 URL：GET 并吸收 set-cookie。
   * @param {string} url
   * @returns {Promise<{statusCode:number, body:string}>}
   */
  async fetchCookies(url) {
    const headers = {
      Accept: '*/*',
      Referer: UrsReferer
    };
    const cookieHeader = this.buildCookieHeader();
    if (cookieHeader) headers.Cookie = cookieHeader;
    const response = await request(url, { method: 'GET', headers, timeoutMs: this.timeoutMs });
    mergeSetCookieHeaders(this.cookies, response.headers['set-cookie']);
    return { statusCode: response.statusCode, body: response.body };
  }

  /**
   * 统一处理响应：累积 cookie → 判 447 → 判接受集。
   * @private
   */
  absorb(endpoint, url, response, acceptedReturns) {
    // 先累积 cookie：447 响应也可能带 cookie，丢了会导致验证后会话不连续
    mergeSetCookieHeaders(this.cookies, response.headers['set-cookie']);

    if (response.statusCode !== 200) {
      throw createProtocolError('AUTH_HTTP_ERROR', `网易登录请求失败：HTTP ${response.statusCode}`, {
        endpoint,
        statusCode: response.statusCode,
        url
      });
    }

    let decoded;
    try {
      decoded = JSON.parse(response.body);
    } catch {
      throw createProtocolError('AUTH_BAD_RESPONSE', '网易登录响应不是 JSON，请稍后重试', {
        endpoint,
        url
      });
    }
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
      throw createProtocolError('AUTH_BAD_RESPONSE', '网易登录响应不是 JSON 对象', {
        endpoint,
        url
      });
    }

    const ret = decoded.ret != null ? String(decoded.ret) : '';
    if (ret === '447') {
      throw new LoginChallengeError(ret, {
        capId: decoded.capId != null ? String(decoded.capId) : '',
        endpoint,
        retDt: decoded.dt != null ? String(decoded.dt) : ''
      });
    }

    const accepted = acceptedReturns instanceof Set
      ? acceptedReturns
      : new Set(acceptedReturns || DEFAULT_ACCEPTED_RETURNS);
    if (!accepted.has(ret)) {
      const explained = explainUrsError(decoded);
      throw new UrsError(explained.code, explained.message, {
        ret: explained.ret,
        dt: explained.dt,
        endpoint,
        serverMessage: explained.serverMessage
      });
    }

    return decoded;
  }
}

/** 创建 URS 客户端 */
function createUrsClient(options) {
  return new UrsClient(options);
}

/**
 * 密码加密的便利封装：URS 登录统一用同一套公钥。
 * @param {string} password 明文密码
 * @returns {string} base64
 */
function encryptUrsPassword(password) {
  return rsaEncryptPassword(password, {
    modulusHex: UrsRsaModulus,
    exponentHex: UrsRsaExponent
  });
}

module.exports = {
  // 常量
  MCDevHost,
  LauncherHost,
  UrsHost,
  UrsProduct,
  UrsPromark,
  UrsSm4Key,
  UrsRsaModulus,
  UrsRsaExponent,
  UrsReferer,
  UrsPathPrefix,
  URS_ENDPOINTS,
  DEFAULT_ACCEPTED_RETURNS,
  CAPTCHA_ACCEPTED_RETURNS,
  DEVELOPER_LOGIN_OK_STATUS,
  URS_TIMEOUT_MS,
  URS_ERROR_MESSAGES,

  // 错误类型
  LoginChallengeError,
  UrsError,

  // 错误映射
  explainUrsError,

  // HTTP 与信封
  request,
  buildUrsEnvelope,
  buildUrsHeaders,
  randomString,
  encryptUrsPassword,

  // cookie
  splitSetCookieHeader,
  mergeSetCookieHeaders,
  buildCookieHeader,
  rawQueryParameters,

  // 客户端
  UrsClient,
  createUrsClient
};
