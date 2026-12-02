/**
 * 外观应用层：主题与动效偏好。
 *
 * **这是为未来多主题功能铺路的地方。**
 *
 * 当前只有「浅色 / 暗色」两套，靠 `data-theme` 属性切换 CSS 令牌表
 * （见 styles/tokens.css）。将来若要加多套主题（护眼、高对比、
 * 品牌色等），改动集中在本文件：
 *
 *   1. 在 {@link THEMES} 里登记新主题（id、显示名、CSS 属性名）
 *   2. 在 tokens.css 里加对应的 `[data-theme="xxx"]` 令牌块
 *   3. 设置页的主题选择列表从 {@link listThemes} 取，不再硬编码
 *
 * 其它层（主进程的跨窗口广播、设置页开关、CSS 令牌表）都不必改。
 *
 * 主题状态以**主进程**为准：主窗口切主题后广播给所有窗口，
 * 日志子窗口同步变化，避免出现「主窗口暗色、日志窗亮色」的割裂。
 */

/**
 * 可用主题登记表。
 *
 * `attr` 是写到 `<html data-theme="...">` 的取值，与 tokens.css 里的
 * `[data-theme="..."]` 选择器一一对应。
 *
 * `nativeBackground` 是原生层背景色（窗口边框与标题栏的底色），
 * 必须与 CSS 的 --paper 令牌对齐，否则暗色下窗口边缘会留一圈亮边。
 *
 * @typedef {{ id: string, label: string, attr: string, nativeBackground: string }} Theme
 */

/** @type {Theme[]} */
export const THEMES = [
  {
    id: 'light',
    label: '浅色',
    attr: 'light',
    nativeBackground: '#f0eeea'
  },
  {
    id: 'dark',
    label: '深色',
    attr: 'dark',
    nativeBackground: '#1a1917'
  }
];

/**
 * 按 id 查主题；找不到时回退到浅色。
 * @param {string} id
 * @returns {Theme}
 */
export function themeById(id) {
  return THEMES.find((theme) => theme.id === id) || THEMES[0];
}

/**
 * 主题列表（供设置页渲染选择器）。
 * @returns {Theme[]}
 */
export function listThemes() {
  return THEMES.slice();
}

/**
 * 把主题应用到文档根元素。
 *
 * 只负责 DOM：`data-theme` 与原生层 `color-scheme`。
 * 跨窗口同步由 {@link pushAppearance} 交给主进程广播。
 *
 * @param {string} id 主题 id
 * @param {object} stateConfig 全局 state.config（会被就地更新）
 */
export function applyTheme(id, stateConfig) {
  const theme = themeById(id);
  stateConfig.theme = theme.id;
  const root = document.documentElement;
  root.dataset.theme = theme.attr;
  root.style.colorScheme = theme.id === 'dark' ? 'dark' : 'light';
}

/**
 * 应用动效偏好。
 * @param {boolean} reduce 是否降低动效
 * @param {object} stateConfig 全局 state.config（会被就地更新）
 */
export function applyMotionPreference(reduce, stateConfig) {
  stateConfig.reduceMotion = Boolean(reduce);
  document.documentElement.dataset.reduceMotion = String(Boolean(reduce));
}

/**
 * 把当前外观推给主进程。
 *
 * 主进程持有跨窗口的唯一真相，收到后广播给所有窗口——
 * 日志子窗口、后续可能出现的其它窗口都会同步。
 *
 * @param {object} stateConfig 全局 state.config
 */
export function pushAppearance(stateConfig) {
  window.mcdev?.appearance.set({
    theme: stateConfig.theme,
    reduceMotion: stateConfig.reduceMotion
  });
}

/**
 * 初始化外观：按本地配置应用一次，并推给主进程。
 *
 * 必须在界面首次渲染前调用，否则会出现「先亮后暗」的闪烁。
 *
 * @param {object} stateConfig 全局 state.config
 */
export function initAppearance(stateConfig) {
  applyTheme(stateConfig.theme, stateConfig);
  applyMotionPreference(stateConfig.reduceMotion, stateConfig);
  pushAppearance(stateConfig);
}
