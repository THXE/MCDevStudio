'use strict';

/**
 * 登录时序编排：国内 URS 通道（主）+ 海外通道（可选），产出会话载荷。
 *
 * 实现契约：docs/登录与下载.md 2.3（登录时序）、2.7（447 风控）、2.8（会话载荷）、2.9（错误文案）
 * 证据来源：.temp/mcdev_income/lib/core/login_service.dart 源码直读
 *
 * 三条硬约束：
 *   1. 本文件绝不创建窗口、绝不弹 UI —— 447 通过注入的 onCaptcha 回调完成；
 *   2. 通道回退只看 ret 错误码，不看中文文案（契约 2.9 明确禁止参考实现的做法）；
 *   3. 密码只在本文件内以局部变量存在，不写日志、不进返回值、不落盘。
 *
 * 未核验项（如实标注，不假装确定）：
 *   - 真实登录成功未实测（无可用测试账号，见 docs 第六节）；
 *   - 开发者平台 /users/login 返回体里昵称 / userId 的确切字段名未核验，
 *     这里按「先 data.* 后顶层」的常见命名取值，取不到就留空串，不臆造字段；
 *   - 参考实现里「密码不正确或账号不存在」这条回退条件靠中文文案匹配、没有对应 ret，
 *     因此本项目**不做**这条回退（宁可少回退，也不引入文案耦合），见 shouldTryNextLoginChannel。
 */

const {
  LoginChallengeError,
  UrsError,
  createUrsClient,
  encryptUrsPassword,
  explainUrsError,
  request,
  mergeSetCookieHeaders,
  buildCookieHeader,
  rawQueryParameters,
  MCDevHost,
  LauncherHost,
  UrsProduct,
  UrsPromark,
  CAPTCHA_ACCEPTED_RETURNS,
  DEVELOPER_LOGIN_OK_STATUS
} = require('./urs');
const { createProtocolError, solveVdfPower } = require('../crypto/crypto');

/** 会话载荷版本（契约 2.8） */
const SESSION_VERSION = 1;

/** 会话有效期 7 天，无 refresh（契约 2.8） */
const SESSION_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;

/** 最多挑战次数，含 ini 的 capFlag==6 那次（契约 2.7） */
const MAX_CHALLENGES = 2;

/** ini 返回 capFlag == 6 表示直接进入验证流程 */
const CAP_FLAG_CHALLENGE = 6;

/** 密码字节上限：128 - 11（PKCS#1 v1.5 开销），契约 2.4 */
const PASSWORD_MAX_BYTES = 117;

/** 视为海外账号的邮箱后缀（参考实现 _isOverseaEmail） */
const OVERSEA_EMAIL_SUFFIXES = Object.freeze(['@gmail.com', '@outlook.com']);

/**
 * 允许切换通道的 ret 错误码。
 *
 * 参考实现的回退白名单是三条中文文案：『账号不存在』『海外登录响应…』『密码不正确或账号不存在』。
 * 本项目按契约改用错误码：
 *   - 420 = 账号不存在（有明确 ret，可直接判定）；
 *   - 'AUTH_OVERSEA_NO_TOKEN' = 海外通道成功响应却没给 token（对应第二条）。
 * 第三条『密码不正确或账号不存在』来自服务端 msg、没有 ret，不做猜测性回退。
 */
const CHANNEL_FALLBACK_RET_CODES = Object.freeze(['420']);
const CHANNEL_FALLBACK_CODES = Object.freeze(['AUTH_OVERSEA_NO_TOKEN']);

/* ============================================================
   工具
   ============================================================ */

/**
 * 是否海外邮箱（只按域名判定，参考实现同）。
 * @param {string} email
 * @returns {boolean}
 */
function isOverseaEmail(email) {
  const lower = String(email == null ? '' : email).toLowerCase();
  return OVERSEA_EMAIL_SUFFIXES.some((suffix) => lower.endsWith(suffix));
}

/**
 * 报告给 URS 的系统标识（/users/login 的 monitor_system）。
 * 参考实现按平台映射为 Mac / Windows / Linux / Iphone / Android / Unknown。
 * @returns {string}
 */
