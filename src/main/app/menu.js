'use strict';

/**
 * 应用菜单。
 *
 * 菜单栏本身在 Windows/Linux 上隐藏，但菜单项的**加速键**依然生效——
 * 这是桌面应用的常见做法：界面自绘标题栏，但 Ctrl+C / Ctrl+V 等系统级
 * 快捷键仍由应用菜单提供。
 */

const { BrowserWindow, Menu } = require('electron');

/**
 * 安装隐藏菜单。
 * @returns {import('electron').Menu}
 */
function installHiddenMenu() {
  const template = [
    {
      label: '视图',
      submenu: [
        { role: 'reload' },
        { role: 'forceReload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' }
      ]
    },
    {
      label: '编辑',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' }
      ]
    }
  ];

  const menu = Menu.buildFromTemplate(template);
  Menu.setApplicationMenu(menu);

  // 关键：在 Windows/Linux 上把菜单栏本身藏起来，窗口外观保持不变，
  // 但菜单项的加速键依然生效。
  if (process.platform !== 'darwin') {
    BrowserWindow.getAllWindows().forEach((win) => {
      if (!win.isDestroyed()) win.setMenuBarVisibility(false);
    });
  }

  return menu;
}

module.exports = { installHiddenMenu };
