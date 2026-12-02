/**
 * 外观应用层：主题配色、字体、动效。
 *
 * 三块能力：
 *   1. **配色方案** —— 内置 light/dark + 用户 JSON 方案（只覆盖颜色令牌）
 *   2. **字体** —— 软件字体与控制台字体，各自是「候选列表 + 回退链」
 *   3. **动效** —— 减弱动效开关
 *
 * 状态以**主进程**为准：主窗口改外观后广播给所有窗口，
 * 日志子窗口同步变化，避免「主窗口暗色、日志窗亮色」的割裂。
 *
 * ## 配色方案的两种来源
 *
 * - **内置**：`light` / `dark`，由 `styles/tokens.css` 的 `[data-theme]` 块提供
 * - **用户方案**：`%LOCALAPPDATA%\MCDevStudio\themes\<id>.json`，
 *   在本文件里以**内联 CSS 变量**的形式叠加到根元素上
 *
 * 用户方案只允许覆盖颜色令牌（由内核 `theme_scheme.rs` 白名单把关），
 * 字号阶梯、圆角、阴影、尺寸、字体都不受影响——那些属于设计规范。
 *
 * ## 加一套用户配色方案
 *
 * 用户只需往 themes 目录放一个 JSON，无需改代码：
 * ```json
 * { "name": "护眼", "base": "light", "colors": { "--paper": "#f4efe4" } }
 * ```
 */

import {
  darken,
  formatColor,
  lighten,
  mixColor,
  parseColor,
  readableInk,
  withAlpha
} from './color.js';

/** 内置主题登记表（只含两套基础配色） */
export const THEMES = [
  { id: 'light', label: '浅色', attr: 'light', nativeBackground: '#f0eeea' },
  { id: 'dark', label: '深色', attr: 'dark', nativeBackground: '#1a1917' }
];

/**
 * 内置字体的完整回退链。
 *
 * 用户只填「首选字体名」，其后的回退链由此补全——
 * 这样用户不必写一长串，同时保证首选字体缺失时界面仍可读。
 */
export const DEFAULT_UI_FONT_CHAIN = [
  'Segoe UI Variable Text',
  'Segoe UI',
  'PingFang SC',
  'Microsoft YaHei UI',
  'Microsoft YaHei',
  'system-ui',
  'sans-serif'
];

export const DEFAULT_MONO_FONT_CHAIN = [
  'JetBrains Mono',
  'Cascadia Mono',
  'Cascadia Code',
  'Consolas',
  'Courier New',
  'monospace'
];

/**
 * 用户配色方案的运行时缓存：id → { base, colors }。
 *
 * 由 `loadColorSchemes()` 从主进程拉取后填充；`applyColorScheme()` 读取。
 * 缓存是为了切换方案时不必每次 IPC——设置页下拉切换要即时生效。
 * @type {Map<string, { id: string, name: string, base: string, colors: Record<string,string> }>}
 */
const schemeCache = new Map();

/** 当前已应用到根元素的内联颜色令牌名，切换方案时要先清掉这些 */
let appliedInlineTokens = [];

/**
 * 按 id 查内置主题；找不到时回退到浅色。
 * @param {string} id
 * @returns {{ id: string, label: string, attr: string, nativeBackground: string }}
 */
export function themeById(id) {
  return THEMES.find((theme) => theme.id === id) || THEMES[0];
}

/** 内置主题列表 */
export function listThemes() {
  return THEMES.slice();
}

/**
 * 配色方案是否内置。
 * @param {string} id
 */
export function isBuiltinScheme(id) {
  return id === 'light' || id === 'dark';
}

/**
 * 从主进程加载用户配色方案并缓存。
 *
 * 失败时保持空缓存（只用内置方案）——色彩加载失败不该拖垮界面。
 * @returns {Promise<Array<{id:string,name:string,base:string,colors:object}>>}
 */
export async function loadColorSchemes() {
  try {
    const result = await window.mcdev?.theme?.list();
    const schemes = (result && result.schemes) || [];
    schemeCache.clear();
    for (const scheme of schemes) {
      schemeCache.set(scheme.id, scheme);
    }
    return schemes;
  } catch (error) {
    console.warn('[appearance] 加载配色方案失败：', error && error.message);
    return [];
  }
}

