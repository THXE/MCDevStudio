'use strict';

/**
 * MCS 游戏服务客户端（Electron 主进程侧，只用 Node 24 内置模块，无第三方依赖）。
 *
 * 实现契约：docs/登录与下载.md 第三节
 *   3.2 服务发现 / 3.3 令牌交换 / 3.4 清单接口 / 3.5 清单解析 / 3.6 CDN 签名
 * 参考实现：.temp/mcdev_income/lib/development/mcs_api.dart（Dart，只读对照）
 *
 * 与参考实现的刻意差异（契约要求，别改回去）：
 *   1. 游戏令牌只驻留内存，不落盘、不写日志（契约 3.3）；
 *   2. 所有错误带稳定 code，调用层按 code 判定，不按中文文案判定（契约 3.12）；
 *   3. 未登录直接 fail fast，不发送空 user-id / 空 user-token 的请求；
 *   4. 不实现 AES 信封与 mcsDynamicToken：参考实现调用清单接口时 encrypted=false，
 *      契约 3.4 也只规定了明文 JSON + user-id/user-token 头；
 *   5. 不实现「提前 60 秒续期」这类缓存策略，令牌新鲜度由接线层决定。
 */

const https = require('node:https');
const http = require('node:http');
const crypto = require('node:crypto');

/** 服务发现入口（契约 3.2） */
const DiscoveryUrl = 'https://x19.update.netease.com/serverlist/experience.0.4.json';
/** Cookie → MCS 游戏令牌（契约 3.3） */
const LauncherTokenUrl = 'https://mc-launcher.webapp.163.com/users/refresh_mcs_user_token';
/** 版本清单资源（契约 3.4） */
const CatalogResource = '/interconn/web/pack-setting/get-for-mcstudio';
const CatalogSettingName = 'sdkclient_full_patchlist';
/** CDN 协议常量，不是账号密钥（契约 3.6） */
const CdnSignKeys = {
  'g79.gdl.netease.com': 'mEE7Cot48r9j2AvEL2N6jpXEc',
  'x19.gdl.netease.com': 'l6FL78MtyLSyvkBRjo3b8kBHM',
};
/** 签名有效期 12 小时（契约 3.6） */
const SignLifetimeMs = 12 * 60 * 60 * 1000;
/** 单次 HTTP 调用上限，与参考实现一致（30 秒） */
const DefaultTimeoutMs = 30000;
/** 清单里的渠道指针键（契约 3.5） */
const ChannelKeys = ['stable', 'stable_new', 'beta', 'test'];

/** 服务发现地址必须是网易域名下的 HTTPS（契约 3.2，硬校验） */
const WebServerHostSuffix = '.nie.netease.com';

/**
 * 统一的 MCS 错误。code 取值：
 *   MCS_NOT_LOGGED_IN        本地没有游戏令牌，需要先登录
 *   MCS_AUTH_EXPIRED         服务端判定登录失效（code 10/22），已清内存令牌
 *   MCS_HTTP                 非 200 的 HTTP 响应
 *   MCS_TIMEOUT              请求超时
 *   MCS_NETWORK              连接层错误
 *   MCS_INVALID_RESPONSE     响应不是可解析的 JSON / entity 结构
 *   MCS_INVALID_CATALOG      清单 payload 结构无效
 *   MCS_SERVICE              服务端 code 非 0 且不是登录失效
 */
class McsError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'McsError';
    this.code = code;
  }
}

function md5Hex(text) {
  return crypto.createHash('md5').update(text, 'utf8').digest('hex');
}

/**
 * 主进程发一次 HTTP(S) 请求并把响应体收全。
 * 只用于体积很小的 JSON 接口；大文件（游戏 zip）走 downloader.js 的流式实现。
 */
