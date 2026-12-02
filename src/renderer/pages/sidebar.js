/**
 * 侧边栏：宽度状态、折叠、拖拽调整
 *
 * 由 app.js 拆出。跨模块调用一律走 `ctx.call('模块名', '函数名', ...)`，
 * 模块之间不互相 import——否则页面之间会形成循环依赖。
 */

import {
  $,
  $$,
  el,
  icon,
  timeAgo,
  formatSize,
  openOverlay,
  closeOverlay,
  closeTopOverlay,
  hasOverlay,
  openMenu,
  closeMenus,
  menuIsOpen,
  toast,
  askConfirm,
  bindConfirm,
  setFieldInvalid,
  bindFieldRevalidate,
  createImeGuard,
  initTooltips
} from '../ui.js';
import { api, describeError } from '../api.js';
import { state, ctx } from '../core/context.js';
import { humanError } from '../core/errors.js';
import { ILLEGAL_FOLDER, NS_RULE } from '../core/validation.js';

const SIDEBAR = {
  min: 168,
  max: 360,
  collapsed: 44,
  step: 8,
  storageKey: 'mcdev.sidebar'
};

const sidebarState = {
  width: 216,
  collapsed: false
};

function readSidebarState() {
  try {
    const raw = window.localStorage.getItem(SIDEBAR.storageKey);
    if (!raw) return;
    const saved = JSON.parse(raw);
    if (typeof saved.width === 'number') {
      sidebarState.width = clampWidth(saved.width);
    }
    if (typeof saved.collapsed === 'boolean') {
      sidebarState.collapsed = saved.collapsed;
    }
  } catch {
    /* 存储损坏时退回默认值 */
  }
}

function persistSidebarState() {
  try {
    window.localStorage.setItem(
      SIDEBAR.storageKey,
      JSON.stringify({ width: sidebarState.width, collapsed: sidebarState.collapsed })
    );
  } catch {
    /* 隐私模式下写入可能失败，忽略 */
  }
}

function clampWidth(value) {
  return Math.min(SIDEBAR.max, Math.max(SIDEBAR.min, Math.round(value)));
}

/**
 * 把当前宽度写到根节点 CSS 变量。
 * 侧边栏、标题栏品牌区、拖拽手柄全部读同一组变量，
 * 所以任何宽度下按钮都是 width:100%，无需额外同步。
 */
function applySidebarWidth() {
  const root = document.documentElement;
  const collapsedWidth = SIDEBAR.collapsed;

  root.style.setProperty('--sidebar-w', `${sidebarState.width}px`);
  // 折叠宽度同时作为按钮边长，保证按钮是正方形
  root.style.setProperty('--sidebar-w-collapsed', `${collapsedWidth}px`);
  root.style.setProperty('--sidebar-min-w', `${SIDEBAR.min}px`);
  root.style.setProperty('--sidebar-max-w', `${SIDEBAR.max}px`);
}

function setCollapsed(collapsed) {
  const app = $('#app');
  const collapseBtn = $('#collapseBtn');

  sidebarState.collapsed = Boolean(collapsed);
  app.classList.toggle('collapsed', sidebarState.collapsed);

  collapseBtn.title = sidebarState.collapsed ? '展开侧边栏' : '收起侧边栏';
  collapseBtn.setAttribute('aria-label', collapseBtn.title);
  collapseBtn.setAttribute('aria-expanded', String(!sidebarState.collapsed));

  const resizer = $('#sidebarResizer');
  if (resizer) {
    resizer.tabIndex = sidebarState.collapsed ? -1 : 0;
    resizer.setAttribute('aria-hidden', String(sidebarState.collapsed));
  }

  persistSidebarState();
}

function initSidebarResize() {
  const app = $('#app');
  const resizer = $('#sidebarResizer');
  const root = document.documentElement;

  readSidebarState();
  applySidebarWidth();
  setCollapsed(sidebarState.collapsed);

  let dragging = false;
  let startX = 0;
  let startWidth = 0;
  let activePointer = null;

  const onPointerMove = (event) => {
    if (!dragging) return;
    const next = clampWidth(startWidth + (event.clientX - startX));
    if (next === sidebarState.width) return;
    sidebarState.width = next;
    applySidebarWidth();
  };

  const finishDrag = () => {
    if (!dragging) return;
    dragging = false;
    app.classList.remove('resizing');
    root.style.removeProperty('cursor');

    if (activePointer !== null && resizer.hasPointerCapture?.(activePointer)) {
      resizer.releasePointerCapture(activePointer);
    }
    activePointer = null;

    window.removeEventListener('pointermove', onPointerMove);
    window.removeEventListener('pointerup', finishDrag);
    window.removeEventListener('pointercancel', finishDrag);

    persistSidebarState();
  };

  const beginDrag = (event) => {
    if (sidebarState.collapsed) return;
    if (event.button !== undefined && event.button !== 0) return;

    dragging = true;
    startX = event.clientX;
    startWidth = sidebarState.width;
    activePointer = event.pointerId ?? null;

    app.classList.add('resizing');
    root.style.cursor = 'col-resize';

    // 捕获指针：拖出窗口边界也不丢事件
    if (activePointer !== null) {
      try {
        resizer.setPointerCapture(activePointer);
      } catch {
        /* 某些环境不支持捕获，退化为普通监听 */
      }
    }

    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', finishDrag);
    window.addEventListener('pointercancel', finishDrag);

    event.preventDefault();
  };

  resizer.addEventListener('pointerdown', beginDrag);

  // 双击手柄：在默认宽度与当前宽度之间切换
  resizer.addEventListener('dblclick', () => {
    if (sidebarState.collapsed) return;
    sidebarState.width = sidebarState.width === 216 ? 280 : 216;
    applySidebarWidth();
    persistSidebarState();
  });

  // 键盘可达：方向键微调，Home 回到最小，End 到最大
  resizer.addEventListener('keydown', (event) => {
    if (sidebarState.collapsed) return;

    const keys = {
      ArrowLeft: -SIDEBAR.step,
      ArrowRight: SIDEBAR.step
    };

    if (event.key in keys) {
      event.preventDefault();
      sidebarState.width = clampWidth(sidebarState.width + keys[event.key]);
      applySidebarWidth();
      persistSidebarState();
      return;
    }

    if (event.key === 'Home') {
      event.preventDefault();
      sidebarState.width = SIDEBAR.min;
      applySidebarWidth();
      persistSidebarState();
    } else if (event.key === 'End') {
      event.preventDefault();
      sidebarState.width = SIDEBAR.max;
      applySidebarWidth();
      persistSidebarState();
    }
  });
}

export { initSidebarResize };
export { applySidebarWidth };
export { setCollapsed };
