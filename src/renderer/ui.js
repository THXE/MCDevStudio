/* ============================================================
   UI 基础工具 — DOM 构造、格式化、浮层、通知、焦点守卫
   ============================================================ */

export const $ = (selector, root = document) => root.querySelector(selector);
export const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

/** 轻量元素构造：el('div', {class:'x'}, [child]) */
export function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === null || value === undefined || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key === 'html') node.innerHTML = value;
    else if (key.startsWith('on') && typeof value === 'function') {
      node.addEventListener(key.slice(2).toLowerCase(), value);
    } else if (key === 'dataset') {
      Object.assign(node.dataset, value);
    } else if (value === true) {
      node.setAttribute(key, '');
    } else {
      node.setAttribute(key, String(value));
    }
  }
  const list = Array.isArray(children) ? children : [children];
  for (const child of list) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child.nodeType ? child : document.createTextNode(String(child)));
  }
  return node;
}

/** 使用 sprite 图标；id 可写 'i-box' 或 '#i-box' */
export function icon(id, cls) {
  const ref = id.startsWith('#') ? id : `#${id}`;
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  if (cls) svg.setAttribute('class', cls);
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', ref);
  svg.append(use);
  return svg;
}

export function svgIcon(id, size = 13) {
  const span = el('span', { class: 'icon-slot' });
  const svg = icon(id);
  svg.setAttribute('width', size);
  svg.setAttribute('height', size);
  span.append(svg);
  return span;
}

/* ---------- 时间格式化 ---------- */

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export function timeAgo(iso) {
  if (!iso) return '—';
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return '—';
  const diff = Date.now() - then;

  if (diff < 0) return formatDate(iso);
  if (diff < 2 * MINUTE) return '刚刚';
  if (diff < HOUR) return `${Math.floor(diff / MINUTE)} 分钟前`;
  if (diff < DAY) return `${Math.floor(diff / HOUR)} 小时前`;
  if (diff < 2 * DAY) return '昨天';
  if (diff < 7 * DAY) return `${Math.floor(diff / DAY)} 天前`;
  return formatDate(iso);
}

