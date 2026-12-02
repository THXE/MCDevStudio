'use strict';

/**
 * 图标通道：`icons:load`。
 *
 * 图标是 `src/renderer/icons/*.svg` 下的独立文件，主窗口与日志窗**共用同一批**。
 * 之所以由主进程读：渲染进程加载的是 `file://` 页面，`fetch` 本地文件会被
 * CORS 挡住；主进程是 Node 环境，直接读盘即可（打包态走 asar，Electron 的
 * fs 支持读 asar 内部）。
 *
 * 一次调用返回全部图标，避免 41 次往返。总量约 6KB，代价可忽略。
 */

const fs = require('node:fs');
const path = require('node:path');
const { ipcMain } = require('electron');

/**
 * 读取目录下全部 svg。
 *
 * @param {string} dir 图标目录绝对路径
 * @returns {Record<string, string>} 文件名（不含扩展名）→ svg 源码
 */
function readIcons(dir) {
  const icons = {};
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    if (!entry.name.toLowerCase().endsWith('.svg')) continue;
    const name = entry.name.slice(0, -'.svg'.length);
    icons[name] = fs.readFileSync(path.join(dir, entry.name), 'utf8');
  }
  return icons;
}

/**
 * 读取并缓存。
 *
 * 图标在运行期不变（改文件需重启），缓存让第二个窗口（日志窗）打开时
 * 省一次磁盘遍历。
 */
let cachedIcons = null;

function loadIcons(dir) {
  if (cachedIcons) return cachedIcons;
  cachedIcons = readIcons(dir);
  return cachedIcons;
}

/**
 * 注册图标通道。
 * @param {object} deps
 * @param {string} deps.root 应用根目录（开发态是仓库根，打包态是 asar 内根）
 */
function registerIconsIpc(deps) {
  const dir = path.join(deps.root, 'src', 'renderer', 'icons');

  ipcMain.handle('icons:load', () => loadIcons(dir));
}

module.exports = { registerIconsIpc, readIcons };