function monitorSystem() {
  switch (process.platform) {
    case 'win32':
      return 'Windows';
    case 'darwin':
      return 'Mac';
    case 'linux':
      return 'Linux';
    default:
      return 'Unknown';
  }
}

/**
 * 宽松判断真假（服务端可能下发 true / 1 / 'true' / 'yes'）。
 * @param {*} value
 * @returns {boolean}
 */
function isTruthy(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') {
    const normalized = value.toLowerCase().trim();
    return normalized === 'true' || normalized === '1' || normalized === 'yes';
  }
  return false;
}

/**
 * 是否允许切到下一个登录通道。
 * 契约 2.9 禁止按中文文案判定，这里只看结构化错误码。
 * @param {Error} error
 * @returns {boolean}
 */
function shouldTryNextLoginChannel(error) {
  if (!error) return false;
  // 风控必须上抛，不得换通道（换通道会丢 capId 与同一会话 cookie）
  if (error instanceof LoginChallengeError) return false;
  if (CHANNEL_FALLBACK_CODES.includes(error.code)) return true;
  if (error.ret && CHANNEL_FALLBACK_RET_CODES.includes(String(error.ret))) return true;
  return false;
}

/**
 * 会话是否已过期（纯本地时间比较，契约 2.8）。
 * 缺少 / 非法 expiresAt 一律视为过期，避免把残缺载荷当成有效登录态。
 * @param {object|null} session
 * @returns {boolean}
 */
function isSessionExpired(session) {
  if (!session) return true;
  const expiresAt = Number(session.expiresAt);
  if (!Number.isFinite(expiresAt)) return true;
  return expiresAt <= Date.now();
}

/**
 * 从开发者平台响应里取用户信息。
 *
 * 契约 2.8 只要求载荷里有 nickname / userId；头像 **不是**登录响应必备字段，
 * 需要登录成功后单独向 `/users/author_info` 取（见 fetchDeveloperProfile）。
 * 这里按常见命名取值，取不到就留空串，由界面用邮箱和首字母兜底，不编造。
 * @param {object} decoded
 * @returns {{nickname: string, userId: string, avatarUrl: string}}
 */
function extractUserProfile(decoded) {
  const root = decoded && typeof decoded === 'object' ? decoded : {};
  const data = root.data && typeof root.data === 'object' && root.data !== null ? root.data : {};
  const pick = (...values) => {
    for (const value of values) {
      if (value === undefined || value === null) continue;
      const text = String(value).trim();
      if (text) return text;
    }
    return '';
  };
  return {
    userId: pick(data.user_id, data.userId, data.uid, root.user_id, root.uid),
    nickname: pick(data.nickname, data.nick_name, data.name, root.nickname),
    // 个别版本的 /users/login 可能直接带回头像，先去一次；取不到再由 author_info 补
    avatarUrl: pick(
      data.head_img,
      data.avatar,
      data.avatar_url,
      root.head_img,
      root.avatar,
      root.avatar_url
    )
  };
}

/**
 * 拉取开发者资料，主要是头像。
 *
 * 接口依据参考实现 mcdev_api.dart:513-573：
 *   GET https://mc-launcher.webapp.163.com/users/author_info → data.head_img
 *   GET https://mc-launcher.webapp.163.com/users/me          → 昵称等
 *
 * 这两个接口**需要 URS cookie**，所以只能在登录成功后调用。
 * 头像取不到不算错误：登录本身已经成功，界面用首字母兜底即可。
 *
 * @param {import('./urs').UrsClient} client 已携带登录 cookie 的 URS 客户端
 * @returns {Promise<{avatarUrl: string, nickname: string, userId: string}>}
 */
