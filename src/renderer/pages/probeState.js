/**
 * 截图/探针用的确定性界面态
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
import { state, ctx, probe } from '../core/context.js';
import { humanError } from '../core/errors.js';
import { PROJECTS, WORLDS, CONFIG } from '../data.js';
import { ILLEGAL_FOLDER, NS_RULE } from '../core/validation.js';

function stubSignedState() {
  state.auth = {
    state: 'signed',
    user: { nickname: '示例开发者', id: '10086', email: 'dev@example.com' }
  };
  // 桩状态互相之间必须完全独立：上一条用例可能把运行态留在 downloading
  state.download.running = false;
  state.download.progress = null;
  const progress = $('#mdProgress');
  if (progress) progress.innerHTML = '';
  state.download.packages = [
    {
      version: '3.10.0.452001',
      patchUrl: 'https://x19.gdl.netease.com/Win64/patch.json',
      zipUrl: 'https://x19.gdl.netease.com/Win64/patch.zip',
      patchMd5: '0123456789abcdef0123456789abcdef',
      architecture: 'x64',
      clientType: 'opengl',
      channels: ['stable', 'beta'],
      size: 1593835520
    },
    {
      version: '3.10.0.450112',
      patchUrl: 'https://x19.gdl.netease.com/Win64/patch.json',
      zipUrl: 'https://x19.gdl.netease.com/Win64/patch.zip',
      patchMd5: '0123456789abcdef0123456789abcdef',
      architecture: 'x64',
      clientType: 'haldra',
      channels: ['test'],
      size: 0
    },
    {
      version: '3.9.0.420447',
      patchUrl: 'https://g79.gdl.netease.com/Win32/patch.json',
      zipUrl: 'https://g79.gdl.netease.com/Win32/patch.zip',
      patchMd5: '0123456789abcdef0123456789abcdef',
      architecture: 'x86',
      clientType: 'opengl',
      channels: [],
      size: 1472720000
    }
  ];
  // 稳定指针故意指向第二条：与最新数值版本不同，用于核对两者被区分表达
  state.download.stableVersion = '3.10.0.450112';
  state.download.skipped = 0;
  state.download.catalogState = 'ready';
  state.download.catalogError = '';
  state.download.version = '3.10.0.452001';
  state.config.gameInstallRoot = state.config.gameInstallRoot || 'D:\\MinecraftPE_Netease';
  ctx.call('login', 'syncAccount');
  ctx.call('download', 'renderDownloadVersions');
}

/* ============================================================
   开发者数据的确定性界面态（截图与探针用）
   结构与 devstats:overview 的返回值一致；真实运行时不会走到这里。
   ============================================================ */

const DEVSTATS_STUB_OK = {
  state: 'ok',
  message: '',
  fetchedAt: 0,
  overview: {
    dayDiamondDiff: 1840,
    dayDownloadDiff: 326,
    monthDiamondDiff: 9650,
    monthDownloadDiff: 1742,
    // 收益涨（1840 > 1632）、下载跌（326 < 351）：一张截图同时覆盖红涨与绿跌两种徽标
    yesterdayDiamond: 1632,
    yesterdayDownload: 351,
    thisMonthDiamond: 48260,
    thisMonthDownload: 9184,
    lastMonthDiamond: 41375,
    lastMonthDownload: 8302,
    days14AverageDiamond: 1486,
    days14AverageDownload: 271,
    days14TotalDiamond: 20804,
    days14TotalDownload: 3794
  }
};

const DEVSTATS_STUB_ERROR = {
  state: 'error',
  message: '开发者数据接口返回 HTTP 502',
  fetchedAt: 0,
  overview: null
};

/**
 * 基准为 0 的真实形态（取自实机截图）：
 * 昨日收益与下载都是 0，当日增量为负。此时既没有可比百分比，
 * 也不该把主数值再抄一遍当差额——回归用，防止「↘ -479」这种重复负号回来。
 */
const DEVSTATS_STUB_ZERO_BASE = {
  state: 'ok',
  message: '',
  fetchedAt: 0,
  overview: {
    dayDiamondDiff: -479,
    dayDownloadDiff: -8,
    monthDiamondDiff: -2100,
    monthDownloadDiff: -165,
    yesterdayDiamond: 0,
    yesterdayDownload: 0,
    thisMonthDiamond: 12100,
    thisMonthDownload: 249,
    lastMonthDiamond: 14200,
    lastMonthDownload: 414,
    days14AverageDiamond: 479,
    days14AverageDownload: 8,
    days14TotalDiamond: 6700,
    days14TotalDownload: 111
  }
};

