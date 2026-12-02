/**
 * 页面切换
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

function goPage(page) {
  state.page = page;

  $$('.nav-item[data-page]').forEach((item) => {
    item.classList.toggle('active', item.dataset.page === page);
  });

  $$('.page').forEach((node) => {
    node.hidden = node.id !== `page-${page}`;
  });

  const body = $(`#page-${page} .page-body`);
  if (body) body.scrollTop = 0;

  if (page === 'home') ctx.call('home', 'renderHome');
  if (page === 'dev') ctx.call('dev', 'renderProjects');
  if (page === 'templates') ctx.call('templates', 'renderTemplates');
  if (page === 'game') ctx.call('game', 'renderGames');

  // 切页时若下载弹窗还开着（或已关），把进度订阅收掉，避免监听泄漏
  const downloadOverlay = $('#modal-download');
  if (!downloadOverlay || downloadOverlay.hidden) ctx.call('downloadOrb', 'closeDownloadModal');
}

function initNav() {
  $$('.nav-item[data-page]').forEach((item) => {
    item.addEventListener('click', () => goPage(item.dataset.page));
  });

  document.addEventListener('click', (event) => {
    const goto = event.target.closest('[data-goto]');
    if (goto) {
      goPage(goto.dataset.goto);
      return;
    }
  });
}

export { initNav };
export { goPage };
