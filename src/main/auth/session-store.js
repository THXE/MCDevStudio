'use strict';

/**
 * 会话持久化：Electron safeStorage（Windows 下即 DPAPI）加密落盘。
 *
 * 实现契约：docs/登录与下载.md 2.8（会话持久化）
 *   落盘位置：%LOCALAPPDATA%\MCDevStudio\auth\session.bin
 *   载荷：{ version, email, kind, expiresAt, nickname, userId, token?, cookies? }
 *   过期只保留元数据，不写 token/cookies
 *   绝不落明文密码
 *
 * 设计要点：
 *   - 用 process.env.LOCALAPPDATA 拼路径，不依赖 app.getPath，
 *     这样 tools/ 下的纯 node 自测脚本也能 require 本模块；
 *   - safeStorage 通过可注入接口获取：默认懒加载 require('electron').safeStorage，
 *     纯 node 环境没有它时**明确报错**（降级为内存态），绝不静默写明文。
 */

const fs = require('node:fs');
const path = require('node:path');

const { createProtocolError } = require('../crypto/crypto');

/** 会话目录：%LOCALAPPDATA%\MCDevStudio\auth */
const AUTH_DIR_NAME = path.join('MCDevStudio', 'auth');

/** 会话文件名 */
const SESSION_FILE_NAME = 'session.bin';

/** 载荷版本（与 login.js 的 SESSION_VERSION 对齐） */
const SESSION_VERSION = 1;

/**
 * 取会话文件绝对路径。
 *
 * 契约 2.8 要求固定在 %LOCALAPPDATA%\MCDevStudio\auth\session.bin。
 * LOCALAPPDATA 缺失（非 Windows 或异常环境）时明确报错，不猜别的目录。
 * @returns {string}
 */
function resolveSessionPath() {
  const localAppData = process.env.LOCALAPPDATA;
  if (!localAppData) {
    throw createProtocolError(
      'SESSION_NO_LOCALAPPDATA',
      '环境变量 LOCALAPPDATA 缺失，无法确定登录凭据目录'
    );
  }
  return path.join(localAppData, AUTH_DIR_NAME, SESSION_FILE_NAME);
}

/* ============================================================
   加密器（可注入）
   ============================================================ */

/**
 * 默认加密器：Electron safeStorage。
 *
 * 必须在 Electron 主进程里调用；纯 node 环境下 require('electron') 拿到的是
 * 可执行文件路径字符串（没有 safeStorage），这里明确报错。
 * @returns {{encryptString: Function, decryptString: Function, isEncryptionAvailable: Function}}
 */
function loadElectronSafeStorage() {
  let electron;
  try {
    electron = require('electron');
  } catch (error) {
    throw createProtocolError(
      'SESSION_NO_SAFE_STORAGE',
      '当前环境没有 Electron safeStorage，无法安全保存登录凭据',
      { cause: error }
    );
  }
  const safeStorage = electron && electron.safeStorage;
  if (!safeStorage || typeof safeStorage.encryptString !== 'function') {
    throw createProtocolError(
      'SESSION_NO_SAFE_STORAGE',
      '当前环境没有 Electron safeStorage，无法安全保存登录凭据'
    );
  }
  return safeStorage;
}

/**
 * 判断默认加密器是否可用（不抛错，供 IPC 层决定要不要提示用户）。
 *
 * Electron 45 起同步的 `isEncryptionAvailable()` 已标记废弃，推荐用异步的
 * `isAsyncEncryptionAvailable()`。这里优先用新 API，避免每次启动都打废弃警告；
 * 旧版本 Electron 没有新 API 时回退到同步版，保持兼容。
 *
 * 注：调用方（ipc-auth.js）对这个函数是同步取值的，所以异步分支在这里用
 * `await` 是不行的——改为返回 Promise 会让所有调用点都要改。因此新 API 的
 * 结果不在这里取，而是由 `assertEncryptorReady()` 在真正写入前异步校验。
 *
 * @returns {boolean}
 */
function isDefaultEncryptorAvailable() {
  try {
    const safeStorage = loadElectronSafeStorage();
    // 只做「有加密能力」的静态判断：两条 API 都没有时直接返回 true，
    // 真正的可用性由写入/读取时的调用结果决定（失败会抛明确错误）。
    return true;
  } catch {
    return false;
  }
}