const DEVSTATS_STUB_EXPIRED = {
  state: 'expired',
  message: '',
  fetchedAt: 0,
  overview: null
};

/** 把桩数据落到 state 并刷新区块；时间取「刚刚」，避免截图出现随机文案 */
function applyDevStatsStub(stub) {
  state.devstats = {
    state: stub.state,
    message: stub.message,
    fetchedAt: stub.state === 'ok' ? Date.now() : 0,
    overview: stub.overview,
    loading: false
  };
  ctx.call('home', 'renderDevStats');
}

/* ============================================================
   模板的确定性界面态（截图与探针用）
   结构与 template:list 返回的模板条目一致；真实运行时不会走到这里。
   ============================================================ */

const TEMPLATE_STUB_LIST = [
  {
    id: 'builtin:blank',
    name: '空白模组',
    description: '',
    source: 'builtin',
    path: 'D:\\Development\\MCDevStudio\\templates\\blank',
    projectRootName: 'MCDEVS_PROJECTNAME',
    createdAt: '',
    packs: [
      { kind: 'behavior', uuid: '5a2c9c82-4149-4ff4-b72d-27e021360a9b' },
      { kind: 'resource', uuid: '8f1a2c74-3c0b-4d61-9a12-6b0d5e21c334' }
    ]
  },
  {
    id: 'builtin:item',
    name: '物品扩展',
    description: '',
    source: 'builtin',
    path: 'D:\\Development\\MCDevStudio\\templates\\item',
    projectRootName: 'MCDEVS_PROJECTNAME',
    createdAt: '',
    packs: [
      { kind: 'behavior', uuid: 'c4e81b23-96f2-4a70-b5d8-13e7a9f0c845' },
      { kind: 'resource', uuid: '7d0f2a85-1b3c-49e6-a742-58c1d9b40f27' }
    ]
  },
  {
    id: '3f7a1b90-2c48-4d51-9e6a-1b8f4d2c7a03',
    name: '我的模组骨架',
    description: '',
    source: 'import',
    path: 'C:\\Users\\Administrator\\AppData\\Local\\MCDevStudio\\templates\\3f7a1b90',
    projectRootName: 'MCDEVS_PROJECTNAME',
    createdAt: '2026-11-28T09:12:00Z',
    packs: [
      { kind: 'behavior', uuid: '9a3c5e17-2d48-4f61-8b03-6e2f7a1d5c98' },
      { kind: 'resource', uuid: '1e6b8d34-7c25-4a09-9f81-2b4d6e8a0c73' }
    ]
  },
  {
    id: 'b16d2f47-8a03-4c95-b7e1-52c9d0a4f816',
    name: '螃蟹 模板',
    description: '',
    source: 'project',
    path: 'C:\\Users\\Administrator\\AppData\\Local\\MCDevStudio\\templates\\b16d2f47',
    projectRootName: 'MCDEVS_PROJECTNAME',
    createdAt: '2026-11-29T02:40:00Z',
    packs: [
      { kind: 'behavior', uuid: '2b7f9a41-58ce-4b09-8d31-7f4a6c2e9d10' },
      { kind: 'resource', uuid: '8f1a2c74-3c0b-4d61-9a12-6b0d5e21c334' }
    ]
  },
  {
    // 损坏形态：模板目录被外部删掉，内核仍返回条目但 packs 为空（契约 4.1）
    id: 'd9c4e018-5b72-4a36-8f10-6e2b7d3a9c54',
    name: '被外部删掉的模板',
    description: '',
    source: 'import',
    path: 'C:\\Users\\Administrator\\AppData\\Local\\MCDevStudio\\templates\\d9c4e018',
    projectRootName: 'MCDEVS_PROJECTNAME',
    createdAt: '2026-11-20T11:05:00Z',
    packs: []
  }
];

function stubTemplatesState() {
  state.templates = TEMPLATE_STUB_LIST.map((item) => ({ ...item, packs: [...item.packs] }));
  state.templatesError = '';
  state.templatesLoaded = true;
  ctx.call('templates', 'renderTemplates');
  ctx.call('templates', 'renderTemplateOptions');
}

