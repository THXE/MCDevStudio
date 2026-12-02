'use strict';

/**
 * 应用信息通道：`app:*`。
 */

const { ipcMain } = require('electron');

/**
 * 注册应用信息通道。
 * @param {object} deps
 * @param {Function} deps.getVersion 取应用版本
 * @param {Function} deps.getPlatform 取平台
 * @param {Function} deps.isPackaged 是否打包态
 */
function registerAppIpc(deps) {
  const { getVersion, getPlatform, isPackaged } = deps;

  ipcMain.handle('app:info', () => ({
    version: getVersion(),
    electron: process.versions.electron,
    platform: getPlatform(),
    packaged: isPackaged()
  }));
}

module.exports = { registerAppIpc };