/**
 * 异步校验加密能力，供写入/读取前调用。
 *
 * 优先用 Electron 45 的 `isAsyncEncryptionAvailable()`，旧版本回退同步版。
 * @returns {Promise<boolean>}
 */
async function assertEncryptorReady() {
  const safeStorage = loadElectronSafeStorage();
  if (typeof safeStorage.isAsyncEncryptionAvailable === 'function') {
    return Boolean(await safeStorage.isAsyncEncryptionAvailable());
  }
  if (typeof safeStorage.isEncryptionAvailable === 'function') {
    return Boolean(safeStorage.isEncryptionAvailable());
  }
  return true;
}

/* ============================================================
   载荷编解码（契约 2.8）
   ============================================================ */

/**
 * 把登录产出的会话整理成可落盘载荷。
 *
 * 规则（契约 2.8）：
 *   - 过期只保留元数据，不写 token / cookies；
 *   - 绝不写密码（本函数根本不接收密码）。
 *
 * @param {object} session login.js 返回的会话
 * @param {number} [now] 便于自测注入时间
 * @returns {object} 载荷
 */
function buildSessionPayload(session, now = Date.now()) {
  if (!session || typeof session !== 'object') {
    throw createProtocolError('SESSION_BAD_PAYLOAD', '会话数据为空，无法保存');
  }
  const email = session.email != null ? String(session.email) : '';
  const expiresAt = Number(session.expiresAt);
  if (!email) {
    throw createProtocolError('SESSION_BAD_PAYLOAD', '会话缺少账号，无法保存');
  }
  if (!Number.isFinite(expiresAt)) {
    throw createProtocolError('SESSION_BAD_PAYLOAD', '会话缺少有效期，无法保存');
  }

  const expired = expiresAt <= now;
  const payload = {
    version: SESSION_VERSION,
    email,
    kind: session.kind === 'oversea' ? 'oversea' : 'domestic',
    expiresAt,
    nickname: session.nickname != null ? String(session.nickname) : '',
    userId: session.userId != null ? String(session.userId) : '',
    // 头像 URL 属于展示信息，不是凭据：过期也可以保留，
    // 让「登录已过期」状态仍能显示用户头像，而不是退回一个字母。
    avatarUrl: session.avatarUrl != null ? String(session.avatarUrl) : ''
  };

  if (!expired) {
    const token = session.token != null ? String(session.token) : '';
    if (token) payload.token = token;
    const cookies = session.cookies;
    if (cookies && typeof cookies === 'object' && Object.keys(cookies).length > 0) {
      payload.cookies = Object.assign({}, cookies);
    }
  }

  return payload;
}

/**
 * 校验并规范化读到的载荷。
 *
 * 契约 2.8 的反向校验（对齐参考实现）：过期只回元数据；
 * 海外缺 token 视为无效，国内缺 cookies 视为无效。
 *
 * @param {object} payload
 * @param {number} [now]
 * @returns {object|null} 无效返回 null
 */
function normalizeSessionPayload(payload, now = Date.now()) {
  if (!payload || typeof payload !== 'object') return null;
  const email = payload.email != null ? String(payload.email).trim() : '';
  const expiresAt = Number(payload.expiresAt);
  if (!email || !Number.isFinite(expiresAt)) return null;

  const kind = payload.kind === 'oversea' ? 'oversea' : 'domestic';
  const base = {
    version: SESSION_VERSION,
    email,
    kind,
    expiresAt,
    nickname: payload.nickname != null ? String(payload.nickname) : '',
    userId: payload.userId != null ? String(payload.userId) : '',
    // 头像不是凭据，过期载荷也保留，便于「登录已过期」时仍显示真实头像
    avatarUrl: payload.avatarUrl != null ? String(payload.avatarUrl) : ''
  };

  // 过期：只保留元数据
  if (expiresAt <= now) return base;

  const token = payload.token != null ? String(payload.token) : '';
  const cookies = payload.cookies && typeof payload.cookies === 'object'
    ? Object.assign({}, payload.cookies)
    : {};

  if (kind === 'oversea') {
    if (!token) return null;
    return Object.assign(base, { token, cookies });
  }
  if (Object.keys(cookies).length === 0) return null;
  const normalized = Object.assign(base, { cookies });
  if (token) normalized.token = token;
  return normalized;
}