/* ============================================================
   README 截图用的数据覆盖

   为什么要它：README 截图要公开，首页/开发页/游戏页里的项目名、
   存档名、安装路径都来自本机真实数据，直接截会把用户的东西带出去。
   这里提供一条**只在自动化里走的**覆盖通道：截图脚本把一份虚构数据
   交给 MC_SHOT_STUB，界面按它重绘。

   两条硬约束：
   ① 真实运行永远不触发——只有显式调用 window.MC_SHOT_STUB 才会生效；
   ② 内核数据可能比截图脚本**晚**到（loadFromCore 是异步的），
      所以覆盖必须能被「重新应用」，否则真实数据会把虚构数据盖回去，
      截图里又出现真名。因此 loadFromCore 结束时若发现已有覆盖数据，
      会再应用一次。
   ============================================================ */



/**
 * 把覆盖数据落到 state 并重绘受影响的区域。
 *
 * 只重绘被覆盖到的区域：没覆盖的字段保持原样，避免把真实数据也一起冲掉。
 */
function applyShotStubData() {
  const stub = probe.shotStubData;
  if (!stub) return;

  if (stub.projects) state.projects = stub.projects.map((item) => ({ ...item }));
  if (stub.worlds) state.worlds = stub.worlds.map((item) => ({ ...item }));
  if (stub.games) state.games = stub.games.map((item) => ({ ...item }));
  if (stub.config) Object.assign(state.config, stub.config);
  if (stub.auth) {
    state.auth = { ...stub.auth };
    ctx.call('login', 'syncAccount');
  }
  if (stub.templates) {
    state.templates = stub.templates.map((item) => ({ ...item, packs: [...(item.packs || [])] }));
    state.templatesError = '';
    state.templatesLoaded = true;
    ctx.call('templates', 'renderTemplates');
    ctx.call('templates', 'renderTemplateOptions');
  }
  if (stub.devstats) applyDevStatsStub(DEVSTATS_STUB_OK);
  if (stub.theme) ctx.call('settings', 'applyTheme', stub.theme);

  // 清掉在覆盖生效之前弹出的通知：比如本机已登录时启动弹的「登录成功」，
  // 它带着真实会话的痕迹，留在公开截图里不合适。
  const toastHost = document.getElementById('toasts');
  if (toastHost) toastHost.innerHTML = '';

  ctx.call('home', 'renderHome');
  ctx.call('dev', 'renderProjects');
  ctx.call('game', 'renderGames');
  ctx.call('download', 'renderDownloadVersions');

  // 开测弹窗若已经打开，要用覆盖后的项目与存档重新填一遍：
  // 弹窗标题、版本下拉、世界列表、加载模组列表都是打开那一刻的数据，
  // 不重填就会留着真实项目名（截图里最明显的一处泄漏）。
  const testOverlay = document.getElementById('modal-test');
  if (testOverlay && !testOverlay.hidden && state.projects.length > 0) {
    ctx.call('testModal', 'openTest', state.projects[0].id);
  }

  // 新建项目弹窗的「存放位置」是打开那一刻从配置里取的，
  // 覆盖配置之后要同步过去，否则会留着真实的项目存放目录。
  const npModal = document.getElementById('modal-newproject');
  if (npModal && !npModal.hidden) {
    const location = document.getElementById('npLocation');
    if (location) location.value = state.config.projectRoot || '';
  }
}

/**
 * 覆盖当前界面数据（截图/自动化专用）。
 * @param {{projects?:Array, worlds?:Array, games?:Array, config?:object,
 *          auth?:object, templates?:Array, devstats?:boolean, theme?:string}} data
 * @returns {boolean}
 */
window.MC_SHOT_STUB = function apply(data) {
  probe.shotStubData = data || {};
  applyShotStubData();
  return true;
};

