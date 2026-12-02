'use strict';

/**
 * 配色方案通道：`theme:*`。
 *
 * 配色文件由用户自己放进 `%LOCALAPPDATA%\MCDevStudio\themes\`，
 * 主进程只做两件事：
 *   1. 列出该目录下的方案（`theme.list`）
 *   2. 按 id 取单个方案的令牌覆盖表（`theme.get`）
 *
 * 读取路径**不由渲染层传入**——渲染层只能传 id，路径由内核按 id 拼，
 * 避免渲染层借此让主进程读任意 .json 文件。
 */

const { ipcMain, shell } = require('electron');

/**
 * 注册配色方案通道。
 * @param {object} deps
 * @param {import('../core/core-client').CoreClient} deps.core
 */
function registerThemeIpc(deps) {
  const { core } = deps;

  // 列出用户配色方案 + 方案目录路径
  ipcMain.handle('theme:list', async () => {
    const result = await core.invoke('theme.list', {});
    return result || { dir: '', schemes: [] };
  });

  // 按 id 取单个方案
  ipcMain.handle('theme:get', async (_event, payload = {}) => {
    const id = typeof payload.id === 'string' ? payload.id : '';
    if (!id) throw new Error('缺少配色方案 id');
    return core.invoke('theme.get', { id });
  });

  // 打开配色方案目录：用户要往里放 .json 文件
  ipcMain.handle('theme:openDir', async (_event, payload = {}) => {
    const dir = typeof payload.dir === 'string' ? payload.dir : '';
    if (!dir) throw new Error('缺少配色方案目录路径');
    const error = await shell.openPath(dir);
    return error === '';
  });
}

module.exports = { registerThemeIpc };