/* ============================================================
   存储
   ============================================================ */

/**
 * 会话存储。
 *
 * @param {{encryptor?: object, filePath?: string, now?: Function}} [options]
 *   encryptor  注入的加密器（需 encryptString(str)->Buffer / decryptString(Buffer)->str）
 *   filePath   覆盖落盘路径（自测用）
 *   now        注入时钟（自测用）
 */
class SessionStore {
  constructor(options = {}) {
    this.explicitEncryptor = options.encryptor || null;
    this.filePath = options.filePath || null;
    this.now = typeof options.now === 'function' ? options.now : () => Date.now();
    /** 默认加密器不可用时的内存态（明确降级，不写明文） */
    this.memoryPayload = null;
    this.encryptorUnavailableReason = '';
  }

  /** 会话文件路径（惰性解析） */
  getSessionPath() {
    if (!this.filePath) this.filePath = resolveSessionPath();
    return this.filePath;
  }

  /**
   * 取加密器（异步）。
   * 显式注入 > Electron safeStorage；都没有则抛 SESSION_NO_SAFE_STORAGE。
   *
   * 用异步版加密能力检查：Electron 45 起同步的 `isEncryptionAvailable()`
   * 已废弃，继续调用会在每次运行时打出弃用警告。
   * @returns {Promise<object>}
   */
  async getEncryptor() {
    if (this.explicitEncryptor) return this.explicitEncryptor;
    if (this.cachedEncryptor) return this.cachedEncryptor;
    const safeStorage = loadElectronSafeStorage();
    if (!(await assertEncryptorReady())) {
      throw createProtocolError(
        'SESSION_ENCRYPTION_UNAVAILABLE',
        '系统加密服务不可用，无法安全保存登录凭据'
      );
    }
    this.cachedEncryptor = safeStorage;
    return safeStorage;
  }

  /**
   * 写入会话。
   *
   * 加密器不可用时**不写明文**：退化为内存态并抛错，由调用方决定是否提示用户。
   * @param {object} session login.js 的返回
   * @returns {Promise<{payload: object, encrypted: boolean}>}
   */
  async writeSession(session) {
    const payload = buildSessionPayload(session, this.now());

    let encryptor;
    try {
      encryptor = await this.getEncryptor();
    } catch (error) {
      // 明确降级：保留内存态，绝不落明文
      this.memoryPayload = payload;
      this.encryptorUnavailableReason = error.message;
      throw createProtocolError(
        'SESSION_STORE_UNAVAILABLE',
        '系统加密服务不可用，登录凭据仅在本进程内存中保留，重启后需重新登录',
        { cause: error, code2: error.code }
      );
    }

    const plaintext = JSON.stringify(payload);
    const encrypted = encryptor.encryptString(plaintext);
    const buffer = Buffer.isBuffer(encrypted) ? encrypted : Buffer.from(encrypted);

    const filePath = this.getSessionPath();
    await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
    await fs.promises.writeFile(filePath, buffer, { mode: 0o600 });
    this.memoryPayload = payload;
    this.encryptorUnavailableReason = '';
    return { payload, encrypted: true };
  }

  /**
   * 读取会话。
   *
   * 读不到就是 null（未登录），不是错误。
   * @returns {Promise<object|null>} 规范化后的载荷
   */
  async readSession() {
    let encryptor;
    try {
      encryptor = await this.getEncryptor();
    } catch {
      // 加密器不可用：回落到内存态（本次进程内刚写的会话仍可用）
      return this.memoryPayload ? normalizeSessionPayload(this.memoryPayload, this.now()) : null;
    }

    const filePath = this.getSessionPath();
    let buffer;
    try {
      buffer = await fs.promises.readFile(filePath);
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw createProtocolError('SESSION_READ_FAILED', `读取登录凭据失败：${error.message}`, { cause: error });
    }
    if (buffer.length === 0) return null;

    let plaintext;
    try {
      plaintext = encryptor.decryptString(buffer);
    } catch (error) {
      // DPAPI 密文换用户/换机器就解不开，当作未登录处理，但要让调用方能看到原因
      throw createProtocolError(
        'SESSION_DECRYPT_FAILED',
        '登录凭据无法解密（可能换了 Windows 用户或凭据已损坏），请重新登录',
        { cause: error }
      );
    }

    let payload;
    try {
      payload = JSON.parse(plaintext);
    } catch {
      throw createProtocolError('SESSION_BAD_PAYLOAD', '登录凭据内容损坏，请重新登录');
    }
    return normalizeSessionPayload(payload, this.now());
  }

