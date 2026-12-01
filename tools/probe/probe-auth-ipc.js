'use strict';

/**
 * 登录与下载 IPC 接线探针。
 *
 * 目的：在不依赖真实账号的前提下，确认
 *   1. preload 正确暴露了 auth / download 命名空间
 *   2. 主进程通道已注册、可被调用
 *   3. 未登录时的错误语义正确（明确报「请先登录」，而不是静默成功或崩溃）
 *   4. 登录态推送通道（auth:changed）能连通
 *
 * 用法：
 *   node node_modules\electron\cli.js . --eval=auth --eval-file=tools/probe/probe-auth-ipc.js
 */

(async () => {
  const result = {};

  result.preload = {
    hasMcdev: typeof window.mcdev === 'object',
    authKeys: window.mcdev && window.mcdev.auth ? Object.keys(window.mcdev.auth) : [],
    downloadKeys: window.mcdev && window.mcdev.download
      ? Object.keys(window.mcdev.download)
      : []
  };

  // ── 1. 初始登录态 ──
  try {
    result.status = await window.mcdev.auth.status();
  } catch (error) {
    result.statusError = error.message;
  }

  // ── 2. 订阅推送（只验证能挂上，不验证业务） ──
  let pushReceived = null;
  const off = window.mcdev.auth.onChanged((payload) => {
    pushReceived = payload;
  });
  result.subscribe = { attached: typeof off === 'function' };
  if (typeof off === 'function') off();

  // ── 3. 未登录拉清单必须明确报错 ──
  try {
    result.listWhileAnonymous = await window.mcdev.download.list({});
  } catch (error) {
    result.listWhileAnonymous = { rejected: true, message: error.message };
  }

  // ── 4. 未登录开始下载必须明确报错 ──
  try {
    result.startWhileAnonymous = await window.mcdev.download.start({
      version: '0.0.0.0',
      root: 'C:\\nonexistent'
    });
  } catch (error) {
    result.startWhileAnonymous = { rejected: true, message: error.message };
  }

  // ── 5. 空账号提交必须被拦下 ──
  try {
    result.emptyLogin = await window.mcdev.auth.login({ email: '', password: '' });
  } catch (error) {
    result.emptyLogin = { rejected: true, message: error.message };
  }

  // ── 6. 退出登录应幂等 ──
  try {
    result.logout = await window.mcdev.auth.logout();
  } catch (error) {
    result.logoutError = error.message;
  }

  return result;
})();
