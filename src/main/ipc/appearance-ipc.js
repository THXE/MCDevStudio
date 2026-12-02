'use strict';

/**
 * 外观通道：`appearance:*`。
 *
 * 主题与动效偏好以主进程为准：
 *   - `appearance:get` —— 渲染层启动时读一次初值（避免先亮后暗的闪烁）
 *   - `appearance:set` —— 任一窗口切换后，以它为准并向全部窗口广播
 *
 * 为未来主题功能铺路：本模块只负责「同步外观状态」，
 * 「有哪些外观」由 `app/appearance.js` 决定，两者职责分开。
 */

const { ipcMain } = require('electron');

const { appearancePayload, setAppearance } = require('../app/appearance');

function registerAppearanceIpc() {
  // 外观：新建窗口加载后主动拉取一次，保证与主窗口一致
  ipcMain.handle('appearance:get', () => appearancePayload());

  // 外观：任一窗口切换后，以它为准并向全部窗口广播
  ipcMain.handle('appearance:set', (_event, payload) => setAppearance(payload));
}

module.exports = { registerAppearanceIpc };