/**
 * 设置页用的「全部配色方案」列表：内置两套 + 用户方案。
 * @returns {Array<{id:string,label:string}>}
 */
export function listColorSchemes() {
  const list = THEMES.map((theme) => ({ id: theme.id, label: theme.label }));
  for (const scheme of schemeCache.values()) {
    list.push({ id: scheme.id, label: scheme.name });
  }
  return list;
}

/**
 * 清掉上一次用户方案留下的内联颜色令牌。
 *
 * 必须清：用户从「护眼」切回「浅色」时，若不撤销内联变量，
 * 浅色的 `[data-theme]` 会被上一次的 `--paper` 覆盖，界面颜色不跟着回退。
 */
function clearInlineTokens() {
  const root = document.documentElement;
  for (const token of appliedInlineTokens) {
    root.style.removeProperty(token);
  }
  appliedInlineTokens = [];
}

/**
 * 应用配色方案。
 *
 * - 内置 id：只设 `data-theme`，清掉内联覆盖
 * - 用户方案：设 `data-theme = base`，再把 colors 逐项写成内联变量
 *
 * @param {string} id 方案 id
 * @param {object} stateConfig 全局 state.config（就地更新 colorScheme / theme）
 */
export function applyColorScheme(id, stateConfig) {
  const root = document.documentElement;
  clearInlineTokens();

  if (isBuiltinScheme(id)) {
    const theme = themeById(id);
    stateConfig.colorScheme = theme.id;
    stateConfig.theme = theme.id;
    root.dataset.theme = theme.attr;
    root.style.colorScheme = theme.id === 'dark' ? 'dark' : 'light';
    return;
  }

  const scheme = schemeCache.get(id);
  if (!scheme) {
    // 方案文件被删 / 读取失败：回退浅色，但把配置如实记下，
    // 这样界面能提示「该方案不可用」，而不是悄悄换成别的
    stateConfig.colorScheme = id;
    stateConfig.theme = 'light';
    root.dataset.theme = 'light';
    root.style.colorScheme = 'light';
    return;
  }

  const base = scheme.base === 'dark' ? 'dark' : 'light';
  stateConfig.colorScheme = id;
  stateConfig.theme = base;
  root.dataset.theme = base;
  root.style.colorScheme = base;

  // 逐项写内联变量：内联优先级高于 [data-theme] 块，因此能覆盖底色
  const colors = scheme.colors || {};
  for (const [token, value] of Object.entries(colors)) {
    root.style.setProperty(token, value);
    appliedInlineTokens.push(token);
  }

  // 派生色：用户往往只写三四项主色，其余若继续沿用底色会出现
  //「粉色按钮悬停变绿」这类割裂。按用户**实际给了**的主色推导派生项，
  // 用户显式写了的不覆盖。
  const derived = deriveTokens(colors, base);
  for (const [token, value] of Object.entries(derived)) {
    if (colors[token] !== undefined) continue;
    root.style.setProperty(token, value);
    appliedInlineTokens.push(token);
  }
}

/**
 * 由主色推导派生令牌。
 *
 * 只在用户**给了对应主色**时才推导：给了 `--text` 才动文字灰阶与描边，
 * 给了 `--accent` 才动强调色的悬停/柔和/描边。这样只改一个令牌不会
 * 意外改到无关部分。
 *
 * @param {Record<string,string>} colors 用户显式给的令牌
 * @param {'light'|'dark'} base 底色
 * @returns {Record<string,string>} 推导出的令牌
 */
