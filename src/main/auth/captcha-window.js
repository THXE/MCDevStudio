'use strict';

/**
 * 447 风控：内嵌验证窗口。
 *
 * 窗口只承载本机回环页（见 captcha.js），页面里只有 captchaId。
 * 窗口侧防护对照 docs/登录与下载.md 2.7 节与参考实现
 * .temp/mcdev_income/lib/services/login_captcha_window.dart：
 * - 独立且非持久的 session 分区，关闭即销毁（clearStorageData 兜底）；
 * - 拒绝全部权限申请与新窗口；
 * - 导航白名单：主框架只允许初始回环页与验证码官方域名，其余 preventDefault；
 * - 成功先置 finished 再关窗，避免 'closed' 把成功误判成取消。
 */

const { BrowserWindow, session } = require('electron');
const crypto = require('node:crypto');

const { startCaptchaServer } = require('./captcha');

/** 验证码官方资源域名白名单（主框架导航用；子框架另按 https 放行） */
const CaptchaAssetHosts = ['126.net', '163.com'];

/** 当前活动的验证窗口，供 closeCaptchaWindow() 取消用 */
let activeWindow = null;

/** 主机名是否属于验证码官方域名（含子域） */
function isCaptchaAssetHost(hostname) {
  return CaptchaAssetHosts.some(
    (root) => hostname === root || hostname.endsWith(`.${root}`)
  );
}

/**
 * 主框架导航白名单：
 * 只允许停在最初的回环页，或跳转到验证码官方域名下的 https 页面。
 */
function isAllowedMainFrameNavigation(target, initialUrl) {
  if (typeof target !== 'string' || target === '') return false;
  if (target === initialUrl) return true;
  if (target === 'about:blank') return true;

  let url;
  try {
    url = new URL(target);
  } catch {
    return false;
  }
  return url.protocol === 'https:' && isCaptchaAssetHost(url.hostname);
}

/** 子框架：验证码 SDK 会在 https 源里开 iframe，只放行 https 与空白页 */
function isAllowedSubFrameNavigation(target) {
  if (typeof target !== 'string' || target === '') return false;
  if (target === 'about:blank') return true;
  try {
    return new URL(target).protocol === 'https:';
  } catch {
    return false;
  }
}

/** 把关闭窗口等"结果已完成"的收尾统一成可调用函数 */
function destroyWindow(win) {
  if (!win || win.isDestroyed()) return;
  // destroy 不触发页面 beforeunload，窗口已经出结果，不需要挽留
  win.destroy();
}

/**
 * 打开验证窗口并等待结果。
 *
 * @param {object} options
 * @param {string} options.captchaId 网易返回的验证码配置 ID（页面里唯一的数据）
 * @param {number} [options.timeoutMs] 总超时，默认 3 分钟
 * @param {BrowserWindow} [options.parent] 主窗口，作为模态父窗口
 * @returns {Promise<{ validate: string } | { cancelled: true }>}
 *   成功返回 { validate }；用户关窗取消返回 { cancelled: true }；
 *   超时或页面加载失败以 Error 拒绝。
 */
