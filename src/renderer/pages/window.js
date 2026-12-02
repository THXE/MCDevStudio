/**
 * 窗口控制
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
import { RUNTIME } from '../data.js';
import { ILLEGAL_FOLDER, NS_RULE } from '../core/validation.js';

function initWindowControls() {
  const collapseBtn = $('#collapseBtn');

  collapseBtn.addEventListener('click', () => {
    ctx.call('sidebar', 'setCollapsed', !sidebarState.collapsed);
  });

  $('#winMin').addEventListener('click', () => window.mcdev?.window.minimize());
  $('#winMax').addEventListener('click', () => window.mcdev?.window.toggleMaximize());
  $('#winClose').addEventListener('click', () => window.mcdev?.window.close());

  const applyMaxIcon = (maximized) => {
    const use = $('#winMaxIcon use');
    if (use) use.setAttribute('href', maximized ? '#i-restore' : '#i-square');
    $('#winMax').title = maximized ? '还原' : '最大化';
  };

  window.mcdev?.window.isMaximized().then(applyMaxIcon);
  window.mcdev?.window.onState((payload) => applyMaxIcon(payload.maximized));

  window.mcdev?.app.info().then((info) => {
    RUNTIME.version = info.version;
    RUNTIME.electron = info.electron;
    $('#aboutVersion').textContent = info.version;
    $('#aboutRuntime').textContent = `Electron ${info.electron}`;
  });
}

export { initWindowControls };
