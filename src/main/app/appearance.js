'use strict';

/**
 * 跨窗口外观状态：配色方案、字体、动效。
 *
 * 为什么独立成模块：
 *   外观是**跨窗口共享**的状态——主窗口切配色，日志子窗口必须跟着变，
 *   否则会出现「主窗口暗色、日志窗亮色」的割裂。为此状态以主进程为准：
 *   新建窗口在加载前注入初值，切换时广播给所有已存在窗口。
 *
 * 状态字段：
 *   - theme         实际生效的底色（light / dark），由 colorScheme 推导
 *   - colorScheme   配色方案 id（内置 light/dark，或用户 JSON 方案的 id）
 *   - uiFont        软件界面字体（逗号分隔的候选列表）
 *   - monoFont      控制台字体
 *   - reduceMotion  是否降低动效
 *
 * 单一数据源：`appearance` 对象是唯一真相。渲染层通过 `appearance:get`
 * 读取初值、`appearance:changed` 接收变更，不自行保存外观偏好。
 */

const { BrowserWindow } = require('electron');

/**
 * 外观状态。
 *
 * - `theme`：实际生效的底色。用户选自定义配色方案时，这里仍是它的 base
 *   （light / dark），因为原生窗口底色只认这两档。
 * - `colorScheme`：用户选的方案 id。渲染层据此加载令牌覆盖表。
 */
const appearance = {
  theme: 'light',
  colorScheme: 'light',
  uiFont: '',
  monoFont: '',
  reduceMotion: false,
  /**
   * 用户配色方案解析出的颜色令牌表（`--paper` → `#fff`）。
   *
   * 由主窗口在应用方案后一并送来。日志子窗口不读配色文件，
   * 靠这张表与主窗口用同一套配色——否则会出现「主窗口粉色、日志窗暖灰」。
   * 体量很小（约 40 项、不到 1KB），随广播走没有负担。
   * @type {Record<string,string>}
   */
  schemeTokens: {}
};

/** 原生层背景色：与 CSS 令牌表的 --paper 对齐，避免窗口边缘闪白 */
const NATIVE_BACKGROUND = {
  light: '#f0eeea',
  dark: '#1a1917'
};

/**
 * 当前外观的可序列化快照。
 * @returns {{ theme: string, colorScheme: string, uiFont: string, monoFont: string, reduceMotion: boolean, schemeTokens: Record<string,string> }}
 */
function appearancePayload() {
  return {
    theme: appearance.theme,
    colorScheme: appearance.colorScheme,
    uiFont: appearance.uiFont,
    monoFont: appearance.monoFont,
    reduceMotion: appearance.reduceMotion,
    schemeTokens: appearance.schemeTokens
  };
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
 * @param {{ theme?: string, colorScheme?: string, uiFont?: string, monoFont?: string, reduceMotion?: boolean }} patch
 * @returns {{ theme: string, colorScheme: string, uiFont: string, monoFont: string, reduceMotion: boolean }}
 */
function setAppearance(patch) {
  const next = patch || {};

  if (typeof next.colorScheme === 'string' && next.colorScheme) {
    appearance.colorScheme = next.colorScheme;
  }
  // theme 由渲染层算好（自定义方案会给出它的 base），主进程不猜
  if (typeof next.theme === 'string' && (next.theme === 'light' || next.theme === 'dark')) {
    appearance.theme = next.theme;
  }
  if (typeof next.uiFont === 'string') {
    appearance.uiFont = next.uiFont;
  }
  if (typeof next.monoFont === 'string') {
    appearance.monoFont = next.monoFont;
  }
  if (typeof next.reduceMotion === 'boolean') {
    appearance.reduceMotion = next.reduceMotion;
  }
  // 配色方案解析出的令牌表：主窗口算好后送来，日志窗据此与主窗口保持一致
  if (next.schemeTokens && typeof next.schemeTokens === 'object') {
    appearance.schemeTokens = next.schemeTokens;
  }

  BrowserWindow.getAllWindows().forEach((win) => applyNativeAppearance(win));
  broadcastAppearance();
  return appearancePayload();
}

/**
 * 直接覆盖内部状态（启动时按已保存的配置初始化，不广播）。
 * @param {{ theme?: string, colorScheme?: string, uiFont?: string, monoFont?: string, reduceMotion?: boolean }} patch
 */
function primeAppearance(patch) {
  const next = patch || {};
  if (typeof next.colorScheme === 'string' && next.colorScheme) {
    appearance.colorScheme = next.colorScheme;
  }
  if (next.theme === 'light' || next.theme === 'dark') appearance.theme = next.theme;
  if (typeof next.uiFont === 'string') appearance.uiFont = next.uiFont;
  if (typeof next.monoFont === 'string') appearance.monoFont = next.monoFont;
  if (typeof next.reduceMotion === 'boolean') appearance.reduceMotion = next.reduceMotion;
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
  primeAppearance,
  injectAppearance,
  NATIVE_BACKGROUND
};