async function fetchDeveloperProfile(client) {
  const cookieHeader = buildCookieHeader(client.cookies);
  if (!cookieHeader) return { avatarUrl: '', nickname: '', userId: '' };

  const requestJson = async (path) => {
    const response = await request(`https://${LauncherHost}${path}`, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        Origin: `https://${MCDevHost}`,
        Referer: `https://${MCDevHost}/`,
        Cookie: cookieHeader
      }
    });
    if (response.statusCode !== 200) {
      throw createProtocolError(
        'AUTH_PROFILE_HTTP',
        `开发者资料接口返回 HTTP ${response.statusCode}`
      );
    }
    try {
      return JSON.parse(response.body);
    } catch {
      throw createProtocolError('AUTH_PROFILE_BAD_JSON', '开发者资料接口响应不是 JSON');
    }
  };

  const pick = (obj, keys) => {
    if (!obj || typeof obj !== 'object') return '';
    for (const key of keys) {
      const value = obj[key];
      if (value === undefined || value === null) continue;
      const text = String(value).trim();
      if (text) return text;
    }
    return '';
  };

  // 两个接口各自独立失败：任一成功就够用，都失败也不影响登录结果
  let author = null;
  let me = null;
  try {
    const payload = await requestJson('/users/author_info');
    author = payload && typeof payload.data === 'object' ? payload.data : null;
  } catch {
    /* 头像取不到就用首字母兜底 */
  }
  try {
    const payload = await requestJson('/users/me');
    me = payload && typeof payload.data === 'object' ? payload.data : null;
  } catch {
    /* 同上 */
  }

  return {
    // head_img 是参考实现确认过的头像字段名
    avatarUrl: pick(author, ['head_img', 'avatar', 'avatar_url']) || pick(me, ['head_img', 'avatar', 'avatar_url']),
    nickname: pick(me, ['nickname', 'nick_name', 'name', 'username']) || pick(author, ['nickname', 'name']),
    userId: pick(
      me,
      ['user_id', 'userId', 'uid', 'id']
    ) || pick(author, ['user_id', 'uid', 'id'])
  };
}

/* ============================================================
   2.3 步 3：VDF 证明
   ============================================================ */

/**
 * 取 pVInfo 并求解 VDF；不需要校验时返回 null。
 * @param {import('./urs').UrsClient} client
 * @param {string} email
 * @returns {Promise<object|null>}
 */
async function preparePowerData(client, email) {
  const response = await client.post('powGetP', {
    pd: UrsProduct,
    pkid: UrsPromark,
    un: email
  });
  const pVInfo = response.pVInfo;
  if (!pVInfo || typeof pVInfo !== 'object') return null;
  if (!isTruthy(pVInfo.needCheck)) return null;
  // 求解细节在 crypto.js：只认 VDF_FUNCTION，参数缺失即硬失败
  return solveVdfPower(pVInfo);
}

/* ============================================================
   2.6 nextUrls 消费
   ============================================================ */

/**
 * 消费 nextUrls：S_INFO / P_INFO 正是在这一步拿到。
 *  - http:// 强制改写为 https://；
 *  - 路径 /dl/zj/mail/go → 走 go 端点，原 query 原样拆字段（不做 URL 解码）；
 *  - 其余 URL 直接 GET 吸收 set-cookie。
 * @param {import('./urs').UrsClient} client
 * @param {object} loginResponse
 */