function requestBuffer(url, options = {}) {
  const {
    method = 'GET',
    headers = {},
    body = null,
    timeoutMs = DefaultTimeoutMs,
  } = options;

  return new Promise((resolve, reject) => {
    let target;
    try {
      target = new URL(url);
    } catch {
      reject(new McsError('游戏服务地址无效。', 'MCS_INVALID_RESPONSE'));
      return;
    }

    const transport = target.protocol === 'https:' ? https : http;
    const payload = body === null ? null : Buffer.from(body, 'utf8');
    const outgoingHeaders = payload
      ? { ...headers, 'content-length': String(payload.length) }
      : { ...headers };

    let request;
    try {
      request = transport.request(target, { method, headers: outgoingHeaders }, (response) => {
        const chunks = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('error', (error) => reject(wrapNetworkError(error)));
        response.on('end', () => {
          resolve({
            statusCode: response.statusCode,
            headers: response.headers,
            body: Buffer.concat(chunks),
          });
        });
      });
    } catch (error) {
      reject(wrapNetworkError(error));
      return;
    }

    request.setTimeout(timeoutMs, () => {
      request.destroy(
        new McsError(`游戏服务请求超时（${Math.round(timeoutMs / 1000)} 秒）。`, 'MCS_TIMEOUT')
      );
    });
    request.on('error', (error) => reject(wrapNetworkError(error)));

    if (payload) request.write(payload);
    request.end();
  });
}

function wrapNetworkError(error) {
  if (error instanceof McsError) return error;
  const code = error && error.code ? error.code : 'UNKNOWN';
  const wrapped = new McsError(`游戏服务网络错误（${code}）。`, 'MCS_NETWORK');
  wrapped.cause = error;
  return wrapped;
}

/** 版本号分段数值比较，供降序排序（契约 3.5「排序」） */
function compareGameVersions(a, b) {
  const left = a.split('.').map((part) => Number.parseInt(part, 10));
  const right = b.split('.').map((part) => Number.parseInt(part, 10));
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i += 1) {
    const l = i < left.length ? left[i] : 0;
    const r = i < right.length ? right[i] : 0;
    if (l !== r) return l - r;
  }
  return 0;
}

/** zip 地址由 patch 地址推导：结尾 /patch.json 换成 .zip（契约 3.5，无独立字段） */
function deriveZipUrl(patchUrl) {
  const zip = new URL(patchUrl);
  zip.pathname = zip.pathname.substring(0, zip.pathname.length - '/patch.json'.length) + '.zip';
  return zip.href;
}

/**
 * 解析清单 payload（契约 3.5）。
 * 入参是 `entity.setting_value` 二次 JSON.parse 之后的完整对象。
 * 返回 { packages, stableVersion, skipped }，与 IPC download:list 的返回结构对齐。
 */