function deriveTokens(colors, base) {
  const out = {};
  const isDark = base === 'dark';

  const text = colors['--text'] ? parseColor(colors['--text']) : null;
  const paper = colors['--paper'] ? parseColor(colors['--paper']) : null;
  const panel = colors['--panel'] ? parseColor(colors['--panel']) : null;
  const accent = colors['--accent'] ? parseColor(colors['--accent']) : null;

  /* ── 文字阶与所有「文字色低透明度」的底色 ──
     这些令牌在 tokens.css 里本就是 text 的 alpha 变体，因此 text 一变
     整套描边、悬停底、轨道、滚动条都该跟着变。 */
  if (text) {
    const a = (alpha) => formatColor(withAlpha(text, alpha));

    // 次要/三级文字：与纸面混合，保证在自定义纸面上仍然可读
    if (paper) {
      out['--text-2'] = formatColor(mixColor(text, paper, isDark ? 0.45 : 0.42));
      out['--text-3'] = formatColor(mixColor(text, paper, isDark ? 0.62 : 0.62));
    }

    out['--line'] = a(isDark ? 0.1 : 0.085);
    out['--line-strong'] = a(isDark ? 0.18 : 0.155);
    out['--line-faint'] = a(isDark ? 0.055 : 0.05);
    out['--hover'] = a(isDark ? 0.055 : 0.045);
    out['--active'] = a(isDark ? 0.09 : 0.075);
    out['--selected'] = a(isDark ? 0.07 : 0.06);
    out['--sunken'] = a(isDark ? 0.055 : 0.045);
    out['--badge-bg'] = a(isDark ? 0.07 : 0.055);
    out['--track'] = a(isDark ? 0.16 : 0.12);
    out['--track-strong'] = a(isDark ? 0.2 : 0.18);
    out['--scroll-thumb'] = a(isDark ? 0.18 : 0.16);
    out['--scroll-thumb-hover'] = a(0.3);
    out['--skel-bg'] = a(isDark ? 0.08 : 0.055);
    out['--scrim'] = a(isDark ? 0.5 : 0.24);
    out['--scrim-2'] = a(isDark ? 0.38 : 0.16);
    out['--shadow-tint'] = a(isDark ? 0.4 : 0.24);
  }

  /* ── 强调色派生 ──
     悬停态、柔和底、聚焦环全部由主强调色推出，否则用户把强调色改成粉色后
     悬停仍是原来的绿色。 */
  if (accent) {
    out['--accent-hover'] = formatColor(isDark ? lighten(accent, 0.14) : darken(accent, 0.14));
    out['--accent-ink'] = readableInk(accent);
    out['--accent-soft'] = formatColor(withAlpha(accent, isDark ? 0.14 : 0.1));
    out['--accent-ring'] = formatColor(withAlpha(accent, isDark ? 0.24 : 0.18));
  }

  /* ── 表面层级 ──
     raised 与 log-paper 都以**内容区**（panel）为基准，不是纸面：
     卡片比内容区高一层，日志区在亮色下就是内容区本身、暗色下再压暗一档。 */
  if (panel) {
    out['--raised'] = formatColor(isDark ? lighten(panel, 0.06) : lighten(panel, 0.03));
    out['--log-paper'] = formatColor(isDark ? darken(panel, 0.12) : panel);
  }

  return out;
}

/**
 * 把用户填的字体名列表展开成合法 CSS font-family 值。
 *
 * 用户填的是「首选字体名」，可以逗号分隔写多个。逗号分隔的每一项
 * 若含空格（如 `Source Han Sans SC`）必须加引号，否则 CSS 解析出错。
 *
 * @param {string} userInput 用户输入（逗号分隔，可为空）
 * @param {string[]} defaultChain 内置回退链
 * @returns {string} 可直接赋给 CSS 变量的 font-family 值
 */
export function buildFontStack(userInput, defaultChain) {
  const custom = String(userInput || '')
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean)
    .map((name) => (/[\s]/.test(name) ? `"${name}"` : name));

  const defaults = defaultChain.map((name) =>
    /[\s]/.test(name) || name === 'system-ui' || name === 'sans-serif' || name === 'monospace'
      ? name === 'system-ui' || name === 'sans-serif' || name === 'monospace'
        ? name
        : `"${name}"`
      : name
  );

  return [...custom, ...defaults].join(', ');
}

/**
 * 应用字体偏好。
 *
 * 软件字体与控制台字体分别写入 `--font-ui` / `--font-mono` 的内联值，
 * 这样能覆盖 `tokens.css` 的默认值。清空用户输入即回到内置默认。
 *
 * @param {object} stateConfig 全局 state.config
 */
