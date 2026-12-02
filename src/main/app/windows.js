'use strict';

/**
 * 窗口创建与生命周期。
 *
 * 主窗口与日志子窗口都是独立顶层窗口：
 *   - 主窗口：无边框，承载全部业务页面
 *   - 日志窗：独立顶层（**不能**设 parent），随测试会话存活
 *
 * 为什么日志窗不能设 parent：有父窗口时，Windows 会在父窗口最小化时
 * 把子窗口一起隐藏，与「日志窗要单独显示」的诉求直接冲突。
 */

const path = require('node:path');
const { BrowserWindow, shell } = require('electron');

const { applyNativeAppearance } = require('./appearance');

/** 仓库根 / 渲染层目录 */
const ROOT = path.resolve(__dirname, '..', '..', '..');
const RENDERER = path.join(ROOT, 'src', 'renderer');

/** 应用图标。多尺度 ICO 由 tools/build/build-icons.py 生成 */
const APP_ICON = path.join(ROOT, 'assets', 'icon.ico');

let mainWindow = null;
let logWindow = null;

/**
 * 收紧窗口的导航能力。
 *
 * 渲染层只应加载本地文件；外部链接一律交给系统浏览器，
 * 窗口内不允许跳转（防止被诱导加载远程页面）。
 * @param {import('electron').WebContents} contents
 */
function harden(contents) {
  contents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  contents.on('will-navigate', (event, url) => {
    if (!url.startsWith('file://')) event.preventDefault();
  });
}

/**
 * 把窗口的最大化状态回传给渲染层（标题栏按钮据此切换图标）。
 * @param {import('electron').BrowserWindow} win
 */
function attachWindowState(win) {
  const relay = () => {
    if (win.isDestroyed()) return;
    win.webContents.send('win:state', { maximized: win.isMaximized() });
  };
  win.on('maximize', relay);
  win.on('unmaximize', relay);
}

/**
 * 创建主窗口。
 * @returns {import('electron').BrowserWindow}
 */
function createMainWindow() {
  const win = new BrowserWindow({
    width: 1320,
    height: 860,
    minWidth: 1040,
    minHeight: 680,
    show: false,
    frame: false,
    backgroundColor: '#f0eeea',
    title: 'MCDevStudio',
    icon: APP_ICON,
    webPreferences: {
      preload: path.join(ROOT, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false
    }
  });

  harden(win.webContents);
  attachWindowState(win);
  applyNativeAppearance(win);
  // 菜单栏保持隐藏，但加速键仍由应用菜单提供
  if (process.platform !== 'darwin') win.setMenuBarVisibility(false);
  win.loadFile(path.join(RENDERER, 'index.html'));
  win.once('ready-to-show', () => win.show());
  win.on('closed', () => {
    mainWindow = null;
    // 日志窗是独立顶层窗口，不再随主窗口最小化而隐藏；
    // 但主窗口关闭即意味着应用要退出，日志窗单独留着没有意义，
    // 显式关掉它，让 window-all-closed 正常触发。
    if (logWindow && !logWindow.isDestroyed()) logWindow.close();
  });

  return win;
}

/**
 * 创建（或聚焦）测试日志窗口。
 *
 * @param {{ followSession?: boolean }} [options]
 *   followSession —— 该窗口是否跟随测试会话存活：由「启动测试」自动打开时为
 *   true，游戏退出后自动关闭；截图自动化等场景为 false，窗口保持不动。
 * @param {{ onSessionEnd?: Function }} [hooks] 会话结束回调（用于关闭窗口）
 * @returns {import('electron').BrowserWindow}
 */
function createLogWindow({ followSession = false } = {}, hooks = {}) {
  if (logWindow && !logWindow.isDestroyed()) {
    if (logWindow.isMinimized()) logWindow.restore();
    logWindow.focus();
    return logWindow;
  }

  const win = new BrowserWindow({
    width: 980,
    height: 640,
    minWidth: 640,
    minHeight: 380,
    show: false,
    frame: false,
    backgroundColor: '#f0eeea',
    title: '测试日志',
    icon: APP_ICON,
    webPreferences: {
      preload: path.join(ROOT, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
      // 日志窗是独立顶层窗口，必须能脱离主窗口单独存活：
      // 主窗口最小化时它仍在跑 500ms 日志轮询，被遮挡或最小化后
      // Chromium 默认把定时器降到约 1 分钟一次，日志会直接断流。
      backgroundThrottling: false
    }
  });

  harden(win.webContents);
  attachWindowState(win);
  applyNativeAppearance(win);
  if (process.platform !== 'darwin') win.setMenuBarVisibility(false);
  win.loadFile(path.join(RENDERER, 'log', 'index.html'));
  win.once('ready-to-show', () => win.show());
  win.on('closed', () => {
    logWindow = null;
    if (typeof hooks.onLogWindowClosed === 'function') hooks.onLogWindowClosed();
  });

  logWindow = win;
  if (followSession && typeof hooks.onFollowSession === 'function') {
    hooks.onFollowSession();
  }
  return win;
}

module.exports = {
  ROOT,
  RENDERER,
  APP_ICON,
  harden,
  attachWindowState,
  createMainWindow,
  createLogWindow,
  getMainWindow: () => mainWindow,
  getLogWindow: () => logWindow,
  setMainWindow: (win) => {
    mainWindow = win;
  },
  setLogWindow: (win) => {
    logWindow = win;
  },
  isLogWindowAlive: () => Boolean(logWindow && !logWindow.isDestroyed())
};