function parseCatalog(catalog) {
  if (!catalog || typeof catalog !== 'object') {
    throw new McsError('游戏版本清单格式无效。', 'MCS_INVALID_CATALOG');
  }
  const entities = catalog.entities;
  if (!entities || typeof entities !== 'object' || Array.isArray(entities)) {
    throw new McsError('游戏版本清单格式无效。', 'MCS_INVALID_CATALOG');
  }

  const packages = [];
  let skipped = 0;

  for (const version of Object.keys(entities)) {
    // PCLauncher_x64 这类别名描述的是启动器构建，不是游戏版本，直接忽略且不计入 skipped
    if (!/^\d+(\.\d+){1,5}$/.test(version)) continue;

    const data = entities[version];
    let uri = null;
    if (data && typeof data === 'object' && typeof data.url === 'string') {
      try {
        uri = new URL(data.url);
      } catch {
        uri = null;
      }
    }
    const validUrl =
      uri !== null &&
      (uri.protocol === 'https:' || uri.protocol === 'http:') &&
      uri.host.length > 0 &&
      uri.username === '' &&
      uri.password === '' &&
      uri.pathname.endsWith('/patch.json');
    const validMd5 = typeof data.md5 === 'string' && /^[a-fA-F0-9]{32}$/.test(data.md5);
    if (!validUrl || !validMd5) {
      skipped += 1;
      continue;
    }

    // 架构：先看路径，再看渠道指针（契约 3.5）
    const is64Pointer = ChannelKeys.some(
      (key) => catalog[`${key}_x64`] === version || catalog[`${key}_haldra_x64`] === version
    );
    const is32Pointer = ChannelKeys.some((key) => catalog[key] === version);
    let architecture = 'unknown';
    if (uri.pathname.includes('Win64')) architecture = 'x64';
    else if (uri.pathname.includes('Win32')) architecture = 'x86';
    else if (is64Pointer) architecture = 'x64';
    else if (is32Pointer) architecture = 'x86';

    // 客户端类型：契约 3.5 只要求路径判定；参考实现另有 haldra 指针判定（mcs_api.dart:274-283），
    // 这里取并集，避免路径里没有 haldra 字样但渠道指针明确是渲染龙包的版本被误判成 opengl。
    const isHaldraUrl = /haldra|renderdragon/i.test(uri.pathname);
    const isHaldraPointer = ChannelKeys.some((key) => catalog[`${key}_haldra_x64`] === version);
    const clientType = isHaldraUrl || isHaldraPointer ? 'haldra' : 'opengl';

    // 渠道：x64 架构同时认 `_x64` 与 `_haldra_x64` 指针（契约 3.5）
    const channels = [];
    for (const key of ChannelKeys) {
      const matched =
        architecture === 'x64'
          ? catalog[`${key}_x64`] === version || catalog[`${key}_haldra_x64`] === version
          : catalog[key] === version;
      if (matched) channels.push(key);
    }

    packages.push({
      version,
      patchUrl: uri.href,
      patchMd5: data.md5.toLowerCase(),
      zipUrl: deriveZipUrl(uri.href),
      architecture,
      clientType,
      channels,
      // 官方清单里的 size，不等于 zip 的 Content-Length
      size: Number.isInteger(data.size) && data.size > 0 ? data.size : 0,
    });
  }

  if (packages.length === 0) {
    throw new McsError('清单中没有有效的游戏下载版本。', 'MCS_INVALID_CATALOG');
  }

  packages.sort((left, right) => compareGameVersions(right.version, left.version));

  return {
    packages,
    // 稳定指针不等于最新数值版本，原样返回，由调用层与 packages 里实际存在的条目对齐
    stableVersion: typeof catalog.stable_x64 === 'string' ? catalog.stable_x64 : null,
    skipped,
  };
}

/**
 * CDN 下载签名（契约 3.6）。
 * uri 可以是字符串或 URL；now 可以是 Date / 毫秒时间戳，缺省取当前时间。
 * 未知 host 原样返回。
 */
function signMcsDownload(uriInput, now) {
  const uri = uriInput instanceof URL ? uriInput : new URL(String(uriInput));
  const key = CdnSignKeys[uri.host];
  if (!key) return uriInput instanceof URL ? uriInput.href : String(uriInput);

  const baseMs = now === undefined ? Date.now() : now instanceof Date ? now.getTime() : Number(now);
  const expires = Math.floor((baseMs + SignLifetimeMs) / 1000).toString(16);
  // path 不含 origin，也不含 query（契约 3.6）
  const pathPart = uri.href.split('?')[0].substring(uri.origin.length);
  const hash = md5Hex(`${key}${pathPart}${expires}`);
  const query = `key1=${hash}&key2=${expires}` + (uri.search ? `&${uri.search.substring(1)}` : '');

  const signed = new URL(uri.href);
  signed.search = query;
  return signed.href;
}

/**
 * MCS 会话客户端。一个实例对应一次登录态。
 * 令牌只存在 this.session 里，进程退出即消失（契约 3.3）。
 */
class McsClient {
  constructor(options = {}) {
    /** @type {URL|null} 服务发现得到的 WebServerUrl */
    this.web = null;
    /** @type {{ id: string, token: string, expiresAt: number }|null} 只驻留内存 */
    this.session = null;
    this.timeoutMs = options.timeoutMs || DefaultTimeoutMs;
  }