async function completeUrsCookieSet(client, loginResponse) {
  const nextUrls = loginResponse && loginResponse.nextUrls;
  if (!nextUrls || typeof nextUrls[Symbol.iterator] !== 'function') return;

  for (const value of nextUrls) {
    const raw = value == null ? '' : String(value);
    if (!raw) continue;
    // 契约 2.6：强制 https
    const url = raw.replace(/^http:\/\//i, 'https://');
    const parsed = new URL(url);
    if (parsed.pathname === '/dl/zj/mail/go') {
      await client.post('go', rawQueryParameters(parsed.search.replace(/^\?/, '')));
    } else {
      await client.fetchCookies(url);
    }
  }
}

/* ============================================================
   2.3 步 7：建立开发者平台会话
   ============================================================ */

/**
 * POST https://mc-launcher.webapp.163.com/users/login
 * 用 URS cookie 建立开发者平台会话，顺带吸收该域自己的 set-cookie。
 * @param {import('./urs').UrsClient} client
 * @param {string} email
 * @returns {Promise<{nickname: string, userId: string}>}
 */
async function finishDeveloperLogin(client, email) {
  const url = `https://${LauncherHost}/users/login`;
  const headers = {
    Accept: 'application/json',
    'Content-Type': 'application/json;charset=UTF-8',
    Origin: `https://${MCDevHost}`,
    Referer: `https://${MCDevHost}/`
  };
  const cookieHeader = buildCookieHeader(client.cookies);
  if (cookieHeader) headers.Cookie = cookieHeader;
  const body = JSON.stringify({
    monitor_system: monitorSystem(),
    browser: 'Chrome',
    source: '',
    urs: email
  });

  const response = await request(url, { method: 'POST', headers, body });
  mergeSetCookieHeaders(client.cookies, response.headers['set-cookie']);

  if (response.statusCode !== 200) {
    throw createProtocolError(
      'AUTH_DEVELOPER_LOGIN_FAILED',
      `开发者平台登录确认失败：HTTP ${response.statusCode}`
    );
  }
  const text = response.body.trim();
  if (!text) {
    // 参考实现：空响应体视为成功
    return { nickname: '', userId: '' };
  }
  let decoded;
  try {
    decoded = JSON.parse(text);
  } catch {
    throw createProtocolError('AUTH_DEVELOPER_LOGIN_FAILED', '开发者平台登录响应不是 JSON');
  }
  if (decoded && typeof decoded === 'object') {
    const status = decoded.status != null ? String(decoded.status).toLowerCase() : '';
    if (status && !DEVELOPER_LOGIN_OK_STATUS.includes(status)) {
      const explained = explainUrsError(decoded);
      throw createProtocolError(
        'AUTH_DEVELOPER_LOGIN_FAILED',
        explained.serverMessage || '开发者平台登录失败'
      );
    }
  }
  return extractUserProfile(decoded);
}

/* ============================================================
   2.3 国内 URS 主通道（步 1~8）
   ============================================================ */

/**
 * 国内 URS 通道完整时序。
 *
 * @param {{email: string, password: string, onCaptcha?: Function}} options
 * @returns {Promise<object>} 会话载荷
 */
async function loginWithDomesticUrs({ email, password, onCaptcha }) {
  const client = createUrsClient();
  let captchaId = '';
  let challenges = 0;

  /**
   * 处理一次 447 挑战：capId 覆盖 → 校验回调 → 回填 vfscp。
   * @param {LoginChallengeError} challenge
   */
  async function verifyCaptcha(challenge) {
    // 契约 2.7：响应里的 capId 覆盖 ini 返回的值
    if (challenge.capId) captchaId = challenge.capId;

    if (!onCaptcha || challenges >= MAX_CHALLENGES) {
      // 已达上限或没有回调：原样上抛，不静默重试
      throw new LoginChallengeError(challenge.ret, {
        capId: captchaId,
        endpoint: challenge.endpoint,
        retDt: challenge.retDt
      });
    }
    if (!captchaId) {
      throw createProtocolError('AUTH_NO_CAPTCHA_ID', '网易未返回安全验证配置，请稍后重试');
    }
    challenges += 1;

    const validate = await onCaptcha({ captchaId, email, ret: challenge.ret });

    if (validate == null || String(validate).trim() === '') {
      // ipc 层据 AUTH_CANCELLED 判定为用户取消，不当作失败态
      throw createProtocolError('AUTH_CANCELLED', '已取消安全验证');
    }

    // 契约 2.7：接受集收紧为 {'201'}，且不带密码字段
    await client.post(
      'vfscp',
      { un: email, pd: UrsProduct, pkid: UrsPromark, cap: String(validate).trim() },
      { acceptedReturns: CAPTCHA_ACCEPTED_RETURNS }
    );
  }

  // 步 1：ini —— 取 capFlag / capId
  const initialization = await client.post('ini', {
    pd: UrsProduct,
    pkid: UrsPromark,
    pkht: MCDevHost
  });
  captchaId = initialization.capId != null ? String(initialization.capId) : '';

  // 步 2：capFlag == 6 → 直接进验证流程（伪造一次 447，复用同一套逻辑）
  if (Number(initialization.capFlag) === CAP_FLAG_CHALLENGE) {
    await verifyCaptcha(new LoginChallengeError('447', { capId: captchaId, endpoint: 'ini' }));
  }

  // 步 3~5：遇 447 验证后重新取票据与证明（凭证一次性，用户验证期间会过期）
  let loginResponse;
  for (;;) {
    try {
      const powerData = await preparePowerData(client, email);

      // 步 4：一次性票据
      const ticket = await client.post('gt', { un: email, pkid: UrsPromark, pd: UrsProduct });
      const tk = ticket.tk != null ? String(ticket.tk) : '';
      if (!tk) {
        throw createProtocolError('AUTH_TICKET_MISSING', '登录票据获取失败');
      }

      // 步 5：提交登录（密码在这一行进入协议，之后不再参与任何逻辑）
      const payload = {
        un: email,
        pw: encryptUrsPassword(password),
        pd: UrsProduct,
        l: 0,
        d: 10,
        t: Date.now(),
        pkid: UrsPromark,
        domains: '',
        tk,
        pwdKeyUp: 0
      };
      // 契约 2.3：pVParam 为空时整键省略
      if (powerData) payload.pVParam = powerData;

      loginResponse = await client.post('l', payload);
      break;
    } catch (error) {
      if (error instanceof LoginChallengeError) {
        await verifyCaptcha(error);
        continue;
      }
      throw error;
    }
  }

  // 步 6：消费 nextUrls，补齐 S_INFO / P_INFO
  await completeUrsCookieSet(client, loginResponse);

  // 步 7：建立开发者平台会话
  const profile = await finishDeveloperLogin(client, email);

  // 步 8：缺 S_INFO / P_INFO 直接失败，不落库
  const cookies = client.cookieSnapshot();
  if (!cookies.S_INFO || !cookies.P_INFO) {
    throw createProtocolError('AUTH_MISSING_SESSION_COOKIE', '登录成功但未拿到网易登录 Cookie');
  }

  // 步 9：补拉开发者资料（头像 / 昵称）。
  // 这一步是「锦上添花」：接口失败不影响登录结果，头像拿不到就由界面用首字母兜底。
  const extra = await fetchDeveloperProfile(client).catch(() => null);

  return {
    version: SESSION_VERSION,
    email,
    kind: 'domestic',
    expiresAt: Date.now() + SESSION_LIFETIME_MS,
    nickname: (extra && extra.nickname) || profile.nickname || '',
    userId: (extra && extra.userId) || profile.userId || '',
    avatarUrl: (extra && extra.avatarUrl) || profile.avatarUrl || '',
    cookies
  };
}

/* ============================================================
   海外通道（可选，契约未把它列为必需；保留同一套回退判定）
   ============================================================ */

/**
 * 海外通道：POST /users/oversea/login_check。
 *
 * 注意：这条通道会把密码**明文**放进 JSON（安全性完全依赖 HTTPS），
 * 这是参考实现的行为，本项目保留。
 *
 * @param {{email: string, password: string}} options
 * @returns {Promise<object>} 会话载荷
 */
async function loginWithOverseaEmail({ email, password }) {
  const url = `https://${LauncherHost}/users/oversea/login_check`;
  const headers = {
    Accept: 'application/json',
    'Content-Type': 'application/json;charset=UTF-8',
    Origin: `https://${MCDevHost}`,
    Referer: `https://${MCDevHost}/`
  };
  const body = JSON.stringify({ urs: email, password, remember: false });

  const response = await request(url, { method: 'POST', headers, body });
  if (response.statusCode !== 200) {
    throw createProtocolError('AUTH_OVERSEA_HTTP_ERROR', `登录请求失败：HTTP ${response.statusCode}`);
  }

  let decoded;
  try {
    decoded = JSON.parse(response.body);
  } catch {
    throw createProtocolError('AUTH_OVERSEA_BAD_RESPONSE', '登录响应不是 JSON');
  }
  if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
    throw createProtocolError('AUTH_OVERSEA_BAD_RESPONSE', '登录响应不是 JSON 对象');
  }

  const status = decoded.status != null ? String(decoded.status).toLowerCase() : '';
  if (status && !DEVELOPER_LOGIN_OK_STATUS.includes(status)) {
    const explained = explainUrsError(decoded);
    throw createProtocolError('AUTH_OVERSEA_REJECTED', explained.serverMessage || '登录失败');
  }

  const data = decoded.data && typeof decoded.data === 'object' ? decoded.data : null;
  const token = data && data.token != null
    ? String(data.token)
    : decoded.token != null
      ? String(decoded.token)
      : '';
  if (!token) {
    throw createProtocolError('AUTH_OVERSEA_NO_TOKEN', '海外登录响应未返回 token');
  }

  const profile = extractUserProfile(decoded);
  return {
    version: SESSION_VERSION,
    email,
    kind: 'oversea',
    expiresAt: Date.now() + SESSION_LIFETIME_MS,
    nickname: profile.nickname || '',
    userId: profile.userId || '',
    // 海外通道没有开发者资料接口，头像留空由界面用首字母兜底
    avatarUrl: '',
    token,
    // 契约 2.6 / 3.3 的下游用法：海外 token 以 oversea_authcode 进 cookie 头
    cookies: { oversea_authcode: token }
  };
}