export function formatDate(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function formatDateTime(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(
    d.getHours()
  )}:${pad(d.getMinutes())}`;
}

export function clockOf(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/** 带单位的容量：1486 MB → 1.45 GB */
export function formatSize(mb) {
  if (mb === null || mb === undefined) return '—';
  if (mb >= 1024) return `${(mb / 1024).toFixed(2)} GB`;
  return `${mb.toFixed(1)} MB`;
}

/* ---------- 浮层管理 ---------- */

const overlayStack = [];

export function openOverlay(id) {
  const overlay = document.getElementById(id);
  if (!overlay || !overlay.hidden) return overlay;

  // 记住触发元素，关闭后归还焦点
  if (document.activeElement && document.activeElement !== document.body) {
    overlay._returnFocus = document.activeElement;
  }

  overlay.hidden = false;
  overlayStack.push(overlay);

  const focusTarget = overlay.querySelector('[data-autofocus]')
    || overlay.querySelector('input:not([readonly]):not([type=checkbox]):not([type=password])')
    || overlay.querySelector('.btn.primary');
  if (focusTarget) focusTarget.focus({ preventScroll: true });

  return overlay;
}

export function closeOverlay(overlayOrId) {
  const overlay = typeof overlayOrId === 'string' ? document.getElementById(overlayOrId) : overlayOrId;
  if (!overlay || overlay.hidden) return;

  overlay.hidden = true;
  const index = overlayStack.indexOf(overlay);
  if (index >= 0) overlayStack.splice(index, 1);

  if (overlay._returnFocus && document.contains(overlay._returnFocus)) {
    overlay._returnFocus.focus({ preventScroll: true });
  }
  overlay._returnFocus = null;
}

export function closeTopOverlay() {
  const top = overlayStack[overlayStack.length - 1];
  if (top) {
    closeOverlay(top);
    return true;
  }
  return false;
}

export function hasOverlay() {
  return overlayStack.length > 0;
}

/* ---------- 外观（配色 / 字体 / 动效偏好） ---------- */

/**
 * 应用外观到当前文档。
 * 同时写入 color-scheme，让原生滚动条、表单控件、窗体底色跟随主题。
 *
 * 日志子窗口与主窗口共用本函数：两边都从主进程拿同一份 payload，
 * 因此字体与配色天然一致，不会出现「主窗口换了字体、日志窗还是旧字体」。
 *
 * @param {{ theme?: string, reduceMotion?: boolean, uiFont?: string, monoFont?: string,
 *           schemeTokens?: Record<string,string> }} payload
 */
export function applyAppearance(payload = {}) {
  const theme = payload.theme === 'dark' ? 'dark' : 'light';
  const reduceMotion = Boolean(payload.reduceMotion);

  const root = document.documentElement;
  root.dataset.theme = theme;
  root.dataset.reduceMotion = String(reduceMotion);
  root.style.colorScheme = theme;

  // 字体：与主窗口保持一致（空串表示回到内置默认）
  applyFontVars(root, payload.uiFont, payload.monoFont);

  // 配色方案：主窗口已把解析好的令牌表随广播送来，这里原样套用。
  // 日志窗自己不读配色文件，靠这张表与主窗口一致。
  applySchemeTokens(root, payload.schemeTokens);

  return { theme, reduceMotion };
}

/** 上一次套用的令牌名，换方案时要先清掉，否则旧值会残留 */
let appliedSchemeTokens = [];

/**
 * 套用配色方案令牌。
 * @param {HTMLElement} root
 * @param {Record<string,string>|undefined} tokens
 */
function applySchemeTokens(root, tokens) {
  for (const name of appliedSchemeTokens) root.style.removeProperty(name);
  appliedSchemeTokens = [];

  if (!tokens) return;
  for (const [name, value] of Object.entries(tokens)) {
    root.style.setProperty(name, value);
    appliedSchemeTokens.push(name);
  }
}

/** 内置回退链，与 core/appearance.js 保持一致（子窗口不 import 主窗口模块） */
const DEFAULT_UI_CHAIN = [
  'Segoe UI Variable Text',
  'Segoe UI',
  'PingFang SC',
  'Microsoft YaHei UI',
  'Microsoft YaHei',
  'system-ui',
  'sans-serif'
];
const DEFAULT_MONO_CHAIN = [
  'JetBrains Mono',
  'Cascadia Mono',
  'Cascadia Code',
  'Consolas',
  'Courier New',
  'monospace'
];

/** 把用户填的字体名展开成 font-family 值（与 core/appearance.js 同规则） */
function buildStack(input, chain) {
  const custom = String(input || '')
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean)
    .map((name) => (/[\s]/.test(name) ? `"${name}"` : name));
  const defaults = chain.map((name) =>
    ['system-ui', 'sans-serif', 'monospace'].includes(name) || !/[\s]/.test(name)
      ? name
      : `"${name}"`
  );
  return [...custom, ...defaults].join(', ');
}

/** 写入字体变量；空值表示回落到 CSS 内置默认 */
function applyFontVars(root, uiFont, monoFont) {
  if (uiFont) root.style.setProperty('--font-ui', buildStack(uiFont, DEFAULT_UI_CHAIN));
  else root.style.removeProperty('--font-ui');

  if (monoFont) root.style.setProperty('--font-mono', buildStack(monoFont, DEFAULT_MONO_CHAIN));
  else root.style.removeProperty('--font-mono');
}

/**
 * 订阅跨窗口外观同步。
 * 先拉取主进程的权威值，再监听后续变化，避免子窗口启动时先闪一下亮色。
 */
export async function syncAppearance(onApply) {
  const apply = (payload) => {
    const result = applyAppearance(payload);
    if (onApply) onApply(result);
  };

  try {
    const initial = await window.mcdev?.appearance.get();
    if (initial) apply(initial);
  } catch {
    /* sidecar/主进程未就绪时忽略，保持页头默认主题 */
  }

  window.mcdev?.appearance.onChange(apply);

  return apply;
}

/* ---------- Tooltip ---------- */

let tooltipEl = null;
let tooltipOwner = null;

function ensureTooltip() {
  if (tooltipEl && document.body.contains(tooltipEl)) return tooltipEl;
  tooltipEl = el('div', { class: 'tooltip', role: 'tooltip' });
  document.body.append(tooltipEl);
  return tooltipEl;
}

function placeTooltip(trigger) {
  const node = ensureTooltip();
  const text = trigger.dataset.tip || '';
  if (!text) return null;

  node.textContent = text;
  node.classList.remove('visible');

  const rect = trigger.getBoundingClientRect();
  const margin = 8;
  const gap = 7;

  // 先量出尺寸（可见但透明，避免闪烁）
  node.style.left = '0px';
  node.style.top = '0px';
  const box = node.getBoundingClientRect();

  let left = rect.left + rect.width / 2 - box.width / 2;
  let top = rect.top - box.height - gap;

  // 上方放不下就翻到下方
  if (top < margin) top = rect.bottom + gap;

  if (left < margin) left = margin;
  if (left + box.width > window.innerWidth - margin) {
    left = window.innerWidth - box.width - margin;
  }

  node.style.left = `${Math.round(left)}px`;
  node.style.top = `${Math.round(top)}px`;
  node.classList.add('visible');

  return node;
}

function hideTooltip() {
  if (tooltipEl) tooltipEl.classList.remove('visible');
  tooltipOwner = null;
}

/**
 * 绑定全站 tooltip。
 * 用 [data-tip] 标记触发元素即可；浮层挂在 body 上，不会被祖先 overflow 裁切。
 */
export function initTooltips() {
  const show = (trigger) => {
    if (tooltipOwner === trigger) return;
    tooltipOwner = trigger;
    placeTooltip(trigger);
  };

  document.addEventListener('mouseover', (event) => {
    const trigger = event.target.closest('[data-tip]');
    if (trigger) show(trigger);
  });

  document.addEventListener('mouseout', (event) => {
    const trigger = event.target.closest('[data-tip]');
    if (!trigger) return;
    const next = event.relatedTarget && event.relatedTarget.closest
      ? event.relatedTarget.closest('[data-tip]')
      : null;
    if (next === trigger) return;
    hideTooltip();
  });

  document.addEventListener('focusin', (event) => {
    const trigger = event.target.closest('[data-tip]');
    if (trigger) show(trigger);
  });

  document.addEventListener('focusout', () => hideTooltip());

  // 滚动或窗口尺寸变化时，浮层位置失效，直接收起
  window.addEventListener('scroll', hideTooltip, true);
  window.addEventListener('resize', hideTooltip);
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') hideTooltip();
  });
}

/* ---------- 上下文菜单 ---------- */

let activeMenu = null;

export function openMenu(menuEl, x, y) {
  if (activeMenu && activeMenu !== menuEl) activeMenu.hidden = true;

  menuEl.hidden = false;
  activeMenu = menuEl;

  const rect = menuEl.getBoundingClientRect();
  const margin = 8;
  let left = x;
  let top = y;

  if (left + rect.width > window.innerWidth - margin) left = window.innerWidth - rect.width - margin;
  if (top + rect.height > window.innerHeight - margin) top = window.innerHeight - rect.height - margin;
  if (left < margin) left = margin;
  if (top < margin) top = margin;

  menuEl.style.left = `${Math.round(left)}px`;
  menuEl.style.top = `${Math.round(top)}px`;
}

export function closeMenus() {
  if (activeMenu) {
    activeMenu.hidden = true;
    activeMenu = null;
  }
  const userMenu = document.getElementById('userMenu');
  if (userMenu) userMenu.hidden = true;
}

export function menuIsOpen() {
  return Boolean(activeMenu && !activeMenu.hidden);
}

/* ---------- 通知 ---------- */

const TOAST_TTL = 2600;

export function toast(message, kind = 'info') {
  const host = document.getElementById('toasts');
  if (!host) return;

  const glyph = kind === 'error' ? '#i-alert' : '#i-check';
  const node = el('div', { class: 'toast' }, [
    el('span', { class: kind === 'error' ? 'err' : kind === 'success' ? 'ok' : '' }, [icon(glyph)]),
    el('span', { text: message })
  ]);

  host.append(node);

  window.setTimeout(() => {
    node.classList.add('leaving');
    window.setTimeout(() => node.remove(), 180);
  }, TOAST_TTL);
}

/* ---------- 通用确认 ---------- */

let confirmHandler = null;

export function askConfirm({ title, body, okLabel = '确定', danger = false, onOk }) {
  const overlay = document.getElementById('modal-confirm');
  document.getElementById('cfTitle').textContent = title || '确认';
  document.getElementById('cfBody').textContent = body || '';

  const okBtn = document.getElementById('cfOk');
  okBtn.textContent = okLabel;
  // 主按钮只有一种强调层级：普通用 primary，危险操作用同层级的 danger-solid。
  // 两者互斥，避免 primary 的绿底与 danger 的红字叠在一起。
  okBtn.classList.toggle('primary', !danger);
  okBtn.classList.toggle('danger-solid', Boolean(danger));

  confirmHandler = onOk || null;
  openOverlay('modal-confirm');
}

export function bindConfirm() {
  document.getElementById('cfOk').addEventListener('click', () => {
    const handler = confirmHandler;
    confirmHandler = null;
    closeOverlay('modal-confirm');
    if (handler) handler();
  });
}

/* ---------- 表单校验 ---------- */

export function setFieldInvalid(field, invalid) {
  if (!field) return;
  field.classList.toggle('invalid', Boolean(invalid));
}

export function bindFieldRevalidate(input, validate) {
  if (!input) return;
  const run = () => setFieldInvalid(input.closest('.field'), validate(input.value));
  input.addEventListener('input', run);
  input.addEventListener('blur', run);
}

/* ---------- 输入法（IME）守卫 ---------- */

/**
 * 中文选词确认时伴生的 Enter 不应触发提交。
 * 组字中或组字结束 500ms 内的 Enter 一并拦截。
 */
export function createImeGuard() {
  let composing = false;
  let lastComposedAt = 0;

  return {
    attach(element) {
      element.addEventListener('compositionstart', () => {
        composing = true;
      });
      element.addEventListener('compositionend', () => {
        composing = false;
        lastComposedAt = Date.now();
      });
    },
    /** 返回 true 表示这次回车来自输入法，应忽略 */
    isComposing() {
      return composing || Date.now() - lastComposedAt < 500;
    }
  };
}

/* ---------- 滚动跟随（日志用） ---------- */

export function createScrollFollower(container, threshold = 40) {
  let following = true;

  container.addEventListener('scroll', () => {
    const distance = container.scrollHeight - container.scrollTop - container.clientHeight;
    following = distance <= threshold;
  });

  return {
    get following() {
      return following;
    },
    scrollToBottom(smooth = false) {
      following = true;
      container.scrollTo({
        top: container.scrollHeight,
        behavior: smooth ? 'smooth' : 'auto'
      });
    }
  };
}
