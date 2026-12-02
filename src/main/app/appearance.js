'use strict';

/**
 * 跨窗口外观状态：主题、动效偏好。
 *
 * 为什么独立成模块：
 *   外观是**跨窗口共享**的状态——主窗口切暗色，日志子窗口必须跟着变，
 *   否则会出现「主窗口暗色、日志窗亮色」的割裂。为此状态以主进程为准：
 *   新建窗口在加载前注入初值，切换时广播给所有已存在窗口。
 *
 * 为未来主题功能铺路：
 *   这里只管「当前外观是什么」，不管「有哪些外观」。将来加多套主题
 *   （护眼、高对比、品牌色）时，只需在本模块扩展 `theme` 的取值集合与
 *   切换逻辑，窗口创建、原生背景色、广播链路都不必改。
 *
 * 单一数据源：`appearance` 对象是唯一真相。渲染层通过 `appearance:get`
 * 读取初值、`appearance:changed` 接收变更，不自行保存外观偏好。
 */

const { BrowserWindow } = require('electron');

/**
 * 外观状态。
 *
 * - `theme`：浅色 / 暗色。将来扩展主题时这里换成更通用的 `appearanceId`，
 *   保留 `theme` 作为兼容字段。
 * - `reduceMotion`：是否降低动效（无障碍偏好）。
 */
const appearance = {
  theme: 'light',
  reduceMotion: false
};

/** 原生层背景色：与 CSS 令牌表的 --paper 对齐，避免窗口边缘闪白 */
const NATIVE_BACKGROUND = {
  light: '#f0eeea',
  dark: '#1a1917'
};

/**
 * 当前外观的可序列化快照。
 * @returns {{ theme: string, reduceMotion: boolean }}
 */
function appearancePayload() {
  return { theme: appearance.theme, reduceMotion: appearance.reduceMotion };
}

/**
 * 把外观变更广播给所有已打开的窗口。
 *
 * 窗口列表由 Electron 提供，不自己维护——自己维护会在窗口异常关闭时
 * 留下悬空引用。
 */
function broadcastAppearance() {
  const payload = appearancePayload();
  BrowserWindow.getAllWindows().forEach((win) => {
    if (win.isDestroyed()) return;
    win.webContents.send('appearance:changed', payload);
  });
}

/**
 * 应用原生层外观。
 *
 * 标题栏与窗口边框的配色由系统决定，必须显式告知 Electron，
 * 否则暗色主题下窗口边缘会留下一圈亮边。
 * @param {import('electron').BrowserWindow | null} win
 */
function applyNativeAppearance(win) {
  if (!win || win.isDestroyed()) return;
  win.setBackgroundColor(NATIVE_BACKGROUND[appearance.theme] || NATIVE_BACKGROUND.light);
}

/**
 * 设置外观并广播。
 *
 * @param {{ theme?: string, reduceMotion?: boolean }} patch
 * @returns {{ theme: string, reduceMotion: boolean }} 生效后的快照
 */
function setAppearance(patch) {
  const next = patch || {};
  if (typeof next.theme === 'string' && next.theme) {
    appearance.theme = next.theme;
  }
  if (typeof next.reduceMotion === 'boolean') {
    appearance.reduceMotion = next.reduceMotion;
  }
  broadcastAppearance();
  applyNativeAppearance(null);
  BrowserWindow.getAllWindows().forEach((win) => applyNativeAppearance(win));
  return appearancePayload();
}

/**
 * 在窗口加载前把外观初值写进渲染层。
 *
 * 必须在 `loadFile` 之前调用：渲染层启动时先读一次初值，
 * 否则会出现「先亮后暗」的闪烁。
 * @param {import('electron').BrowserWindow} win
 */
function injectAppearance(win) {
  if (!win || win.isDestroyed()) return;
  win.webContents.send('appearance:changed', appearancePayload());
}

module.exports = {
  appearance,
  appearancePayload,
  broadcastAppearance,
  applyNativeAppearance,
  setAppearance,
  injectAppearance,
  NATIVE_BACKGROUND
};