async function startCaptcha({ captchaId, timeoutMs, parent = null } = {}) {
  // 同一时刻只允许一个验证窗口：旧窗口按取消收尾
  closeCaptchaWindow();

  const server = await startCaptchaServer({ captchaId, timeoutMs });
  const partition = `captcha-${crypto.randomBytes(8).toString('hex')}`;
  const captchaSession = session.fromPartition(partition, { cache: false });

  // 拒绝全部权限申请：验证码不需要摄像头/麦克风/通知等任何能力
  captchaSession.setPermissionRequestHandler((_webContents, _permission, callback) => {
    callback(false);
  });
  captchaSession.setPermissionCheckHandler(() => false);

  const hasParent = Boolean(parent && !parent.isDestroyed());

  let win = null;
  let finished = false; // 结果已确定，'closed' 不再按用户取消处理
  let settle = null;
  const outcome = new Promise((resolve) => {
    settle = (value) => {
      if (finished) return;
      finished = true;
      resolve(value);
    };
  });

  try {
    win = new BrowserWindow({
      width: 480,
      height: 620,
      minWidth: 400,
      minHeight: 520,
      parent: hasParent ? parent : undefined,
      modal: hasParent,
      frame: true,
      show: false,
      resizable: true,
      minimizable: false,
      maximizable: false,
      title: '网易安全验证',
      backgroundColor: '#f4f5f7',
      autoHideMenuBar: true,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        devTools: false,
        webviewTag: false,
        spellcheck: false,
        partition
      }
    });
    activeWindow = win;

    if (process.platform !== 'darwin') win.setMenuBarVisibility(false);

    // 拒绝新窗口：验证码 SDK 不允许弹任何东西
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-attach-webview', (event) => event.preventDefault());

    // 导航白名单。will-navigate 覆盖主框架，will-frame-navigate 覆盖子框架
    win.webContents.on('will-navigate', (event, url) => {
      if (!isAllowedMainFrameNavigation(url, server.url)) event.preventDefault();
    });
    win.webContents.on('will-frame-navigate', (details) => {
      const allowed = details.isMainFrame
        ? isAllowedMainFrameNavigation(details.url, server.url)
        : isAllowedSubFrameNavigation(details.url);
      if (!allowed) details.preventDefault();
    });

    win.once('ready-to-show', () => {
      if (win.isDestroyed()) return;
      win.show();
      win.focus();
    });

    // 用户关窗 = 取消；若已出结果（finished）则不再改判
    win.on('closed', () => {
      if (activeWindow === win) activeWindow = null;
      if (!finished) settle({ kind: 'cancelled' });
    });

    // 主框架加载失败要给出可定位的错误，而不是让用户对着空白窗口等 3 分钟。
    // 窗口里只有回环页这一个主框架文档，所以不做 URL 比对（Chromium 会规范化地址）。
    win.webContents.on('did-fail-load', (_event, errorCode, errorDescription, _validatedUrl, isMainFrame) => {
      if (!isMainFrame) return;
      if (errorCode === -3) return; // 主动中止（关窗/取消）不算加载失败
      settle({
        kind: 'error',
        error: new Error(`安全验证页面加载失败（${errorDescription || errorCode}），请检查网络后重试`)
      });
    });

    // 取消/超时时窗口会被提前销毁，此时 loadURL 必然被中止；
    // 这类拒绝由 did-fail-load 与结果分支处理，这里只吞掉放弃加载的 promise
    win.loadURL(server.url).catch(() => {});

    // 回环服务出结果（validate / 取消 / 超时 / 加载失败）后，或窗口被关闭后结束
    server.waitForResult().then(
      (result) => {
        if (result && typeof result.validate === 'string') {
          settle({ kind: 'validate', validate: result.validate });
        } else {
          settle({ kind: 'cancelled' });
        }
      },
      (error) => settle({ kind: 'error', error })
    );

    const result = await outcome;

    if (result.kind === 'validate') {
      // 先置 finished 再关窗（settle 已置位），'closed' 不会把成功当成取消
      destroyWindow(win);
      return { validate: result.validate };
    }
    if (result.kind === 'cancelled') {
      destroyWindow(win);
      return { cancelled: true };
    }
    throw result.error;
  } finally {
    finished = true;
    destroyWindow(win);
    if (activeWindow === win) activeWindow = null;

    // 回环服务必须先关，避免关窗后仍有人往端口打请求
    try {
      await server.close();
    } catch {
      /* 服务已关闭 */
    }

    // 临时分区清理：窗口已销毁，这里清掉可能残留的存储与缓存
    try {
      await captchaSession.clearStorageData();
    } catch {
      /* 会话已释放，无可清理数据 */
    }
    try {
      await captchaSession.clearCache();
    } catch {
      /* 同上 */
    }
  }
}

/**
 * 关闭当前验证窗口（IPC 的 auth:cancelChallenge）。
 * 走 win.close() 让 'closed' 触发取消语义，等待方自然收敛。
 */
function closeCaptchaWindow() {
  const win = activeWindow;
  if (!win || win.isDestroyed()) return false;
  win.close();
  return true;
}

module.exports = {
  startCaptcha,
  closeCaptchaWindow,
  isAllowedMainFrameNavigation,
  isAllowedSubFrameNavigation
};
