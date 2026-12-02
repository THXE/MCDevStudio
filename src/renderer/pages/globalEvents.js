/**
 * 全局事件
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

function initGlobalEvents() {
  // 弹窗开关
  document.addEventListener('click', (event) => {
    const opener = event.target.closest('[data-open]');
    if (opener) {
      const target = opener.dataset.open;
      // 开测弹窗必须走 openTest：它负责选项目、选版本、选世界，
      // 还要按内核会话状态渲染「运行中」。直接 openOverlay 会跳过这些。
      if (target === 'modal-test') {
        ctx.call('testModal', 'openTest', opener.dataset.project || state.test.projectId || undefined);
      } else if (target === 'modal-newproject') ctx.call('newProject', 'openNewProjectModal');
      else if (target === 'modal-world') ctx.call('worldModal', 'openWorldModal');
      else if (target === 'modal-download') ctx.call('downloadOrb', 'openDownloadModal');
      else openOverlay(target);
      return;
    }

    const closer = event.target.closest('[data-close]');
    if (closer) {
      const overlay = closer.closest('.overlay');
      closeOverlay(overlay);
      // 开测弹窗关掉后没必要继续核对运行态
      if (overlay && overlay.id === 'modal-test') ctx.call('testSession', 'stopTestPolling');
      // 下载弹窗关掉就取消进度订阅，避免监听在后台堆积
      if (overlay && overlay.id === 'modal-download') ctx.call('downloadOrb', 'closeDownloadModal');
    }
  });

  // 弹窗关闭只有三种显式途径：× 按钮、取消按钮、Esc。
  //
  // 之前还绑过「点遮罩空白处关闭」（overlay 的 mousedown + event.target === overlay）。
  // 已移除：本项目 8 个弹窗里有 5 个是重表单（新建项目、导入项目、开发测试、
  // 项目配置、下载游戏），手滑点偏就会静默丢弃已填内容，且没有任何二次确认。
  // 保留 Esc 已足够满足「想快速退出」的诉求，而误触代价小得多。
  //
  // 注意：这里**不要**再加回遮罩点击关闭，除非同时给重表单弹窗做草稿保护。
  // $$('.overlay').forEach((overlay) => {
  //   overlay.addEventListener('mousedown', ...);
  // });

  window.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    if (menuIsOpen() || !$('#userMenu').hidden) {
      closeMenus();
      $$('.pcard').forEach((node) => node.classList.remove('ctx'));
      menuProject = null;
      return;
    }

    // 导出弹窗要单独拦：closeTopOverlay 是通用路径，会直接关掉 overlay 并出栈，
    // 完全绕过 closeExportModal 的 running 守卫。打包中若被 Esc 关掉，任务仍在
    // 内核侧跑，用户却没了进度视图与取消入口，重开还会被 openExportModal 挡住。
    // 这里按 Esc 的语义处理：打包中等同「取消导出」，其余时候正常关闭。
    const exportOverlay = $('#modal-export');
    if (exportOverlay && !exportOverlay.hidden) {
      event.preventDefault();
      ctx.call('exportModal', 'requestCloseExport', { allowCancel: true });
      return;
    }

    if (closeTopOverlay()) {
      // Esc 关掉的是最上层弹窗；如果开测弹窗已经不可见就停掉轮询
      const testOverlay = $('#modal-test');
      if (!testOverlay || testOverlay.hidden) ctx.call('testSession', 'stopTestPolling');
      const downloadOverlay = $('#modal-download');
      if (!downloadOverlay || downloadOverlay.hidden) ctx.call('downloadOrb', 'closeDownloadModal');
      return;
    }
  });

  document.addEventListener('mousedown', (event) => {
    if (event.target.closest('#userMenu') || event.target.closest('#sideUser')) return;
    const userMenu = $('#userMenu');
    if (userMenu && !userMenu.hidden) userMenu.hidden = true;
  });

  window.addEventListener('contextmenu', (event) => {
    if (event.target.closest('input, textarea, .console')) return;
    event.preventDefault();
  });
}

export { initGlobalEvents };