/* ============================================================
   入口
   ============================================================ */

/**
 * 登录入口。
 *
 * 通道顺序（参考实现）：gmail / outlook 先海外后国内，其余先国内后海外；
 * 只有 shouldTryNextLoginChannel 认可的错误才继续下一通道，否则原样上抛。
 * 与参考实现一致：最终抛**第一个**错误（更贴近根因）；
 * 与参考实现的差别：回退判定改用错误码（契约 2.9）。
 *
 * @param {object} options
 * @param {string} options.email 账号（邮箱）
 * @param {string} options.password 明文密码，用完即弃
 * @param {boolean} [options.keepLogin] 仅由 IPC 层决定是否落盘，本函数不参与持久化
 * @param {(challenge: {captchaId: string, email: string, ret: string}) => Promise<string|null>} [options.onCaptcha]
 *        447 验证回调：返回 validate 字符串；返回 null / 空串表示用户取消
 * @returns {Promise<object>} 会话载荷 { version, email, kind, expiresAt, nickname, userId, token?, cookies? }
 */
async function loginWithEmail({ email, password, onCaptcha } = {}) {
  const normalizedEmail = String(email == null ? '' : email).trim();
  if (!normalizedEmail) {
    throw createProtocolError('AUTH_MISSING_EMAIL', '请输入账号');
  }
  if (typeof password !== 'string' || password === '') {
    throw createProtocolError('AUTH_MISSING_PASSWORD', '请输入密码');
  }
  // 契约 2.4：密码上限 117 字节，在发出任何网络请求之前就拦下来
  if (Buffer.byteLength(password, 'utf8') > PASSWORD_MAX_BYTES) {
    throw createProtocolError('AUTH_PASSWORD_TOO_LONG', '密码过长，无法完成网易登录加密');
  }

  const overseaFirst = isOverseaEmail(normalizedEmail);
  const domestic = () => loginWithDomesticUrs({ email: normalizedEmail, password, onCaptcha });
  const oversea = () => loginWithOverseaEmail({ email: normalizedEmail, password });
  const attempts = overseaFirst ? [oversea, domestic] : [domestic, oversea];

  let firstError = null;
  for (const attempt of attempts) {
    try {
      return await attempt();
    } catch (error) {
      if (!firstError) firstError = error;
      if (!shouldTryNextLoginChannel(error)) throw error;
    }
  }
  throw firstError || createProtocolError('AUTH_LOGIN_FAILED', '登录失败');
}

module.exports = {
  SESSION_VERSION,
  SESSION_LIFETIME_MS,
  MAX_CHALLENGES,
  CAP_FLAG_CHALLENGE,
  PASSWORD_MAX_BYTES,
  OVERSEA_EMAIL_SUFFIXES,
  CHANNEL_FALLBACK_RET_CODES,
  CHANNEL_FALLBACK_CODES,

  loginWithEmail,
  loginWithDomesticUrs,
  loginWithOverseaEmail,

  isOverseaEmail,
  isSessionExpired,
  shouldTryNextLoginChannel,
  monitorSystem,
  extractUserProfile,
  fetchDeveloperProfile,

  // 便于自测与排障的内部步骤
  preparePowerData,
  completeUrsCookieSet,
  finishDeveloperLogin,

  // 错误类型透传，调用方可用 instanceof 判定
  LoginChallengeError,
  UrsError
};