  /** 服务发现（契约 3.2）。成功后缓存 WebServerUrl。 */
  async discover(options = {}) {
    const { force = false } = options;
    if (this.web && !force) return this.web;

    const response = await requestBuffer(DiscoveryUrl, { timeoutMs: this.timeoutMs });
    if (response.statusCode !== 200) {
      throw new McsError('获取游戏服务地址失败。', 'MCS_HTTP');
    }

    let payload;
    try {
      payload = JSON.parse(response.body.toString('utf8').replace(/^\uFEFF/, ''));
    } catch (error) {
      const wrapped = new McsError('获取游戏服务地址失败。', 'MCS_INVALID_RESPONSE');
      wrapped.cause = error;
      throw wrapped;
    }

    let webUrl;
    try {
      webUrl = new URL(String(payload && payload.WebServerUrl));
    } catch (error) {
      const wrapped = new McsError('游戏服务地址无效。', 'MCS_INVALID_RESPONSE');
      wrapped.cause = error;
      throw wrapped;
    }

    // 硬校验：必须 HTTPS 且落在网易域名下，否则拒绝（契约 3.2）
    if (webUrl.protocol !== 'https:' || !webUrl.host.endsWith(WebServerHostSuffix)) {
      throw new McsError('游戏服务地址无效。', 'MCS_INVALID_RESPONSE');
    }

    this.web = webUrl;
    return webUrl;
  }

  /**
   * Cookie 换 MCS 游戏令牌（契约 3.3）。
   * 海外通道的凭证在 cookie 里叫 oversea_authcode，需要额外补 ACCOUNT-TOKEN 头。
   */
  async authenticateDeveloper(cookie) {
    this.session = null;
    if (typeof cookie !== 'string' || cookie.length === 0) {
      throw new McsError('请先使用软件现有登录入口登录开发者账号。', 'MCS_NOT_LOGGED_IN');
    }

    const headers = {
      Accept: 'application/json',
      'Content-Type': 'application/json;charset=UTF-8',
      Origin: 'https://mcdev.webapp.163.com',
      Referer: 'https://mcdev.webapp.163.com/',
      Cookie: cookie,
    };
    for (const part of cookie.split(';')) {
      const index = part.indexOf('=');
      if (index > 0 && part.substring(0, index).trim() === 'oversea_authcode') {
        headers['ACCOUNT-TOKEN'] = part.substring(index + 1).trim();
      }
    }

    const response = await requestBuffer(LauncherTokenUrl, {
      method: 'POST',
      headers,
      body: '{}',
      timeoutMs: this.timeoutMs,
    });
    if (response.statusCode !== 200) {
      throw new McsError('开发者登录验证失败，请在设置中重新登录。', 'MCS_AUTH_EXPIRED');
    }

    let payload;
    try {
      payload = JSON.parse(response.body.toString('utf8').replace(/^\uFEFF/, ''));
    } catch (error) {
      const wrapped = new McsError(
        '开发者登录无法取得游戏访问权限，请在设置中重新登录。',
        'MCS_INVALID_RESPONSE'
      );
      wrapped.cause = error;
      throw wrapped;
    }

    const data = payload && typeof payload === 'object' ? payload.data : null;
    const userId =
      data && typeof data === 'object' ? Number.parseInt(String(data.user_id), 10) : Number.NaN;
    const token = data && typeof data === 'object' ? data.token : null;
    const expiredAt = data && typeof data === 'object' ? data.expired_at : null;
    const nowSeconds = Math.floor(Date.now() / 1000);

    const valid =
      payload &&
      payload.status === 'ok' &&
      Number.isInteger(userId) &&
      userId > 0 &&
      typeof token === 'string' &&
      token.length > 0 &&
      Number.isInteger(expiredAt) &&
      expiredAt > nowSeconds;
    if (!valid) {
      throw new McsError(
        '开发者登录无法取得游戏访问权限，请在设置中重新登录。',
        'MCS_AUTH_EXPIRED'
      );
    }

    // 令牌只驻留内存（契约 3.3）
    this.session = { id: String(userId), token, expiresAt: expiredAt };
    return { userId, expiresAt: expiredAt };
  }

