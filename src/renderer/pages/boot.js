/**
 * 初始化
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

function boot() {
  ctx.call('window', 'initWindowControls');
  ctx.call('sidebar', 'initSidebarResize');
  ctx.call('navigation', 'initNav');
  ctx.call('dev', 'initDevPage');
  ctx.call('templates', 'initTemplatesPage');
  ctx.call('dev', 'initProjectMenu');
  ctx.call('game', 'initGamePage');
  ctx.call('testSession', 'initTestModal');
  ctx.call('worldModal', 'initWorldModal');
  ctx.call('importGame', 'initImportModal');
  ctx.call('exportModal', 'initExportModal');
  ctx.call('downloadOrb', 'initDownloadModal');
  ctx.call('downloadOrb', 'initDownloadOrb');
  ctx.call('home', 'initDevStats');
  ctx.call('login', 'initLoginModal');
  ctx.call('projectConfig', 'initConfigModal');
  ctx.call('newProject', 'initNewProjectModal');
  ctx.call('dev', 'initImportProjectModal');
  ctx.call('settings', 'initSettings');
  ctx.call('globalEvents', 'initGlobalEvents');
  initTooltips();
  bindConfirm();

  // 主窗口启动时以自己的配置为准，并推送给主进程（子窗口据此继承）
  document.documentElement.dataset.theme = state.config.theme === 'dark' ? 'dark' : 'light';
  document.documentElement.dataset.reduceMotion = String(Boolean(state.config.reduceMotion));
  document.documentElement.style.colorScheme =
    state.config.theme === 'dark' ? 'dark' : 'light';
  ctx.call('settings', 'pushAppearance');

  // 先用内核未就绪时的空态渲染一次，避免首屏空白；随后用真实数据覆盖
  ctx.call('login', 'syncAccount');
  ctx.call('settings', 'syncSettings');
  ctx.call('home', 'renderHome');
  ctx.call('dev', 'renderProjects');
  ctx.call('game', 'renderGames');
  ctx.call('templates', 'renderTemplates');
  ctx.call('templates', 'renderTemplateOptions');
  ctx.call('download', 'renderDownloadVersions');
  $('#mdRoot').value = state.config.gameInstallRoot || '';
  $('#setGameRoot').value = state.config.gameInstallRoot || '';

  // 登录态：启动拉一次，之后靠 auth.changed 推送
  ctx.call('login', 'initAuthState');

  // 下载进度：全局订阅一次。悬浮球要在弹窗关闭后继续更新，
  // 所以不能像以前那样「开弹窗才订阅、关弹窗就退订」。
  ctx.call('download', 'subscribeDownloadProgress');
  ctx.call('downloadOrb', 'renderDownloadOrb');

  // 拉取真实数据
  ctx.call('loadCore', 'loadFromCore');

  // 软件重启后可能仍有游戏在跑（会话由内核持有），启动即对齐一次
  ctx.call('testSession', 'refreshTestSession');
}

export { boot };