export function applyFonts(stateConfig) {
  const root = document.documentElement;

  if (stateConfig.uiFont) {
    root.style.setProperty('--font-ui', buildFontStack(stateConfig.uiFont, DEFAULT_UI_FONT_CHAIN));
  } else {
    root.style.removeProperty('--font-ui');
  }

  if (stateConfig.monoFont) {
    root.style.setProperty(
      '--font-mono',
      buildFontStack(stateConfig.monoFont, DEFAULT_MONO_FONT_CHAIN)
    );
  } else {
    root.style.removeProperty('--font-mono');
  }
}

/**
 * 应用动效偏好。
 * @param {boolean} reduce
 * @param {object} stateConfig
 */
export function applyMotionPreference(reduce, stateConfig) {
  stateConfig.reduceMotion = Boolean(reduce);
  document.documentElement.dataset.reduceMotion = String(Boolean(reduce));
}

/**
 * 收集当前写在根元素上的内联颜色令牌。
 *
 * 跨窗口同步需要它：日志子窗口自己不读配色文件，靠主进程把这张表广播过去，
 * 才能与主窗口用同一套配色。表很小（约 40 项、不到 1KB），随广播走没有负担。
 *
 * @returns {Record<string,string>}
 */
export function collectInlineTokens() {
  const map = {};
  const style = document.documentElement.style;
  for (const token of appliedInlineTokens) {
    const value = style.getPropertyValue(token).trim();
    if (value) map[token] = value;
  }
  return map;
}

/**
 * 把当前外观推给主进程。
 *
 * 主进程持有跨窗口的唯一真相，收到后广播给所有窗口。
 * @param {object} stateConfig
 */
export function pushAppearance(stateConfig) {
  window.mcdev?.appearance.set({
    theme: stateConfig.theme,
    colorScheme: stateConfig.colorScheme,
    reduceMotion: stateConfig.reduceMotion,
    uiFont: stateConfig.uiFont,
    monoFont: stateConfig.monoFont,
    schemeTokens: collectInlineTokens()
  });
}

/**
 * 初始化外观：配色 + 字体 + 动效各应用一次，并推给主进程。
 *
 * 必须在界面首次渲染前调用，否则会出现「先亮后暗」的闪烁。
 *
 * @param {object} stateConfig 全局 state.config
 */
export async function initAppearance(stateConfig) {
  // 先拉用户方案：applyColorScheme 需要缓存
  await loadColorSchemes();

  const schemeId = stateConfig.colorScheme || stateConfig.theme || 'light';
  applyColorScheme(schemeId, stateConfig);
  applyFonts(stateConfig);
  applyMotionPreference(stateConfig.reduceMotion, stateConfig);
  pushAppearance(stateConfig);
}

/**
 * 供日志子窗口使用：接收主进程广播的外观快照并应用。
 *
 * 日志窗自己不做配色决策，只跟随主进程——这样两个窗口不会各说各话。
 *
 * @param {{ theme?: string, colorScheme?: string, reduceMotion?: boolean, uiFont?: string, monoFont?: string }} payload
 * @param {object} stateConfig 该窗口自己的 config 视图（就地更新）
 */
export function applyAppearancePayload(payload, stateConfig) {
  if (!payload) return;

  if (typeof payload.colorScheme === 'string') {
    // 子窗口可能还没加载用户方案：尝试用缓存；没有则交给调用方先 loadColorSchemes
    applyColorScheme(payload.colorScheme, stateConfig);
  } else if (typeof payload.theme === 'string') {
    stateConfig.colorScheme = payload.theme;
    stateConfig.theme = payload.theme;
    const theme = themeById(payload.theme);
    const root = document.documentElement;
    root.dataset.theme = theme.attr;
    root.style.colorScheme = theme.id === 'dark' ? 'dark' : 'light';
  }

  if (typeof payload.uiFont === 'string') stateConfig.uiFont = payload.uiFont;
  if (typeof payload.monoFont === 'string') stateConfig.monoFont = payload.monoFont;
  applyFonts(stateConfig);

  if (typeof payload.reduceMotion === 'boolean') {
    applyMotionPreference(payload.reduceMotion, stateConfig);
  }
}