  /** 内存令牌是否仍然可用（留 60 秒余量给调用层做续期判断） */
  hasValidSession() {
    if (!this.session) return false;
    return this.session.expiresAt * 1000 > Date.now() + 60000;
  }

  /** 丢弃内存令牌（登出、账号切换、登录失效时调用） */
  clearSession() {
    this.session = null;
  }

  /**
   * 调用游戏服务接口（契约 3.4）。
   * 头只有 content-type / user-id / user-token，**不发 Cookie**。
   */
  async request(resource, data) {
    if (!this.session) {
      throw new McsError('请先登录开发者账号后再请求游戏服务。', 'MCS_NOT_LOGGED_IN');
    }
    if (!this.web) await this.discover();

    const body = JSON.stringify(data === undefined ? {} : data);
    const headers = {
      'content-type': 'application/json',
      'user-id': this.session.id,
      // 参考实现里开发者桥接拿到的令牌是 directToken，直接发送，不做动态令牌摘要
      'user-token': this.session.token,
    };

    const response = await requestBuffer(new URL(resource, this.web), {
      method: 'POST',
      headers,
      body,
      timeoutMs: this.timeoutMs,
    });
    if (response.statusCode !== 200) {
      // 把状态码与响应体片段带出来：只报「HTTP xxx」时完全无法定位，
      // 而这里非 200 通常意味着签名/令牌/路径之一不对，响应体会直接说明。
      const bodyText = response.body ? response.body.toString('utf8').replace(/\s+/g, ' ').trim() : '';
      const snippet = bodyText.length > 240 ? `${bodyText.slice(0, 240)}…` : bodyText;
      const error = new McsError(
        `游戏服务请求失败（HTTP ${response.statusCode}）${snippet ? `：${snippet}` : ''}`,
        'MCS_HTTP'
      );
      error.httpStatus = response.statusCode;
      error.responseBody = snippet;
      throw error;
    }

    let payload;
    try {
      payload = JSON.parse(response.body.toString('utf8').replace(/^\uFEFF/, ''));
    } catch (error) {
      const wrapped = new McsError('游戏服务返回了无法解析的响应。', 'MCS_INVALID_RESPONSE');
      wrapped.cause = error;
      throw wrapped;
    }

    const code = payload && typeof payload === 'object' ? payload.code : undefined;
    if (code === 10 || code === 22) {
      this.session = null; // 登录失效，清令牌并提示重登（契约 3.4）
      throw new McsError('游戏登录已失效，请重新登录。', 'MCS_AUTH_EXPIRED');
    }
    if (code !== 0) {
      const detail = payload && payload.message ? payload.message : '未知错误';
      const error = new McsError(`游戏服务未完成请求（${code}）：${detail}`, 'MCS_SERVICE');
      error.serviceCode = code;
      throw error;
    }

    const entity = payload ? payload.entity : null;
    if (!entity || typeof entity !== 'object') {
      throw new McsError('游戏服务返回了无法解析的响应。', 'MCS_INVALID_RESPONSE');
    }
    return entity;
  }

  /** 拉版本清单（契约 3.4）。entity.setting_value 是字符串，需要二次 JSON.parse。 */
  async catalog() {
    const entity = await this.request(CatalogResource, { setting_name: CatalogSettingName });
    const raw = entity.setting_value;
    if (typeof raw !== 'string') {
      throw new McsError('游戏版本清单格式无效。', 'MCS_INVALID_CATALOG');
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      const wrapped = new McsError('游戏版本清单格式无效。', 'MCS_INVALID_CATALOG');
      wrapped.cause = error;
      throw wrapped;
    }
    return parseCatalog(parsed);
  }
}

module.exports = {
  McsClient,
  McsError,
  parseCatalog,
  signMcsDownload,
  compareGameVersions,
  deriveZipUrl,
  DiscoveryUrl,
  LauncherTokenUrl,
  CatalogResource,
  CatalogSettingName,
  CdnSignKeys,
};