/* 供截图/自动化调用 */
window.MC_TEST = function apply(target) {  switch (target) {
    case 'home':
      ctx.call('navigation', 'goPage', 'home');
      return 'home';
    case 'home-devstats':
      // 开发者数据「有数据」态：用与 IPC 返回结构完全一致的示例值，
      // 不依赖网络与登录，只用于核对排版。
      stubSignedState();
      applyDevStatsStub(DEVSTATS_STUB_OK);
      ctx.call('navigation', 'goPage', 'home');
      return 'home-devstats';
    case 'home-devstats-dark':
      // 暗色下的开发者数据：仅用于核对趋势色在暗底的对比度与图标底是否发灰
      stubSignedState();
      applyDevStatsStub(DEVSTATS_STUB_OK);
      ctx.call('settings', 'applyTheme', 'dark');
      ctx.call('navigation', 'goPage', 'home');
      return 'home-devstats-dark';
    case 'home-devstats-zero-base':
      // 昨日为 0、当日增量为负的真实形态：不应出现涨跌徽标，
      // 更不应把主数值再抄一遍当差额（回归用例）
      stubSignedState();
      applyDevStatsStub(DEVSTATS_STUB_ZERO_BASE);
      ctx.call('navigation', 'goPage', 'home');
      return 'home-devstats-zero-base';
    case 'home-devstats-error':
      stubSignedState();
      applyDevStatsStub(DEVSTATS_STUB_ERROR);
      ctx.call('navigation', 'goPage', 'home');
      return 'home-devstats-error';
    case 'home-devstats-expired':
      // 未登录态：区块给出去登录入口，而不是空白或假数据
      applyDevStatsStub(DEVSTATS_STUB_EXPIRED);
      ctx.call('navigation', 'goPage', 'home');
      return 'home-devstats-expired';
    case 'confirm-danger':
      // 危险操作确认框（实心红按钮），用于核对与 primary 的视觉层级
      askConfirm({
        title: '删除项目',
        body: '将从磁盘永久删除「示例项目」的整个目录：D:\\MCProjects\\Example。其中的行为包、资源包与脚本会一并删除，无法恢复。',
        okLabel: '永久删除',
        danger: true,
        onOk: () => {}
      });
      return 'confirm-danger';
    case 'confirm-plain':
      askConfirm({
        title: '从列表移除',
        body: '「示例项目」将从项目列表移除，磁盘上的目录与文件保持不动，之后仍可通过「导入项目」加回来。',
        okLabel: '移除',
        onOk: () => {}
      });
      return 'confirm-plain';
    case 'dev':
      ctx.call('navigation', 'goPage', 'dev');
      return 'dev';
    case 'templates':
      ctx.call('navigation', 'goPage', 'templates');
      return 'templates';
    case 'templates-stub': {
      // 三种来源 + 一种损坏形态：用于核对徽标、包数量文案与删除入口的有无。
      // 损坏条目的 packs 为空数组，是契约 4.1 的合法返回形态，不是异常数据。
      stubTemplatesState();
      ctx.call('navigation', 'goPage', 'templates');
      return 'templates-stub';
    }
    case 'templates-empty':
      state.templates = [];
      state.templatesError = '';
      state.templatesLoaded = true;
      ctx.call('templates', 'renderTemplates');
      ctx.call('templates', 'renderTemplateOptions');
      ctx.call('navigation', 'goPage', 'templates');
      return 'templates-empty';
    case 'templates-error':
      state.templates = [];
      state.templatesError = '业务内核未启动';
      state.templatesLoaded = true;
      ctx.call('templates', 'renderTemplates');
      ctx.call('templates', 'renderTemplateOptions');
      ctx.call('navigation', 'goPage', 'templates');
      return 'templates-error';
    case 'templates-dark':
      stubTemplatesState();
      ctx.call('settings', 'applyTheme', 'dark');
      ctx.call('navigation', 'goPage', 'templates');
      return 'templates-dark';
    case 'dev-hover': {
      ctx.call('navigation', 'goPage', 'dev');
      const card = document.querySelector('.pcard');
      if (card) card.classList.add('ctx');
      return 'dev-hover';
    }
    case 'game':
      ctx.call('navigation', 'goPage', 'game');
      return 'game';
    case 'settings':
      ctx.call('navigation', 'goPage', 'settings');
      return 'settings';
    case 'modal-newproject':
      ctx.call('navigation', 'goPage', 'dev');
      ctx.call('newProject', 'openNewProjectModal');
      return 'modal-newproject';
    case 'modal-newproject-templates':
      // 模板下拉的「有可用模板」态：用于核对首项内置、来源后缀与损坏项被排除。
      // 来源后缀与卡片徽标是两套文案，必须分别核对。
      stubTemplatesState();
      ctx.call('navigation', 'goPage', 'dev');
      ctx.call('newProject', 'openNewProjectModal');
      return 'modal-newproject-templates';
    case 'modal-tplimport':
      stubTemplatesState();
      ctx.call('navigation', 'goPage', 'templates');
      ctx.call('templates', 'openTemplateImportModal');
      return 'modal-tplimport';
    case 'modal-tplfromproject':
      stubTemplatesState();
      ctx.call('navigation', 'goPage', 'templates');
      ctx.call('templates', 'openTemplateFromProjectModal');
      return 'modal-tplfromproject';
    case 'modal-importproject':
      ctx.call('navigation', 'goPage', 'dev');
      ctx.call('dev', 'resetImportProject');
      openOverlay('modal-importproject');
      return 'modal-importproject';
    case 'modal-test':
      ctx.call('testModal', 'openTest', state.projects[0].id);
      return 'modal-test';
    case 'modal-world':
      ctx.call('testModal', 'openTest', state.projects[0].id);
      ctx.call('worldModal', 'openWorldModal');
      return 'modal-world';
    case 'modal-export-project':
      // 导出弹窗（项目模式）：供截图/探针核对表单布局与默认文件名
      ctx.call('exportModal', 'openExportModal', { mode: 'project', project: state.projects[0] });
      return 'modal-export-project';
    case 'modal-export-world': {
      // 导出弹窗（世界模式）：取第一个世界，没有则退回 stub，
      // 保证截图入口在任何数据状态下都能打开，不因数据空而失败。
      const firstWorld = state.worlds[0];
      if (!firstWorld) return 'modal-export-world:no-world';
      ctx.call('exportModal', 'openExportModal', { mode: 'world', world: firstWorld });
      return 'modal-export-world';
    }
    case 'modal-download':
      ctx.call('navigation', 'goPage', 'game');
      ctx.call('downloadOrb', 'openDownloadModal');
      return 'modal-download';
    case 'modal-login':
      openOverlay('modal-login');
      return 'modal-login';
    case 'login-challenge':
      // 等待安全验证态：真实 447 才有，这里给截图/探针一个确定性界面态。
      // 真实链路是 auth.changed 推送 challenge，所以走 applyAuthState 才与线上一致。
      ctx.call('login', 'applyAuthState', { state: 'challenge', user: null });
      openOverlay('modal-login');
      ctx.call('login', 'setLoginPhase', 'challenge');
      return 'login-challenge';
    case 'login-signed':
      // 已登录态：侧边栏与设置页账号区
      stubSignedState();
      ctx.call('navigation', 'goPage', 'settings');
      return 'login-signed';
    case 'login-expired':
      ctx.call('login', 'applyAuthState', {
        state: 'expired',
        user: { nickname: '示例开发者', id: '10086', email: 'dev@example.com' }
      });
      ctx.call('navigation', 'goPage', 'settings');
      return 'login-expired';
    case 'modal-download-signed':
      // 已登录 + 有清单：版本选项、稳定指针区分、可下载按钮
      stubSignedState();
      ctx.call('navigation', 'goPage', 'game');
      openOverlay('modal-download');
      ctx.call('download', 'renderDownloadVersions');
      return 'modal-download-signed';
    case 'modal-download-progress':
      // 下载中：进度条 + 阶段文案 + 已下载/总量，按钮变「取消」
      stubSignedState();
      ctx.call('navigation', 'goPage', 'game');
      openOverlay('modal-download');
      ctx.call('download', 'renderDownloadVersions');
      state.download.running = true;
      ctx.call('download', 'renderDownloadProgress', {
        stage: 'download',
        version: state.download.version,
        received: 486539264,
        total: 1593835520,
        fraction: 0.3053,
        message: ''
      });
      ctx.call('download', 'renderDownloadAction');
      return 'modal-download-progress';
    case 'modal-download-nostable':
      // 清单没有 stable_x64 时 stableVersion 为 null（契约 3.5 允许），
      // 界面必须如实说明，不能拿最新数值版本冒充稳定版
      stubSignedState();
      state.download.stableVersion = null;
      ctx.call('navigation', 'goPage', 'game');
      openOverlay('modal-download');
      ctx.call('download', 'renderDownloadVersions');
      return 'modal-download-nostable';
    case 'modal-download-error':
      // 清单拉取失败：明确提示，不显示假数据
      stubSignedState();
      state.download.packages = [];
      state.download.version = '';
      state.download.catalogState = 'error';
      state.download.catalogError = '账号不存在或当前无法登录，请确认账号后重试（ret=806）';
      ctx.call('navigation', 'goPage', 'game');
      openOverlay('modal-download');
      ctx.call('download', 'renderDownloadVersions');
      return 'modal-download-error';
    case 'dev-dark':
      ctx.call('settings', 'applyTheme', 'dark');
      ctx.call('navigation', 'goPage', 'dev');
      return 'dev-dark';
    case 'appearance-dark':
      $('#setTheme').value = 'dark';
      ctx.call('settings', 'applyTheme', 'dark');
      ctx.call('navigation', 'goPage', 'settings');
      $$('#settingsNav button').forEach((node) => {
        node.classList.toggle('active', node.dataset.pane === 'appearance');
      });
      $$('.pane').forEach((pane) => {
        pane.hidden = pane.id !== 'pane-appearance';
      });
      return 'appearance-dark';
    case 'appearance-light':
      $('#setTheme').value = 'light';
      ctx.call('settings', 'applyTheme', 'light');
      ctx.call('navigation', 'goPage', 'settings');
      $$('#settingsNav button').forEach((node) => {
        node.classList.toggle('active', node.dataset.pane === 'appearance');
      });
      $$('.pane').forEach((pane) => {
        pane.hidden = pane.id !== 'pane-appearance';
      });
      return 'appearance-light';
    case 'collapsed':
      ctx.call('navigation', 'goPage', 'dev');
      ctx.call('sidebar', 'setCollapsed', true);
      return 'collapsed';
    case 'sidebar-narrow':
      ctx.call('navigation', 'goPage', 'dev');
      ctx.call('sidebar', 'setCollapsed', false);
      sidebarState.width = 168;
      ctx.call('sidebar', 'applySidebarWidth');
      return 'sidebar-narrow';
    case 'sidebar-wide':
      ctx.call('navigation', 'goPage', 'dev');
      ctx.call('sidebar', 'setCollapsed', false);
      sidebarState.width = 300;
      ctx.call('sidebar', 'applySidebarWidth');
      return 'sidebar-wide';
    case 'sidebar-hover':
      ctx.call('navigation', 'goPage', 'dev');
      ctx.call('sidebar', 'setCollapsed', false);
      sidebarState.width = 216;
      ctx.call('sidebar', 'applySidebarWidth');
      document.querySelectorAll('.nav-item').forEach((node, i) => {
        if (i === 1) node.classList.add('force-hover');
      });
      return 'sidebar-hover';
    case 'settings-dev':
      ctx.call('navigation', 'goPage', 'settings');
      $$('#settingsNav button').forEach((node) => {
        node.classList.toggle('active', node.dataset.pane === 'dev');
      });
      $$('.pane').forEach((pane) => {
        pane.hidden = pane.id !== 'pane-dev';
      });
      return 'settings-dev';
    case 'tooltip': {
      ctx.call('navigation', 'goPage', 'dev');
      ctx.call('newProject', 'openNewProjectModal');
      const hint = document.querySelector('#modal-newproject .hint');
      if (hint) {
        const rect = hint.getBoundingClientRect();
        hint.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, clientX: rect.left, clientY: rect.top }));
      }
      return 'tooltip';
    }
    case 'settings-appearance':
      ctx.call('navigation', 'goPage', 'settings');
      $$('#settingsNav button').forEach((node) => {
        node.classList.toggle('active', node.dataset.pane === 'appearance');
      });
      $$('.pane').forEach((pane) => {
        pane.hidden = pane.id !== 'pane-appearance';
      });
      return 'settings-appearance';
    case 'settings-about':
      ctx.call('navigation', 'goPage', 'settings');
      $$('#settingsNav button').forEach((node) => {
        node.classList.toggle('active', node.dataset.pane === 'about');
      });
      $$('.pane').forEach((pane) => {
        pane.hidden = pane.id !== 'pane-about';
      });
      return 'settings-about';
    case 'menu':
      ctx.call('navigation', 'goPage', 'dev');
      ctx.call('dev', 'openProjectMenu', state.projects[0], 420, 220, document.querySelector('.pcard'));
      return 'menu';
    default:
      return 'unknown';
  }
};

export { applyShotStubData };