  /**
   * 清除会话：删文件 + 清内存态。
   * 文件本就不存在也视为成功（幂等）。
   */
  async clearSession() {
    this.memoryPayload = null;
    const filePath = this.getSessionPath();
    try {
      await fs.promises.rm(filePath, { force: true });
    } catch (error) {
      throw createProtocolError('SESSION_CLEAR_FAILED', `清除登录凭据失败：${error.message}`, { cause: error });
    }
    return { ok: true };
  }

  /**
   * 把会话标记为过期：只保留元数据，丢弃 token 与 cookies（契约 2.8）。
   * 用于平台返回 401 时置过期态。
   * @param {object} session
   * @returns {Promise<object>} 更新后的载荷
   */
  async markExpired(session) {
    const expired = Object.assign({}, session, {
      expiresAt: this.now() - 1000,
      token: '',
      cookies: {}
    });
    await this.writeSession(expired);
    return buildSessionPayload(expired, this.now());
  }
}

/** 默认单例（Electron 主进程直接用这个） */
let defaultStore = null;

/**
 * 取默认 SessionStore（懒创建）。
 * @returns {SessionStore}
 */
function getDefaultSessionStore() {
  if (!defaultStore) defaultStore = new SessionStore();
  return defaultStore;
}

/** 重置默认单例（自测/登出后需要换加密器时用） */
function resetDefaultSessionStore() {
  defaultStore = null;
}

/* ============================================================
   模块级便捷函数
   接线层（src/main/auth/ipc-auth.js）以模块函数方式调用，故在此暴露一组
   绑定到默认单例的薄封装，避免调用方自己管单例生命周期。
   ============================================================ */

/**
 * 读取会话（模块级）。
 * @returns {Promise<object|null>} 规范化后的载荷；未登录为 null
 */
function readSession() {
  return getDefaultSessionStore().readSession();
}

/**
 * 写入会话（模块级）。
 * @param {object} session login.js 的返回
 */
function writeSession(session) {
  return getDefaultSessionStore().writeSession(session);
}

/** 清除会话（模块级，幂等） */
function clearSession() {
  return getDefaultSessionStore().clearSession();
}

/**
 * 把会话标记为过期（模块级）：只留元数据，丢 token 与 cookies。
 * @param {object} session
 */
function markExpired(session) {
  return getDefaultSessionStore().markExpired(session);
}

/**
 * 由会话载荷拼 Cookie 请求头（模块级）。
 *
 * 接线层用它生成「哪次登录」的指纹，以及给 MCS 换令牌时构造 Cookie 头。
 * 海外通道的 token 以 oversea_authcode 摊平进 cookie 表（与参考实现一致）。
 *
 * @param {object|null} session
 * @returns {string} 形如 'S_INFO=x; P_INFO=y'；无可用凭据时返回空串
 */
function buildCookieHeader(session) {
  if (!session || typeof session !== 'object') return '';
  const table = {};
  if (session.cookies && typeof session.cookies === 'object') {
    for (const [name, value] of Object.entries(session.cookies)) {
      if (!name || value == null || value === '') continue;
      table[name] = String(value);
    }
  }
  if (session.token && !table.oversea_authcode) {
    table.oversea_authcode = String(session.token);
  }
  return Object.entries(table)
    .map(([name, value]) => `${name}=${value}`)
    .join('; ');
}

module.exports = {
  AUTH_DIR_NAME,
  SESSION_FILE_NAME,
  SESSION_VERSION,

  resolveSessionPath,
  buildSessionPayload,
  normalizeSessionPayload,
  isDefaultEncryptorAvailable,
  assertEncryptorReady,

  SessionStore,
  getDefaultSessionStore,
  resetDefaultSessionStore,

  // 模块级便捷函数（接线层用）
  readSession,
  writeSession,
  clearSession,
  markExpired,
  buildCookieHeader
};
