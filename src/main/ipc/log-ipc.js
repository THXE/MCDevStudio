'use strict';

/**
 * 日志窗通道：`log:*`。
 */

const { ipcMain } = require('electron');

/**
 * 注册日志窗通道。
 *
 * @param {object} deps
 * @param {Function} deps.createLogWindow 创建日志窗
 * @param {Function} deps.getLogWindow 取当前日志窗
 * @param {Function} deps.isFollowingSession 日志窗是否跟随测试会话
 */
function registerLogIpc(deps) {
  const { createLogWindow, getLogWindow, isFollowingSession } = deps;

  ipcMain.on('log:open', (_event, options) => {
    createLogWindow({ followSession: Boolean(options && options.followSession) });
  });

  // 日志窗据此判断「自己会不会被自动关掉」，决定退出提示的措辞
  ipcMain.handle('log:follows-session', () => isFollowingSession());

  ipcMain.on('log:close', () => {
    const win = getLogWindow();
    if (win && !win.isDestroyed()) win.close();
  });
}

module.exports = { registerLogIpc };
