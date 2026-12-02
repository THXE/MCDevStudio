'use strict';

/**
 * 窗口控制通道：`win:*`。
 *
 * 标题栏是自绘的（无边框窗口），最小化/最大化/关闭三个按钮由渲染层发起，
 * 由主进程操作真实窗口。
 */

const { BrowserWindow, ipcMain } = require('electron');

/**
 * 注册窗口控制通道。
 *
 * 所有 handler 都从 `event.sender` 反查窗口，
 * 因此渲染进程无法操作不属于自己的窗口。
 */
function registerWindowIpc() {
  ipcMain.on('win:minimize', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win) win.minimize();
  });

  ipcMain.on('win:toggle-maximize', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win) return;
    if (win.isMaximized()) win.unmaximize();
    else win.maximize();
  });

  ipcMain.on('win:close', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win) win.close();
  });

  ipcMain.handle('win:is-maximized', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    return win ? win.isMaximized() : false;
  });
}

module.exports = { registerWindowIpc };
