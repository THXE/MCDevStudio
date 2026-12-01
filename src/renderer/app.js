/* ============================================================
   app.js — 主窗口渲染与交互
   ============================================================ */

import {
  GAME_VERSIONS,
  PROJECTS,
  WORLDS,
  CONFIG,
  ENGINE_OPTIONS,
  RUNTIME
} from './data.js';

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
} from './ui.js';

import { api, describeError } from './api.js';

import { keyLabel, virtualKeyOf } from './keys.js';

/* ============================================================
   校验规则（新建 / 导入 / 项目配置三处共用，避免各写一份）
   ============================================================ */

/** 目录名不允许空格与文件系统非法字符 */
const ILLEGAL_FOLDER = /[\s\\/:*?"<>|]/;

/** 命名空间：与内核 validate_namespace 对齐，不允许数字开头 */
const NS_RULE = /^[a-z_][a-z0-9_]*$/;

/**
 * 面向用户的错误文案。
 *
 * 主进程 IPC 抛出的错误会被 Electron 包一层
 * "Error invoking remote method 'auth:login': Error: UrsError: ..."，
 * 后半段的 UrsError / McsError / InstallError 是主进程自定义错误类的类名，
 * 都属内部实现细节。这里只剥前缀，真正的可读信息原样保留，不改任何判定逻辑。
 */
function humanError(error) {
  const text = String(describeError(error) || '操作失败');
  return text
    .replace(/^Error invoking remote method '[^']*':\s*(?:Error:\s*)?/, '')
    .replace(/^[A-Za-z_$][\w$]*Error:\s*/, '');
}

/* ============================================================
   全局状态
   ============================================================ */

const state = {
  page: 'home',
  devFilter: 'all',
  devQuery: '',
  gameFilter: 'all',
  projects: PROJECTS.map((item) => ({ ...item })),
  games: GAME_VERSIONS.map((item) => ({ ...item })),
  worlds: WORLDS.map((item) => ({ ...item })),
  // 上次导出选过的目录：同一次会话里反复导出很常见，重开弹窗预填能少点两次。
  // 只存内存不落盘——它不是用户配置，重启后跟着默认值走。
  lastExportDir: '',
  // 登录态：唯一来源是主进程 auth.status / auth:changed，前端不保存示例值
  auth: { state: 'anonymous', user: null },
  config: { ...CONFIG },

  // 开发者数据：来自开发者平台「数据概览」的只读快照。
  // state 取主进程返回的 ok / expired / error，idle 表示还没拉过。
  // 数据只用于首页展示，不参与任何业务判断。
  devstats: {
    state: 'idle',
    message: '',
    fetchedAt: 0,
    overview: null,
    loading: false
  },

  // 开发测试表单
  test: {
    projectId: null,
    gameId: null,
    worldId: null,
    playerName: 'Steve',
    skin: 'steve',
    engine: 'opengl',
    // 额外勾选的模组项目 id（不含当前项目）
    extraProjectIds: [],
    // 新建世界时收集的 world_info 参数；为 null 表示沿用所选存档的原有参数
    worldOptions: null
  },

  // 下载：版本清单来自主进程 download.list，进度来自 download.onProgress
  download: {
    // 当前选中（提交给 download.start 的）版本号
    version: '',
    // download.list 返回的原始清单，空数组表示还没拉或拉失败
    packages: [],
    // 稳定指针（清单里 stable 渠道指向的版本号），与「最新数值版本」是两个概念
    stableVersion: null,
    // 因清单格式不合法被跳过的条目数，用于如实告知用户
    skipped: 0,
    // 清单状态：idle | loading | ready | empty | error
    catalogState: 'idle',
    catalogError: '',
    // 下载运行态：idle | running | done | error | cancelled
    running: false,
    progress: null
  },

  // 当前正在运行的测试会话；null 表示没有测试在跑。
  // 由内核 test.status 回填，是「同一时间只允许一个测试」的界面依据。
  testSession: null,

  // 模板列表：来自主进程 template:list（内核扫描内置目录 + 注册表）。
  // 与 projects / games 一样是「读取 → 重渲染」的纯投影，不做本地缓存副本。
  // templatesError 只表示这一次列表读取失败，与「模板本身损坏」是两件事：
  // 后者表现为单条记录 packs 为空数组（契约 4.1 的正常返回形态）。
  // templatesLoaded 区分「还没拉过」与「拉过确实为空」：boot() 会先同步渲染一次，
  // 那一次若把空列表当结论，弹窗会短暂显示「请先导入模板」这种与事实不符的提示。
  templates: [],
  templatesError: '',
  templatesLoaded: false,

  // 最近测试记录（真实事件到达后由 sidecar 推送）
  recentTests: []
};

/* ============================================================
   侧边栏：宽度状态、折叠、拖拽调整
   ============================================================ */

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

/* ============================================================
   窗口控制
   ============================================================ */

function initWindowControls() {
  const collapseBtn = $('#collapseBtn');

  collapseBtn.addEventListener('click', () => {
    setCollapsed(!sidebarState.collapsed);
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

/* ============================================================
   页面切换
   ============================================================ */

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

  if (page === 'home') renderHome();
  if (page === 'dev') renderProjects();
  if (page === 'templates') renderTemplates();
  if (page === 'game') renderGames();

  // 切页时若下载弹窗还开着（或已关），把进度订阅收掉，避免监听泄漏
  const downloadOverlay = $('#modal-download');
  if (!downloadOverlay || downloadOverlay.hidden) closeDownloadModal();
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

/* ============================================================
   首页
   ============================================================ */

function renderHome() {
  const projectCount = state.projects.length;
  const gameCount = state.games.length;
  const worldCount = state.worlds.length;
  const defaultGame = state.games.find((item) => item.default);

  $('#statProjects').innerHTML = `${projectCount}<span class="stat-unit">个</span>`;
  $('#statGames').innerHTML = `${gameCount}<span class="stat-unit">个</span>`;
  $('#statWorlds').innerHTML = `${worldCount}<span class="stat-unit">个</span>`;
  $('#statDefault').textContent = defaultGame ? defaultGame.version : '未设置';

  $('#navDevCount').textContent = String(projectCount);
  $('#navGameCount').textContent = String(gameCount);

  // 问候语按时间变化，不使用"欢迎回来"这类空话
  const hour = new Date().getHours();
  const greeting = hour < 6 ? '凌晨好' : hour < 12 ? '上午好' : hour < 18 ? '下午好' : '晚上好';
  $('#heroGreeting').textContent = state.auth.user ? `${greeting} ${state.auth.user.nickname}` : greeting;

  const pluginLine = state.auth.state === 'signed'
    ? '已连接开发者账号，可下载版本与导出作品。'
    : '未登录开发者账号，下载功能需先登录。';
  $('#heroDesc').textContent = `${worldCount} 个可用存档，${gameCount} 个游戏环境。${pluginLine}`;

  // 提示条
  const notice = $('#homeNotice');
  notice.innerHTML = '';
  const brokenGame = state.games.find((item) => item.status !== 'ok');
  if (brokenGame) {
    notice.append(
      el('div', { class: 'notice', style: 'margin-top:20px' }, [
        el('span', { class: 'notice-icon' }, [icon('#i-alert')]),
        el('span', { class: 'notice-body' }, [
          el('span', { class: 'notice-title', text: `${brokenGame.version} 文件不完整` }),
          el('span', {
            class: 'notice-desc',
            text: '该环境缺少 Minecraft.Windows.exe，无法用于开发测试。'
          })
        ]),
        el('button', { class: 'btn sm', onclick: () => goPage('game') }, ['前往处理'])
      ])
    );
  }

  // 最近编辑
  const recents = $('#homeRecents');
  recents.innerHTML = '';
  [...state.projects]
    .sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt))
    .slice(0, 4)
    .forEach((project) => {
      recents.append(
        el('button', { class: 'recent', onclick: () => openTest(project.id) }, [
          el('span', { class: 'recent-glyph' }, [icon('#i-box')]),
          el('span', { class: 'recent-name', text: project.displayName }),
          el('span', { class: 'vsep' }),
          el('span', { class: 'recent-kind', text: project.type === 'mod' ? '模组' : '地图' }),
          el('span', { class: 'recent-time', text: timeAgo(project.updatedAt) }),
          el('span', { class: 'recent-go' }, [icon('#i-chevron-right')])
        ])
      );
    });

  // 最近测试
  const tests = $('#homeTests');
  tests.innerHTML = '';
  const testRows = [...state.worlds]
    .sort((a, b) => new Date(b.lastPlayedAt) - new Date(a.lastPlayedAt))
    .slice(0, 3);

  if (testRows.length === 0) {
    tests.append(el('div', { class: 'empty', style: 'padding:26px 0' }, [
      el('div', { class: 'empty-desc', text: '还没有测试记录' })
    ]));
  }

  testRows.forEach((world) => {
    const project = state.projects.find((item) => item.id === world.projectId);
    tests.append(
      el('button', { class: 'recent', onclick: () => project && openTest(project.id) }, [
        el('span', { class: 'recent-glyph' }, [icon('#i-play')]),
        el('span', { class: 'recent-name', text: world.displayName }),
        el('span', { class: 'recent-time', text: timeAgo(world.lastPlayedAt) }),
        el('span', { class: 'recent-go' }, [icon('#i-chevron-right')])
      ])
    );
  });

  // 游戏环境
  const games = $('#homeGames');
  games.innerHTML = '';
  state.games.slice(0, 3).forEach((game) => {
    games.append(
      el('button', { class: 'recent', onclick: () => goPage('game') }, [
        el('span', { class: 'recent-glyph' }, [icon('#i-game')]),
        el('span', { class: 'recent-name', text: game.version }),
        game.default ? el('span', { class: 'badge accent', text: '默认' }) : null,
        el('span', {
          class: 'recent-time',
          text: game.status === 'ok' ? '可用' : '文件缺失'
        })
      ])
    );
  });

  // 开发者数据：独立于上面的内核数据，走自己的通道，渲染逻辑内聚在 renderDevStats
  renderDevStats();
}

/* ---------- 开发者数据 ---------- */

/**
 * 指标卡定义。
 *
 * 口径全部取自开发者平台「数据概览」，单位是钻石与下载次数，与人民币无关。
 * `day*Diff` 在接口里是日增字段，界面按需求写「今日新增」，但不断言其统计口径，
 * 也不使用需要额外解释的统计术语。
 *
 * `prevKey` 指明涨跌百分比的比较基准：
 *   - 有 `prevKey` 的卡显示百分比徽标；基数为 0 时不显示（无基准不谈涨跌）
 *   - 无 `prevKey` 的卡片不显示徽标，因为接口没有可比的同口径字段，
 *     硬造一个（比如拿本月和上月总量的日均比）只会做出误导性结论。
 *
 * 注意：主数值字段（`day*Diff`）本身就是「相对上一日的增量」，天然可能为负。
 * 因此徽标只给**百分比**，绝不重复绝对差额——否则负数时界面上会出现两个负号，
 * 且两个数字看起来像两回事，实际是同一个量。
 */
const DEVSTATS_METRICS = [
  {
    label: '今日新增收益',
    unit: '钻石',
    key: 'dayDiamondDiff',
    icon: 'i-diamond',
    // 增量字段：接口值可正可负，展示绝对值，方向交给徽标
    signed: true,
    subs: [
      { key: 'yesterdayDiamond', label: '昨日' },
      { key: 'days14AverageDiamond', label: '14 日均' }
    ]
  },
  {
    label: '今日新增下载',
    unit: '次',
    key: 'dayDownloadDiff',
    icon: 'i-download',
    signed: true,
    subs: [
      { key: 'yesterdayDownload', label: '昨日' },
      { key: 'days14AverageDownload', label: '14 日均' }
    ]
  },
  {
    label: '本月收益',
    unit: '钻石',
    key: 'thisMonthDiamond',
    icon: 'i-diamond',
    subs: [{ key: 'lastMonthDiamond', label: '上月' }]
  },
  {
    label: '本月下载',
    unit: '次',
    key: 'thisMonthDownload',
    icon: 'i-download',
    subs: [{ key: 'lastMonthDownload', label: '上月' }]
  },
  {
    label: '上月收益',
    unit: '钻石',
    key: 'lastMonthDiamond',
    icon: 'i-diamond',
    // 上月没有同口径的「上上月」字段，这里给一个近期参考量并标清口径
    subs: [{ key: 'days14TotalDiamond', label: '近 14 日合计' }]
  },
  {
    label: '上月下载',
    unit: '次',
    key: 'lastMonthDownload',
    icon: 'i-download',
    subs: [{ key: 'days14TotalDownload', label: '近 14 日合计' }]
  }
];

/**
 * 数值展示：千分位分组。
 *
 * 单位是钻石与下载次数，都是整数，接口契约保证 14 个字段均为有限数字，
 * 因此这里不再做类型判断，只负责分组显示，方便一眼读出量级。
 */
function formatMetricValue(value) {
  return value.toLocaleString('en-US');
}

/**
 * 增量类指标的展示值：取绝对值，方向交给徽标。
 *
 * `day*Diff` 是「相对上一日的增量」，本身可正可负。直接显示 -479 有两个问题：
 *   1. 用户会以为是「负的收益」，而它实际是「收益减少了 479」；
 *   2. 与右侧方向徽标并排时，同一件事被表达了两遍，还叠出两个负号
 *      （实测截图里就是 `-479 钻石   ↘ -479`）。
 *
 * 所以主数值只负责「变动了多少」，方向由箭头 + 颜色 + 百分比徽标承担。
 * 非增量类指标（本月/上月总量）恒为非负，直接原样显示。
 *
 * @param {number} value 接口原值
 * @param {object} metric 指标定义
 * @returns {number} 用于展示的非负值
 */
function displayMetricValue(value, metric) {
  return metric.signed ? Math.abs(value) : value;
}

/**
 * 增量字段的方向徽标。
 *
 * 只表达方向，**不给百分比**。原因：`day*Diff` 是「相对上一日的增量」，
 * 它没有可靠的百分比基准——
 *   - 分母用昨日总量：昨日为 0 时除不了，非 0 时算出的比例与「变动幅度」无关；
 *   - 分母用 14 日均增量：两者常是同一个数（实测 479 / 479 → 「100.0%」），
 *     这个百分比是巧合，毫无意义。
 *
 * 所以增量卡只给箭头 + 颜色，把「增加 / 减少」说清楚即可，不编造比例。
 */
function buildSignedTrend(current) {
  if (!Number.isFinite(current) || current === 0) return null;
  return { dir: current > 0 ? 'up' : 'down', pct: null };
}

/**
 * 涨跌指示数据。
 *
 * 徽标只表达**方向**，绝对值由左侧主数值承担，两者分工不重叠。
 *
 * 两种来源：
 *   - `signed` 指标（今日新增）：方向来自主数值自身的正负，不需要基准，
 *     也不给百分比（理由见 buildSignedTrend 注释）。
 *   - 其余指标：拿主数值与 `prevKey` 比；基数为 0（或无 prevKey）时不显示，
 *     没有基准就谈不上涨跌。
 *
 * @param {object} overview 概览数据
 * @param {object} metric 指标定义
 * @returns {{dir: 'up'|'down', pct: number|null}|null}
 */
function buildTrend(overview, metric) {
  const current = overview[metric.key];
  if (metric.signed) return buildSignedTrend(current);

  if (!metric.prevKey) return null;
  const previous = overview[metric.prevKey];
  if (!(previous > 0)) return null;
  const diff = current - previous;
  if (!Number.isFinite(diff) || diff === 0) return null;
  return { dir: diff > 0 ? 'up' : 'down', pct: (diff / previous) * 100 };
}

/**
 * 涨跌徽标：箭头 + 百分比（有基准时）。
 *
 * 箭头方向与颜色同时编码，不只靠颜色：色觉障碍用户仍能从箭头读出方向。
 * 徽标带 title 与 aria-label，悬停与读屏都能拿到完整说明。
 */
function renderTrendBadge(trend) {
  const up = trend.dir === 'up';
  const pctText = trend.pct === null ? '' : `${trend.pct.toFixed(1)}%`;
  const spoken = pctText
    ? `较对比基准${up ? '上涨' : '下降'}约 ${pctText}`
    : `${up ? '上涨' : '下降'}`;

  return el(
    'span',
    {
      class: `ds-trend ${up ? 'up' : 'down'}`,
      title: spoken,
      'aria-label': spoken
    },
    [
      icon(up ? '#i-trend-up' : '#i-trend-down'),
      pctText ? el('span', { class: 'ds-trend-text', text: pctText }) : null
    ]
  );
}

/**
 * 开发者数据快照 → 首页区块。
 *
 * 三种状态各有确定 UI，且互斥：
 *   ok      → 6 张指标卡
 *   加载中  → 同样的卡片骨架，数值位显示 --，尺寸不变（不闪布局）
 *   expired → 一行说明 +「去登录」
 *   error   → 一行错误说明 +「重试」，文案用主进程返回的 message
 */
function renderDevStats() {
  const grid = $('#devStatsGrid');
  const status = $('#devStatsStatus');
  const updated = $('#devStatsUpdated');
  const note = $('#devStatsNote');
  const refresh = $('#devStatsRefresh');
  if (!grid || !status) return;

  const ds = state.devstats;
  const signed = state.auth.state === 'signed';
  const pending = ds.loading || (signed && ds.state === 'idle');

  // 刷新按钮：请求期间转圈，且不接受重复点击
  if (refresh) {
    refresh.classList.toggle('loading', ds.loading);
    refresh.toggleAttribute('aria-disabled', ds.loading);
  }

  // 时间说明：只在真有数据时给出，避免「上次更新」变成假信息
  if (updated) {
    if (ds.state === 'ok' && ds.fetchedAt) {
      updated.textContent = `上次更新 ${timeAgo(new Date(ds.fetchedAt).toISOString())}`;
    } else {
      updated.textContent = ds.loading ? '更新中' : '--';
    }
  }

  const showGrid = ds.state === 'ok' || pending;

  grid.hidden = !showGrid;
  status.hidden = showGrid;
  grid.setAttribute('aria-busy', String(pending));

  if (showGrid) {
    grid.innerHTML = '';
    DEVSTATS_METRICS.forEach((metric) => {
      const hasData = Boolean(ds.overview);
      // 增量字段取绝对值展示，方向由徽标表达，避免「-479 钻石」被读成负收益
      const value = hasData
        ? formatMetricValue(displayMetricValue(ds.overview[metric.key], metric))
        : '--';
      // 没有数据时副行也保留同样的「标签 占位符」，否则卡片高度会塌，
      // 数据到达的瞬间整块内容向上跳一下。
      const subs = metric.subs.map((sub) =>
        el('span', {
          text: `${sub.label} ${hasData ? formatMetricValue(ds.overview[sub.key]) : '--'}`
        })
      );

      const trend = hasData ? buildTrend(ds.overview, metric) : null;

      grid.append(
        el('div', { class: `ds-cell${hasData ? '' : ' pending'}` }, [
          // 卡头：图标 + 口径名，图标只做识别不做装饰，同一指标的收益/下载始终同形
          el('div', { class: 'ds-head' }, [
            el('span', { class: 'ds-glyph' }, [icon(`#${metric.icon}`)]),
            el('span', { class: 'ds-label', text: metric.label })
          ]),
          // 主数值行：数值 + 单位，涨跌徽标贴在数值右侧
          el('div', { class: 'ds-value-row' }, [
            el('div', { class: 'ds-value' }, [
              value,
              hasData ? el('span', { class: 'ds-unit', text: metric.unit }) : null
            ]),
            trend ? renderTrendBadge(trend) : null
          ]),
          el('div', { class: 'ds-sub' }, subs)
        ])
      );
    });
  } else {
    grid.innerHTML = '';

    const isError = ds.state === 'error';
    // 登录态与数据通道的凭据可以各自过期：账号还是 signed，但开发者平台的
    // Cookie 失效时通道会单独回 expired。此时不能笼统说「登录后查看」，
    // 那会让人以为没登录过，而实际要做的动作是重新登录。
    const needRelogin = !isError && signed;
    const text = isError
      ? ds.message || '开发者数据拉取失败'
      : needRelogin
        ? ds.message || '开发者数据登录已失效，请重新登录'
        : ds.message || '登录后查看开发者数据';

    status.className = `ds-status${isError ? ' error' : ''}`;
    status.innerHTML = '';
    status.append(
      el('span', { class: 'ds-status-icon' }, [icon(isError ? '#i-alert' : '#i-info')]),
      el('span', { class: 'ds-status-body', text })
    );

    if (isError) {
      status.append(
        el('button', { class: 'btn sm', onclick: () => loadDevStats({ force: true }) }, ['重试'])
      );
    } else {
      status.append(
        el('button', { class: 'btn sm', onclick: () => openOverlay('modal-login') }, [
          needRelogin ? '重新登录' : '去登录'
        ])
      );
    }
  }

  // 数据来源说明只在真有数据（或正在取）时出现，没有数据时说明来源没有意义
  if (note) {
    note.textContent = showGrid ? '数据来自开发者平台数据概览，单位为钻石与下载次数。' : '';
  }
}

/**
 * 拉取开发者数据概览。
 *
 * 主进程/preload 尚未接上该通道时静默降级为未登录视图：不报错、不白屏。
 * 契约规定该通道永不 reject，因此这里不再对返回结构做二次校验。
 */
async function loadDevStats({ force = false } = {}) {
  const devstatsApi = window.mcdev?.devstats;

  // 截图覆盖生效时不再拉真实数据：本机若已登录开发者账号，
  // 真实收益数字会盖掉覆盖数据，公开截图里就会露出真实经营数据。
  if (shotStubData) return;

  if (!devstatsApi || typeof devstatsApi.overview !== 'function') {
    state.devstats = {
      state: 'expired',
      message: '',
      fetchedAt: 0,
      overview: null,
      loading: false
    };
    renderDevStats();
    return;
  }

  if (state.devstats.loading) return;
  if (!force && state.devstats.state === 'ok') return;

  state.devstats.loading = true;
  renderDevStats();

  try {
    const payload = await devstatsApi.overview();
    // 请求是在覆盖生效**之前**发出去的，响应回来时可能已经有覆盖数据了；
    // 这时不能再把真实数字写回去。
    if (shotStubData) return;
    state.devstats = {
      state: payload.state,
      message: payload.message || '',
      fetchedAt: payload.fetchedAt || 0,
      overview: payload.overview || null,
      loading: false
    };
  } catch (error) {
    // 通道未注册或主进程异常时 invoke 会 reject，兜住以免首页一直停在加载态
    state.devstats = {
      state: 'error',
      message: humanError(error),
      fetchedAt: 0,
      overview: null,
      loading: false
    };
  }

  renderDevStats();
}

function initDevStats() {
  const refresh = $('#devStatsRefresh');
  if (!refresh) return;
  refresh.addEventListener('click', () => {
    if (state.devstats.loading) return;
    loadDevStats({ force: true });
  });
}

/* ============================================================
   模板页
   ============================================================ */

/** 来源徽标文案。source 只有三种（契约 3.2）：builtin / import / project */
const TEMPLATE_SOURCE_LABEL = {
  builtin: '内置',
  import: '导入',
  project: '来自项目'
};

/** 模板下拉里的来源后缀，与卡片徽标刻意分开写：下拉里带括号更易扫读 */
const TEMPLATE_SOURCE_SUFFIX = {
  builtin: '（内置）',
  import: '（导入）',
  project: '（来自项目）'
};

/** 内置模板 id 前缀；内核也用它判定不可删（契约 4.3） */
const BUILTIN_TEMPLATE_PREFIX = 'builtin:';

function isBuiltinTemplate(template) {
  return template.source === 'builtin' || String(template.id).startsWith(BUILTIN_TEMPLATE_PREFIX);
}

/**
 * 模板是否已损坏。
 *
 * 契约 4.1 明确 packs 可能是空数组：模板目录被用户在外部删掉或改坏时，
 * 内核仍然返回该条目、只把 packs 置空，而不是跳过——跳过会让用户既看不到也删不掉，
 * 坏记录会永远留在 templates.json 里。所以这是**正常返回形态**，不是加载失败：
 * 界面必须显示成「文件缺失」并保住删除入口，不能显示成「0 个包」。
 */
function templateIsBroken(template) {
  return !template.packs || template.packs.length === 0;
}

/** 包数量文案。坏模板单独给一句，不能落成「0 个包」 */
function templatePackText(template) {
  if (templateIsBroken(template)) return '文件缺失';
  // 只报数量，不做「齐全 / 仅行为包」这类判断：卡片宽度只有 212px 起，
  // 长文案会把 meta 行挤成两行；包的齐备性由实例化前的 discover_packs 兜底。
  return `${template.packs.length} 个包`;
}

function templateOptionText(template) {
  const suffix = TEMPLATE_SOURCE_SUFFIX[template.source] || '';
  return `${template.name}${suffix}`;
}

/**
 * 刷新模板列表。
 *
 * 写入类操作一律走「调用 → 重新拉取 → 重渲染」，与项目/游戏页同一套链路，
 * 不在前端做增量修改——模板可否删除、packs 是否仍完整只有磁盘说了算。
 */
async function loadTemplates() {
  // 截图覆盖生效时不拉真实模板列表：本机导入过的模板名会盖掉覆盖数据。
  if (shotStubData) return state.templates;
  try {
    const result = await api.listTemplates();
    // 请求是在覆盖生效**之前**发出去的，响应回来时可能已经有覆盖数据了。
    if (shotStubData) return state.templates;
    state.templates = (result && result.templates) || [];
    state.templatesError = '';
  } catch (error) {
    // 列表整体读取失败与「单条模板损坏」是两种形态，这里只处理前者：
    // 清空列表并记住原因，页面上给可重试的提示，不假装「没有模板」。
    state.templates = [];
    state.templatesError = humanError(error);
  }
  state.templatesLoaded = true;
  renderTemplates();
  renderTemplateOptions();
  const count = state.templates.length;
  $('#navTemplateCount').textContent = String(count);
  return state.templates;
}

function renderTemplates() {
  const grid = $('#templateGrid');
  const emptyHost = $('#templatesEmpty');
  if (!grid || !emptyHost) return;

  grid.innerHTML = '';
  emptyHost.innerHTML = '';

  const list = state.templates;
  $('#templatesSub').textContent = `${list.length} 个模板`;
  $('#navTemplateCount').textContent = String(list.length);

  if (list.length === 0) {
    // 读取失败优先说失败：此时「没有模板」是未知而非事实，
    // 用空态文案会让用户以为模板真的都不见了。
    if (state.templatesError) {
      emptyHost.append(
        el('div', { class: 'empty' }, [
          el('div', { class: 'empty-icon' }, [icon('#i-alert')]),
          el('div', { class: 'empty-title', text: '模板列表读取失败' }),
          el('div', { class: 'empty-desc', text: state.templatesError }),
          el('button', { class: 'btn', onclick: () => loadTemplates() }, ['重试'])
        ])
      );
      return;
    }

    // 还没拉过时同样不能给「还没有模板」的结论
    if (!state.templatesLoaded) {
      emptyHost.append(
        el('div', { class: 'empty' }, [
          el('div', { class: 'empty-icon' }, [icon('#i-layers')]),
          el('div', { class: 'empty-title', text: '正在读取模板列表' })
        ])
      );
      return;
    }

    emptyHost.append(
      el('div', { class: 'empty' }, [
        el('div', { class: 'empty-icon' }, [icon('#i-layers')]),
        el('div', { class: 'empty-title', text: '还没有模板' }),
        el('div', {
          class: 'empty-desc',
          text: '导入一个模板包，或从已有项目生成'
        }),
        el('button', { class: 'btn primary', onclick: openTemplateImportModal }, [
          '导入模板'
        ])
      ])
    );
    return;
  }

  list.forEach((template) => grid.append(buildTemplateCard(template)));
}

function buildTemplateCard(template) {
  const builtin = isBuiltinTemplate(template);
  const broken = templateIsBroken(template);

  const meta = [];

  // 来源徽标统一放在右上角（见下方 badge），meta 里不再重复一次来源，
  // 否则同一张卡上来源出现两遍，还白占掉一行宽度。
  meta.push(el('span', { class: broken ? 'tcard-missing' : '', text: templatePackText(template) }));

  // 创建时间只对导入/生成的模板有意义：内置模板没有 createdAt（契约 4.1 返回空串），
  // 显示「—」会让人以为是数据缺失，直接不显示这一段。
  if (!builtin && template.createdAt) {
    meta.push(el('span', { class: 'vsep' }));
    meta.push(el('span', { class: 'truncate', text: timeAgo(template.createdAt) }));
  }

  const card = el(
    'article',
    { class: 'pcard tcard' + (broken ? ' broken' : ''), 'data-template': template.id },
    [
      el('div', { class: 'pcard-top' }, [
        el('div', { class: 'pcard-title', text: template.name }),
        el('div', { class: 'pcard-meta' }, meta)
      ]),
      // 来源徽标固定在右上角，与项目卡的置顶图钉同一位置、同一做法。
      //
      // 三种来源**必须同一位置同一形态**。曾经的写法是「内置」独占右上角小标、
      // 而「导入 / 来自项目」挤在 meta 行里当描边胶囊——同一张网格上同一类信息
      // 有两种落点，扫读时眼睛要在两个区域之间来回找，就是用户说的「割裂」。
      // 现在统一成一枚右上角徽标，内置用强调色（它不可删、随软件分发，是需要
      // 一眼识别的属性），导入与来自项目用中性描边色（只是历史来源，不需要抢占注意力）。
      el('span', {
        class: 'tcard-badge' + (builtin ? ' is-builtin' : ''),
        text: TEMPLATE_SOURCE_LABEL[template.source] || template.source
      }),
      // 删除入口只给非内置模板：内置模板随仓库分发、不可删（契约 3.1）
      builtin
        ? null
        : el('div', { class: 'pcard-foot' }, [
            el('button', {
              class: 'btn xs tcard-remove',
              title: broken ? '删除这条损坏的模板记录' : '删除模板',
              onclick: (event) => {
                event.stopPropagation();
                confirmRemoveTemplate(template);
              }
            }, [icon('#i-trash'), '删除'])
          ])
    ]
  );

  return card;
}

/**
 * 删除模板。
 *
 * 用危险样式（danger-solid）：模板删除会连同 `%LOCALAPPDATA%\MCDevStudio\templates\<id>`
 * 整目录一起删掉，且模板不可导出、不可从别处找回，属于不可恢复操作。
 * 这与「从列表移除」这类可逆操作的差别，必须在按钮颜色上就分开。
 */
function confirmRemoveTemplate(template) {
  const broken = templateIsBroken(template);
  askConfirm({
    title: broken ? '删除损坏的模板记录' : '删除模板',
    body: broken
      ? `「${template.name}」的模板文件已缺失，这条记录留在列表里也无法使用。删除只会清掉这条登记与残留目录，不影响已创建的项目。`
      : `将删除模板「${template.name}」，其模板目录会一并从磁盘删除，无法恢复。已用它创建的项目不受影响。`,
    okLabel: '删除',
    danger: true,
    onOk: async () => {
      try {
        await api.removeTemplate(template.id);
        await loadTemplates();
        toast(`模板「${template.name}」已删除`);
      } catch (error) {
        toast(humanError(error), 'error');
      }
    }
  });
}

/* ---------- 模板下拉（新建项目弹窗用） ---------- */

/**
 * 按 state.templates 填充新建项目弹窗的模板下拉。
 *
 * 首项固定为内置 `builtin:blank`（契约 6.3）：它保证「必须选模板」这个前提下
 * 始终有一个合法默认值。若 list 里没有 builtin:blank（例如精简分发包不含内置模板），
 * 就不硬塞一个不存在的 id——那会让创建必然失败，改为按实际列表排序。
 */
function renderTemplateOptions() {
  const select = $('#npTemplate');
  if (!select) return;

  const previous = select.value;
  select.innerHTML = '';

  const list = [...state.templates].sort((a, b) => {
    // 内置在前，其余按创建时间倒序（与内核 4.1 的排序口径一致，
    // 前端再排一次是因为刷新后列表可能来自不同批次，顺序不该跳）
    const ab = isBuiltinTemplate(a) ? 0 : 1;
    const bb = isBuiltinTemplate(b) ? 0 : 1;
    if (ab !== bb) return ab - bb;
    return String(b.createdAt).localeCompare(String(a.createdAt));
  });

  list.forEach((template) => {
    // 损坏的模板不能用来建项目：实例化必然在 discover_packs 校验那一步失败，
    // 让它出现在可选项里只会制造一次注定失败的点击。
    if (templateIsBroken(template)) return;
    select.append(el('option', { value: template.id }, [templateOptionText(template)]));
  });

  if (select.options.length > 0) {
    const preferred = list.find((item) => item.id === 'builtin:blank' && !templateIsBroken(item));
    select.value = list.some((item) => item.id === previous && !templateIsBroken(item))
      ? previous
      : preferred
        ? preferred.id
        : select.options[0].value;
  } else {
    // 无可用模板时留一个不可选占位项：空 <select> 只剩箭头，
    // 看起来像控件坏了，而不是「没有东西可选」。
    select.append(el('option', { value: '', disabled: true, selected: true }, ['没有可用模板']));
  }

  syncTemplateAvailability();
}

/**
 * 模板不可用时禁用「创建」按钮并在下拉处说明原因。
 *
 * 为什么要在下拉处说明：只有按钮变灰而没有原因，用户会以为是软件卡了。
 * 三种原因分开写——列表为空、全部损坏、读取失败——因为下一步该做什么完全不同。
 */
function syncTemplateAvailability() {
  const select = $('#npTemplate');
  const hint = $('#npTemplateHint');
  const createButton = $('#btnCreateProject');
  if (!select || !hint || !createButton) return;

  const usable = state.templates.filter((item) => !templateIsBroken(item));

  if (usable.length > 0) {
    hint.textContent = '';
    hint.hidden = true;
    select.disabled = false;
    createButton.removeAttribute('aria-disabled');
    return;
  }

  select.disabled = true;
  // 按钮真的禁用而不是只变灰：没有可用模板时创建必然在实例化那一步失败。
  // 注意 aria-disabled 只挡鼠标（pointer-events:none），键盘 Enter 仍会触发 click，
  // 所以提交处还留了一道 templateId 守卫。
  createButton.setAttribute('aria-disabled', 'true');

  if (!state.templatesLoaded) {
    // 还没拉完就报「请先导入模板」是在陈述一个尚未确认的事实。
    // 启动瞬间会走到这里（boot 先同步渲染一次），此时只说在加载。
    hint.textContent = '正在读取模板列表';
  } else if (state.templatesError) {
    hint.textContent = `模板列表读取失败：${state.templatesError}。请到模板页重试。`;
  } else if (state.templates.length > 0) {
    hint.textContent = '现有模板文件均已缺失，请先在模板页删除损坏记录并重新导入模板';
  } else {
    hint.textContent = '请先在模板页导入模板';
  }
  hint.hidden = false;
}

/* ---------- 导入模板 ---------- */

/** 预检结果；null 表示还没选包或包不合法 */
let templateProbe = null;

function resetTemplateImport() {
  templateProbe = null;
  $('#tiPath').value = '';
  $('#tiName').value = '';
  setFieldInvalid($('#tiPathField'), false);
  setFieldInvalid($('#tiNameField'), false);

  const host = $('#tiResult');
  host.innerHTML = '';
  host.append(
    el('div', {
      class: 'subform-empty',
      text: '选择模板包后自动校验项目根目录与包的完整性'
    })
  );

  $('#btnDoTemplateImport').setAttribute('aria-disabled', 'true');
}

function openTemplateImportModal() {
  resetTemplateImport();
  openOverlay('modal-tplimport');
}

/**
 * 选包并预检。
 *
 * 预检走 `template.probe`：主进程解压到一次性暂存目录，内核识别项目根目录 + 校验包，
 * 结果由 `errorMessage` 表达而不是抛错（该通道永不 reject）。
 * 好处是结构不合法在用户填名字之前就暴露，不必等到提交才失败。
 */
async function pickTemplateZip() {
  const picked = await api.chooseTemplateZip();
  if (!picked || !picked.path) return;

  $('#tiPath').value = picked.path;
  setFieldInvalid($('#tiPathField'), false);
  templateProbe = null;
  $('#btnDoTemplateImport').setAttribute('aria-disabled', 'true');

  try {
    const probe = await api.probeTemplate(picked.path);
    renderTemplateProbe(probe);

    if (!probe.ok) {
      setFieldInvalid($('#tiPathField'), true);
      return;
    }

    templateProbe = probe;
    // 包名去掉扩展名做默认模板名，用户可改
    if (!$('#tiName').value.trim()) {
      const base = picked.path.split(/[\\/]/).pop() || '';
      $('#tiName').value = base.replace(/\.zip$/i, '');
    }
    $('#btnDoTemplateImport').removeAttribute('aria-disabled');
  } catch (error) {
    setFieldInvalid($('#tiPathField'), true);
    renderTemplateProbe({ ok: false, errorMessage: humanError(error) });
  }
}

/** 预检结果：固定列出行为包 / 资源包两项，缺项标红；根目录名单独一行 */
function renderTemplateProbe(probe) {
  const host = $('#tiResult');
  host.innerHTML = '';

  if (probe && probe.errorMessage) {
    host.append(el('div', { class: 'subrow missing' }, [
      el('span', { class: 'truncate', text: probe.errorMessage })
    ]));
  }

  if (!probe || !probe.ok) {
    if (!host.children.length) {
      host.append(el('div', { class: 'subform-empty', text: '未通过校验' }));
    }
    return;
  }

  host.append(
    el('div', { class: 'subrow' }, [
      el('span', { class: 'truncate', text: '项目根目录' }),
      el('span', { class: 'subrow-keep', text: probe.projectRootName })
    ])
  );

  const labels = { behavior: '行为包', resource: '资源包' };
  Object.keys(labels).forEach((kind) => {
    const pack = (probe.packs || []).find((item) => item.kind === kind);
    host.append(
      el('div', { class: 'subrow' + (pack ? '' : ' missing') }, [
        el('span', { class: 'truncate', text: labels[kind] }),
        el('span', { class: 'subrow-keep', text: pack ? pack.uuid : '未识别到' })
      ])
    );
  });
}

async function doTemplateImport() {
  if (!templateProbe) return;

  const path = $('#tiPath').value.trim();
  const name = $('#tiName').value.trim();
  if (!path) {
    setFieldInvalid($('#tiPathField'), true);
    return;
  }
  if (!name) {
    setFieldInvalid($('#tiNameField'), true);
    toast('请填写模板名称', 'error');
    $('#tiName').focus();
    return;
  }
  setFieldInvalid($('#tiNameField'), false);

  const button = $('#btnDoTemplateImport');
  button.setAttribute('aria-disabled', 'true');

  try {
    const result = await api.importTemplate({ path, name, description: '' });
    closeOverlay('modal-tplimport');
    await loadTemplates();
    goPage('templates');
    toast(`模板「${result.template.name}」已导入`);
  } catch (error) {
    toast(humanError(error), 'error');
  } finally {
    button.removeAttribute('aria-disabled');
  }
}

/* ---------- 从项目生成模板 ---------- */

function openTemplateFromProjectModal() {
  const select = $('#tpProject');
  select.innerHTML = '';

  if (state.projects.length === 0) {
    // 没有项目可选时不必打开一个空弹窗，直接给出原因
    toast('还没有项目，无法从项目生成模板', 'error');
    return;
  }

  state.projects.forEach((project) => {
    select.append(el('option', { value: project.id }, [project.displayName]));
  });

  if (state.test.projectId && state.projects.some((item) => item.id === state.test.projectId)) {
    select.value = state.test.projectId;
  }

  $('#tpName').value = '';
  setFieldInvalid($('#tpNameField'), false);
  syncFromProjectHint();
  openOverlay('modal-tplfromproject');
}

/** 选中的项目决定默认模板名与提示文案 */
function syncFromProjectHint() {
  const project = state.projects.find((item) => item.id === $('#tpProject').value);
  const hint = $('#tpProjectHint');
  hint.innerHTML = '';

  if (!project) return;

  // 目录名与完整路径用 0.5px 细线分开，不用中点：全站禁用「·」分隔符，
  // 且这里是「短名 + 长路径」，细线正好把两者切成可扫读的两段。
  hint.append(
    el('span', { class: 'truncate', text: project.folderName }),
    el('span', { class: 'vsep' }),
    el('span', { class: 'truncate', text: project.path })
  );

  if (!$('#tpName').value.trim()) {
    $('#tpName').value = `${project.displayName} 模板`;
  }
}

async function doTemplateFromProject() {
  const projectId = $('#tpProject').value;
  const name = $('#tpName').value.trim();

  if (!projectId) {
    toast('请选择来源项目', 'error');
    return;
  }
  if (!name) {
    setFieldInvalid($('#tpNameField'), true);
    toast('请填写模板名称', 'error');
    $('#tpName').focus();
    return;
  }
  setFieldInvalid($('#tpNameField'), false);

  const button = $('#btnDoTemplateFromProject');
  button.setAttribute('aria-disabled', 'true');

  try {
    const result = await api.createTemplateFromProject({ projectId, name });
    closeOverlay('modal-tplfromproject');
    await loadTemplates();
    goPage('templates');
    toast(`模板「${result.template.name}」已生成`);
  } catch (error) {
    toast(humanError(error), 'error');
  } finally {
    button.removeAttribute('aria-disabled');
  }
}

function initTemplatesPage() {
  $('#btnTemplateImport').addEventListener('click', openTemplateImportModal);
  $('#btnTemplateFromProject').addEventListener('click', openTemplateFromProjectModal);

  $('#btnPickTemplateZip').addEventListener('click', pickTemplateZip);
  $('#btnDoTemplateImport').addEventListener('click', doTemplateImport);
  $('#btnDoTemplateFromProject').addEventListener('click', doTemplateFromProject);
  $('#tpProject').addEventListener('change', () => {
    $('#tpName').value = '';
    syncFromProjectHint();
  });

  bindFieldRevalidate($('#tiName'), (value) => value.trim() === '');
  bindFieldRevalidate($('#tpName'), (value) => value.trim() === '');
}

/* ============================================================
   开发页
   ============================================================ */

function filteredProjects() {
  let list = [...state.projects];

  if (state.devFilter === 'mod') list = list.filter((item) => item.type === 'mod');
  if (state.devFilter === 'recent') {
    list = list
      .filter((item) => Date.now() - new Date(item.updatedAt).getTime() < 7 * 864e5)
      .sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt));
  } else {
    list.sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return new Date(b.updatedAt) - new Date(a.updatedAt);
    });
  }

  const query = state.devQuery.trim().toLowerCase();
  if (query) {
    list = list.filter((item) =>
      `${item.displayName} ${item.folderName} ${item.namespace}`.toLowerCase().includes(query)
    );
  }

  return list;
}

function renderProjects() {
  const grid = $('#projectGrid');
  const emptyHost = $('#devEmpty');
  grid.innerHTML = '';
  emptyHost.innerHTML = '';

  const list = filteredProjects();
  $('#devSub').textContent = `${state.projects.length} 个项目`;

  if (list.length === 0) {
    emptyHost.append(
      el('div', { class: 'empty' }, [
        el('div', { class: 'empty-icon' }, [icon('#i-box')]),
        el('div', { class: 'empty-title', text: state.devQuery ? '没有匹配的项目' : '还没有项目' }),
        el('div', {
          class: 'empty-desc',
          text: state.devQuery ? '换个关键词试试' : '新建一个模组项目，或导入已有目录'
        }),
        el('button', { class: 'btn primary', onclick: openNewProjectModal }, [
          '新建项目'
        ])
      ])
    );
    return;
  }

  list.forEach((project) => {
    const card = el('article', {
      class: 'pcard' + (project.pinned ? ' pinned' : ''),
      tabindex: '0',
      'data-project': project.id
    }, [
      el('div', { class: 'pcard-top' }, [
        el('div', { class: 'pcard-title', text: project.displayName }),
        el('div', { class: 'pcard-meta' }, [
          el('span', { text: project.type === 'mod' ? '模组' : '地图' }),
          el('span', { class: 'vsep' }),
          // 导入的项目命名空间为空，此时不显示这一节，避免留下孤立分隔符
          project.namespace
            ? el('span', { class: 'path', text: project.namespace })
            : el('span', { class: 'path', text: '未设命名空间' }),
          el('span', { class: 'vsep' }),
          el('span', { text: timeAgo(project.updatedAt) })
        ])
      ]),
      project.pinned ? el('span', { class: 'pcard-pin', title: '已置顶' }, [icon('#i-pin')]) : null,
      el('div', { class: 'pcard-foot' }, [
        el('button', {
          class: 'btn xs primary pcard-launch',
          onclick: (event) => {
            event.stopPropagation();
            openTest(project.id);
          }
        }, [
          icon('#i-play'),
          '开发测试'
        ])
      ])
    ]);

    card.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      openProjectMenu(project, event.clientX, event.clientY, card);
    });

    card.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      if (event.target !== card) return;
      event.preventDefault();
      openTest(project.id);
    });

    card.addEventListener('dblclick', () => openTest(project.id));

    grid.append(card);
  });
}

function initDevPage() {
  $('#devFilter').addEventListener('click', (event) => {
    const btn = event.target.closest('button[data-filter]');
    if (!btn) return;
    state.devFilter = btn.dataset.filter;
    $$('#devFilter button').forEach((node) => {
      node.setAttribute('aria-selected', String(node === btn));
    });
    renderProjects();
  });

  const search = $('#devSearch');
  search.addEventListener('input', () => {
    state.devQuery = search.value;
    renderProjects();
  });

  $('#btnImportProject').addEventListener('click', () => {
    resetImportProject();
    openOverlay('modal-importproject');
  });
}

/* ---------- 导入项目 ---------- */

/** 预检结果；null 表示还没选目录或目录无效 */
let importProbe = null;

/**
 * 批量导入状态。
 *
 * bulkRoot    —— 批量根目录的绝对路径（= 所选项目目录的**父目录**）；
 *                空串表示当前不可批量（父目录是盘根/无父目录）。
 * bulkProbes  —— 批量候选（内核 project.scanDirs 返回的 ImportProbe 数组）；
 *                勾选后才有值，取消勾选时清空。
 *
 * 只在这一个对象里存，不挂 DOM：视图切换（单项目 ↔ 批量）要反复重建 ipResult，
 * 从 DOM 反推状态既脆弱又会和渲染不同步。
 */
const importBulk = {
  root: '',
  probes: [],
  active: false
};

/** 取路径的父目录；盘根或无父目录时返回空串（跨平台兼容 \ 与 /） */
function parentDirOf(fullPath) {
  const normalized = String(fullPath || '').replace(/[\\/]+$/, '');
  const cut = Math.max(normalized.lastIndexOf('\\'), normalized.lastIndexOf('/'));
  // cut <= 0 覆盖「D:\proj」（cut=2 有效）之外的边界：cut 为 0 表示
  // "/proj" 这种根下直接挂载，父目录就是根，也没有可用的「上级目录名」。
  if (cut <= 0) return '';
  return normalized.slice(0, cut);
}

/**
 * 判断一个目录路径是否是「没有有意义上级目录」的根。
 *
 * 覆盖两种根：
 *   1. 盘符根：`D:` 或 `D:\`（注意 parentDirOf('D:\Alpha') 返回的是 `D:`，
 *      少了反斜杠，必须按这个形态判）；
 *   2. UNC 根：`\\server\share`（共享名本身没有上级目录，再往上就是服务器）。
 *
 * 为什么需要单独判：`baseNameOf('D:')` 得到 `"D:"`，是个非空真值，
 * 只判 parentName 非空会让「项目直接放在盘根下」错误地显示批量开关，
 * 勾选后以 `D:` 为根扫描整个盘的一级子目录（实测 D:\ 有 24 个、C:\ 有 13 个），
 * 文案还会写成「导入 D: 中全部的包」——既误导又会扫出大量无关目录。
 */
function isRootLikeDir(dirPath) {
  const value = String(dirPath || '');
  // 盘符根：D: / D:\ / d:/
  if (/^[A-Za-z]:[\\/]?$/.test(value)) return true;
  // UNC 根：\\server\share（恰好两段）
  if (/^\\\\[^\\/]+[\\/][^\\/]+[\\/]?$/.test(value)) return true;
  return false;
}

/** 取路径最后一段作为展示名（目录名，而不是完整路径） */
function baseNameOf(fullPath) {
  const normalized = String(fullPath || '').replace(/[\\/]+$/, '');
  const cut = Math.max(normalized.lastIndexOf('\\'), normalized.lastIndexOf('/'));
  return cut >= 0 ? normalized.slice(cut + 1) : normalized;
}

function resetImportProject() {
  importProbe = null;
  importBulk.root = '';
  importBulk.probes = [];
  importBulk.active = false;

  $('#ipPath').value = '';
  $('#ipName').value = '';
  $('#ipTitleInput').value = '';
  $('#ipNs').value = '';
  setFieldInvalid($('#ipPathField'), false);
  setFieldInvalid($('#ipNsField'), false);

  // 批量开关复位：隐藏、取消勾选、清空文案
  $('#ipBulkRow').style.display = 'none';
  $('#ipBulkToggle').checked = false;
  $('#ipBulkLabel').textContent = '';
  setImportBulkFieldsVisible(true);

  const host = $('#ipResult');
  host.innerHTML = '';
  host.append(
    el('div', {
      class: 'subform-empty',
      text: '选择目录后自动识别行为包与资源包'
    })
  );

  const button = $('#btnDoImportProject');
  button.setAttribute('aria-disabled', 'true');
  button.textContent = '导入';
}

/** 批量态隐藏「作品名称 / 项目名称 / 命名空间」三个字段：批量导入用不到（内核逐项推导） */
function setImportBulkFieldsVisible(visible) {
  ['#ipTitleField', '#ipNameField', '#ipNsField'].forEach((selector) => {
    const node = $(selector);
    if (!node) return;
    node.classList.toggle('hidden', !visible);
  });
}

/**
 * 选择目录并预检。
 *
 * 预检在内核侧完成，校验的是**项目结构**：选择目录下必须直接包含
 * 行为包与资源包各一个。结构不符、包重复、已在列表中都会当场报错，
 * 不会等用户填完表单才失败。
 */
async function pickImportProjectDir() {
  const picked = await window.mcdev?.dialog.selectDirectory({
    title: '选择项目目录（需含行为包与资源包）'
  });
  if (!picked) return;

  $('#ipPath').value = picked;
  setFieldInvalid($('#ipPathField'), false);
  setFieldInvalid($('#ipNsField'), false);
  importProbe = null;
  $('#btnDoImportProject').setAttribute('aria-disabled', 'true');

  try {
    const probe = await api.probeImportProject(picked);
    importProbe = probe;

    // 项目名称由目录名推导，不可改
    $('#ipName').value = probe.folderName;
    $('#ipTitleInput').value = probe.displayName;
    $('#ipNs').value = probe.namespace;

    renderImportResult(probe);
    $('#btnDoImportProject').removeAttribute('aria-disabled');

    // 选目录成功后始终展示批量开关：范围是「所选目录的上级目录」下的兄弟目录，
    // 因为用户通常一次导出/整理一整个作品文件夹，里面的若干子目录各是一个项目。
    //
    // 上级目录是「根」（盘符根 D: / UNC 根 \\server\share）时不展示：
    // 那种情况下没有有意义的「上级目录名」，且一旦勾选会以整个盘/共享为根扫描，
    // 把大量无关目录当候选。判据见 isRootLikeDir。
    const parent = parentDirOf(picked);
    const parentName = parent ? baseNameOf(parent) : '';
    if (parent && parentName && !isRootLikeDir(parent)) {
      importBulk.root = parent;
      importBulk.probes = [];
      importBulk.active = false;
      $('#ipBulkLabel').textContent = `导入 ${parentName} 中全部的包`;
      $('#ipBulkRow').style.display = '';
      $('#ipBulkToggle').checked = false;
      setImportBulkFieldsVisible(true);
    } else {
      importBulk.root = '';
      $('#ipBulkRow').style.display = 'none';
      $('#ipBulkToggle').checked = false;
    }
  } catch (error) {
    $('#ipName').value = '';
    $('#ipTitleInput').value = '';
    $('#ipNs').value = '';

    // 预检失败时也要收起批量开关：它的前提是「当前目录本身是合法项目」，
    // 留着它会让用户以为还能批量导入。
    importBulk.root = '';
    importBulk.probes = [];
    importBulk.active = false;
    $('#ipBulkRow').style.display = 'none';
    $('#ipBulkToggle').checked = false;
    setImportBulkFieldsVisible(true);

    displayImportProbeFailure();
    setFieldInvalid($('#ipPathField'), true);
    // humanError：预检失败是导入项目弹窗最常走到的一条错误路径，
    // 用 describeError 会把 "Error invoking remote method 'core:invoke': Error: …"
    // 整串英文前缀显示给用户（本轮把同文件里批量相关的几处一并统一）。
    toast(humanError(error), 'error');
  }
}

/** 预检失败时把两项都标成未识别，配合字段错误提示 */
function displayImportProbeFailure() {
  renderImportResult({ packs: [] });
}

/** 把预检到的包按「行为包 / 资源包」两项固定列出，缺一项就标红 */
function renderImportResult(probe) {
  const host = $('#ipResult');
  host.innerHTML = '';

  const kinds = ['behavior', 'resource'];
  const labels = { behavior: '行为包', resource: '资源包' };

  kinds.forEach((kind) => {
    const pack = probe.packs.find((item) => item.kind === kind);
    host.append(
      el('div', { class: 'subrow' + (pack ? '' : ' missing') }, [
        el('span', { class: 'truncate', text: labels[kind] }),
        el('span', {
          class: 'subrow-keep',
          text: pack ? pack.uuid : '未识别到'
        })
      ])
    );
  });
}

/**
 * 路径归一化：去掉末尾分隔符并统一大小写，用于「是否已在列表中」的比对。
 *
 * 为什么需要：Windows 路径大小写不敏感，同一个项目可能以
 * `C:\Work\Alpha` 与 `c:\work\alpha` 两种写法出现在注册表/候选里，
 * 逐字符比较会漏判，导致已导入项被当成新项、导入时才 Conflict。
 * 末分隔符同理（`...\Alpha\` 与 `...\Alpha`）。
 *
 * 只用于比较，不用于展示或传参：原始路径必须原样交给内核。
 */
function normalizePathForCompare(fullPath) {
  return String(fullPath || '')
    .replace(/[\\/]+$/, '')
    .replace(/\//g, '\\')
    .toLowerCase();
}

/** 候选是否已在项目列表中（按归一化路径比对） */
function isCandidateRegistered(probe) {
  const target = normalizePathForCompare(probe.path);
  if (!target) return false;
  return state.projects.some((item) => normalizePathForCompare(item.path) === target);
}

/**
 * 批量候选列表：每个候选一行，主文本是目录名，右侧包徽标 +（若已导入）「已在列表中」。
 *
 * 为什么主文本用 folderName 而不是 displayName：批量导入时作品名由内核
 * 按各自目录推导，用户此刻最需要核对的是「哪些目录会被导入」，目录名才是
 * 他刚才在资源管理器里看到的那一层信息。displayName 作为次行补充。
 *
 * 已导入项仍然列出但标 warn 徽标，而不是直接过滤掉：
 * 用户需要看到「上级目录里一共有哪些项目、其中几个还没导入」，
 * 静默过滤会让候选数变少且无法解释。真正的跳过发生在导入阶段。
 */
function renderImportBulkList(probes) {
  const host = $('#ipResult');
  host.innerHTML = '';

  probes.forEach((probe) => {
    const kinds = new Set((probe.packs || []).map((pack) => pack.kind));
    const badges = [];
    if (kinds.has('behavior')) badges.push(el('span', { class: 'badge', text: '行为包' }));
    if (kinds.has('resource')) badges.push(el('span', { class: 'badge', text: '资源包' }));

    const registered = isCandidateRegistered(probe);
    if (registered) {
      // warn 样式与「导入游戏」候选列表的异常徽标同一档，全站只有这一种提醒观感
      badges.push(el('span', { class: 'badge warn', text: '已在列表中' }));
    }

    host.append(
      el('div', { class: 'subrow' }, [
        el('span', { class: 'truncate', text: probe.folderName || probe.path }),
        // 次要信息用小号字，避免与目录名抢注意力
        probe.displayName && probe.displayName !== probe.folderName
          ? el('span', { class: 'field-hint truncate', text: probe.displayName })
          : null,
        el('span', {
          class: 'subrow-keep',
          style: 'margin-left:auto;display:flex;gap:4px',
          // 同时列出两个徽标：候选缺包本不该出现（内核已跳过不合结构项），
          // 但只显示一个徽标会掩盖异常，宁可如实呈现
          text: ''
        }, badges)
      ])
    );
  });
}

/** 切到批量视图 */
function enterImportBulkView(probes) {
  importBulk.probes = probes;
  importBulk.active = true;

  renderImportBulkList(probes);
  setImportBulkFieldsVisible(false);

  const button = $('#btnDoImportProject');
  // 按钮文案按「真正会被导入的项数」算：候选里已存在的会被跳过，
  // 若仍写「导入全部 5 个」而实际只导入 2 个，数字对不上会让人怀疑是不是漏了。
  const pending = probes.filter((probe) => !isCandidateRegistered(probe)).length;
  button.textContent =
    pending === 0 ? `全部 ${probes.length} 个已在列表中` : `导入 ${pending} 个项目`;

  // pending === 0 在真实流程里不可达：候选来自「所选目录的上级目录」的子目录，
  // 而所选目录本身必须 probe 成功才轮到显示这个开关，所以它必然不在注册表里，
  // 至少贡献 1 个 pending。这里保留分支只是不让「除零式」的空批量视图出现，
  // 顺带给异常数据（例如 state.projects 被外部改成覆盖全部候选）一个安全兜底。
  button.toggleAttribute('aria-disabled', pending === 0);
}

/** 回到单项目视图：复用已存的 importProbe 重渲染，不再重复打内核 */
function exitImportBulkView({ uncheck = true } = {}) {
  importBulk.active = false;
  importBulk.probes = [];
  if (uncheck) $('#ipBulkToggle').checked = false;

  setImportBulkFieldsVisible(true);
  const button = $('#btnDoImportProject');
  button.textContent = '导入';

  if (importProbe) {
    renderImportResult(importProbe);
    button.removeAttribute('aria-disabled');
  } else {
    // 没有可用预检结果（理论上不该发生：批量开关只在预检成功后出现）
    const host = $('#ipResult');
    host.innerHTML = '';
    host.append(el('div', { class: 'subform-empty', text: '请重新选择项目目录' }));
    button.setAttribute('aria-disabled', 'true');
  }
}

/**
 * 勾选/取消「导入上级目录中全部的包」。
 *
 * 勾选后先扫一遍候选再切视图：不能让用户看到一个空的批量视图，
 * 所以无候选/扫描失败都自动退回单项目视图并说明原因。
 */
async function onImportBulkToggle() {
  const checked = $('#ipBulkToggle').checked;

  if (!checked) {
    exitImportBulkView({ uncheck: false });
    return;
  }

  if (!importBulk.root) {
    // 理论上不可达（无父目录时开关不显示），兜底避免留下空视图
    exitImportBulkView();
    toast('无法确定上级目录，请重新选择项目目录', 'error');
    return;
  }

  const button = $('#btnDoImportProject');
  button.setAttribute('aria-disabled', 'true');
  $('#ipResult').innerHTML = '';
  $('#ipResult').append(el('div', { class: 'subform-empty', text: '正在扫描上级目录…' }));

  try {
    const probes = await api.scanProjectDirs(importBulk.root);

    if (!Array.isArray(probes) || probes.length === 0) {
      exitImportBulkView();
      toast('该目录下没有符合项目结构的子目录', 'error');
      return;
    }

    enterImportBulkView(probes);
  } catch (error) {
    exitImportBulkView();
    // humanError 而非 describeError：内核/主进程抛出的错误经 IPC 会被 Electron
    // 包成 "Error invoking remote method 'core:invoke': Error: …"，
    // 原样展示就把英文通道名甩给用户了。humanError（本文件顶部）专剥这层前缀。
    toast(humanError(error), 'error');
  } finally {
    // 单项目视图下是否可点由 exitImportBulkView / 原预检决定，
    // 这里只在批量视图成功时保持可点（enterImportBulkView 已移除禁用）
    if (!importBulk.active && !importProbe) {
      button.setAttribute('aria-disabled', 'true');
    }
  }
}

/**
 * 批量导入：逐项调用 project.import，单个失败不中断。
 *
 * 为什么把 probe 里的 displayName / namespace 传下去，而不是按任务描述传空串：
 * 内核 project.import 对空 displayName 的处理是**回退到目录名**
 * （project.rs inspect_project_dir：`folder_name.clone()`），而不是读 manifest 的
 * header.name。若传空串，用户看到的项目名会从「阿尔法作品」退化成目录名「Alpha」，
 * 与单项目导入（用 probe.displayName 预填）不一致。
 * scanDirs 返回的 ImportProbe 已经带了正确的 displayName / namespace，
 * 直接透传即可，既符合「名称由内核推导」的意图，又与单项目导入口径一致。
 *
 * namespace 仍需判空后原样传：探针在取不到命名空间时给空串，内核按未设处理。
 */
async function doImportProjectBulk() {
  const button = $('#btnDoImportProject');
  button.setAttribute('aria-disabled', 'true');

  const imported = [];
  const skipped = [];
  const failed = [];

  try {
    for (const probe of importBulk.probes) {
      // 已在列表中的直接跳过，不入库尝试。
      //
      // 为什么必须在这里跳过而不是让它去撞内核：project.import 对已登记路径
      // 返回 Conflict「该项目已在列表中」。同一上级目录反复批量导入是很常见的
      // 操作，若把已导入项算进失败数，用户每次都会看到「N 个失败」，
      // 误以为自己弄坏了什么。跳过是正常结果，不是失败。
      if (isCandidateRegistered(probe)) {
        skipped.push(probe.folderName || probe.path);
        continue;
      }

      try {
        const record = await api.importProject({
          path: probe.path,
          // 用探针推导好的值，避免内核回退成目录名（见上方注释）
          namespace: probe.namespace || '',
          displayName: probe.displayName || ''
        });
        imported.push(record);
        state.projects.unshift({
          id: record.id,
          displayName: record.displayName,
          folderName: record.folderName,
          namespace: record.namespace,
          path: record.path,
          type: record.type,
          template: record.template,
          pinned: Boolean(record.pinned),
          updatedAt: record.updatedAt,
          packs: record.packs || [],
          gameId: record.gameId || null,
          lastWorldId: record.lastWorldId || null
        });
      } catch (error) {
        // 失败要记下目录名，否则「N 个失败」对用户毫无可操作性。
        // message 用 humanError：这条最终会出现在 toast 的「Z 个失败（首条原因）」里，
        // 直接用 describeError 会把 Electron 的英文前缀带进用户视野。
        failed.push({
          folderName: probe.folderName || probe.path,
          message: humanError(error)
        });
      }
    }

    if (imported.length > 0) {
      closeOverlay('modal-importproject');
      renderHome();
      goPage('dev');
      renderProjects();
    }

    toast(describeBulkImportResult(imported.length, skipped.length, failed), toastKindForBulk(imported, failed, skipped));
    if (failed.length > 0) {
      // 明细只在控制台留档：toast 空间有限，逐条列目录名会被截断
      console.warn('[import] 批量导入失败项：', failed);
    }
    if (skipped.length > 0) {
      console.info('[import] 批量导入跳过（已在列表中）：', skipped);
    }
  } finally {
    button.removeAttribute('aria-disabled');
  }
}

/**
 * 批量导入结果的汇总文案：成功 / 跳过 / 失败 三档可任意组合。
 *
 * 跳过与失败是**两种不同的事实**，必须分开说：
 *   - 跳过 = 本来就在列表里，什么都没发生，是正常结果；
 *   - 失败 = 尝试了但没成功，需要用户处理。
 * 混成一句「N 个失败」会让重复批量导入变成一次惊吓。
 */
function describeBulkImportResult(importedCount, skippedCount, failed) {
  const parts = [];
  if (importedCount > 0) parts.push(`已导入 ${importedCount} 个项目`);
  if (skippedCount > 0) parts.push(`${skippedCount} 个已在列表中跳过`);
  if (failed.length > 0) {
    // 首条失败原因带上，否则用户不知道从哪查起
    parts.push(`${failed.length} 个失败（${failed[0].message}）`);
  }

  // 三个计数全为 0（理论上不可达：候选非空才会进批量视图）
  if (parts.length === 0) return '没有可导入的项目';

  // 「已导入 X 个项目」是主句，其余用逗号并列；没有任何成功时不加主句
  return parts.join('，');
}

/** 汇总的 toast 类型：有失败用 error，只有跳过用 info，全成功才 success */
function toastKindForBulk(imported, failed, skipped) {
  if (failed.length > 0) return 'error';
  if (imported.length === 0 && skipped.length > 0) return 'info';
  return 'success';
}

/** 导入按钮的统一入口：按当前视图分派到批量或单项目 */
async function doImportProject() {
  if (importBulk.active) return doImportProjectBulk();

  if (!importProbe) return;

  const namespace = $('#ipNs').value.trim();
  const displayName = $('#ipTitleInput').value.trim();

  if (namespace !== '' && !NS_RULE.test(namespace)) {
    setFieldInvalid($('#ipNsField'), true);
    toast('命名空间仅允许小写字母、数字与下划线，且不能以数字开头', 'error');
    return;
  }
  setFieldInvalid($('#ipNsField'), false);

  if (!displayName) {
    toast('请填写作品名称', 'error');
    $('#ipTitleInput').focus();
    return;
  }

  const button = $('#btnDoImportProject');
  button.setAttribute('aria-disabled', 'true');

  try {
    const record = await api.importProject({
      path: importProbe.path,
      namespace,
      displayName
    });

    state.projects.unshift({
      id: record.id,
      displayName: record.displayName,
      folderName: record.folderName,
      namespace: record.namespace,
      path: record.path,
      type: record.type,
      template: record.template,
      pinned: Boolean(record.pinned),
      updatedAt: record.updatedAt,
      packs: record.packs || [],
      gameId: record.gameId || null,
      lastWorldId: record.lastWorldId || null
    });

    closeOverlay('modal-importproject');
    renderHome();
    goPage('dev');

    const packCount = (record.packs || []).length;
    toast(`已导入项目「${record.displayName}」，识别到 ${packCount} 个包`);
  } catch (error) {
    // 与同弹窗的批量路径、预检路径保持一致，统一用 humanError：
    // describeError 会把 "Error invoking remote method 'core:invoke': Error: …"
    // 整串英文前缀显示给用户。单项目失败带前缀、批量失败不带，风格割裂。
    toast(humanError(error), 'error');
  } finally {
    button.removeAttribute('aria-disabled');
  }
}

function initImportProjectModal() {
  $('#btnPickImportProject').addEventListener('click', pickImportProjectDir);
  $('#btnDoImportProject').addEventListener('click', doImportProject);
  $('#ipBulkToggle').addEventListener('change', onImportBulkToggle);
}

/* ---------- 项目右键菜单 ---------- */

let menuProject = null;
let menuCard = null;

function openProjectMenu(project, x, y, card) {
  menuProject = project;
  menuCard = card;

  $$('.pcard').forEach((node) => node.classList.remove('ctx'));
  card.classList.add('ctx');

  const pinItem = $('#ctxmenu [data-act="pin"]');
  const pinLabel = pinItem.querySelector('.ctx-label');
  if (pinLabel) pinLabel.textContent = project.pinned ? '取消置顶' : '置顶';

  openMenu($('#ctxmenu'), x, y);
}

function closeProjectMenu() {
  closeMenus();
  $$('.pcard').forEach((node) => node.classList.remove('ctx'));
  menuProject = null;
  menuCard = null;
}

function initProjectMenu() {
  const menu = $('#ctxmenu');

  menu.addEventListener('click', async (event) => {
    const item = event.target.closest('.ctx-item');
    if (!item || !menuProject) return;

    // 禁用项必须是彻底的 no-op：右键菜单是「点一下就可能删数据」的界面，
    // 任何半途而废的动作都比不响应更糟。这里在取 action 之前就返回，
    // 连 closeProjectMenu 都不做，让用户能看清 tooltip 再决定。
    if (item.getAttribute('aria-disabled') === 'true') return;

    const project = menuProject;
    const action = item.dataset.act;

    closeProjectMenu();

    switch (action) {
      case 'config':
        openConfig(project);
        break;
      case 'folder':
        window.mcdev?.shell.openPath(project.path).then((ok) => {
          if (!ok) toast('无法打开该目录', 'error');
        });
        break;
      case 'vscode':
        // 拉起 VS Code 需要执行 code 命令，shell.openPath 只能「用默认程序打开路径」
        // （对目录就是资源管理器），所以走主进程专门的 shell.openCode 通道。
        // 失败文案由主进程给出（未安装 / 不在 PATH 等），这里原样展示，不自己编原因。
        //
        // 先判断方法是否存在：preload 由主进程侧单独交付，界面可能先于它更新。
        // 少了这一步，用户点到的会是「openCode is not a function」这种英文栈信息，
        // 既看不懂也帮不上忙；转成中文可自助的说明才符合「诚实可用」的要求。
        if (typeof window.mcdev?.shell?.openCode !== 'function') {
          toast('当前版本尚不支持用 VS Code 打开，请更新后重试', 'error');
          break;
        }
        try {
          await window.mcdev.shell.openCode({ projectDir: project.path });
          toast(`已在 VS Code 中打开「${project.displayName}」`);
        } catch (error) {
          // 必须过 humanError()：主进程抛出的中文文案会被 Electron 包成
          // "Error invoking remote method 'shell:open-code': Error: 未找到 VS Code…"，
          // 原样透传就把英文通道名甩给用户了。humanError 专门剥这两层前缀，
          // 保留真正可读的中文原因（见文件顶部该函数注释）。
          toast(humanError(error), 'error');
        }
        break;
      // 'copy'（复制项目）已从菜单彻底移除，见下方历史说明。
      case 'export':
        // 打开导出弹窗（项目模式）：真正的打包由内核 export.project 完成，
        // 弹窗负责手机字段与校验，成功后展示压缩包完整路径。
        openExportModal({ mode: 'project', project });
        break;
      case 'pin':
        try {
          const next = !project.pinned;
          await api.pinProject(project.id, next);
          project.pinned = next;
          renderProjects();
          toast(next ? '已置顶' : '已取消置顶');
        } catch (error) {
          toast(describeError(error), 'error');
        }
        break;
      case 'remove':
        askConfirm({
          title: '从列表移除',
          body: `「${project.displayName}」将从项目列表移除，磁盘上的目录与文件保持不动，之后仍可通过「导入项目」加回来。`,
          okLabel: '移除',
          onOk: async () => {
            try {
              await api.removeProject(project.id);
              state.projects = state.projects.filter((node) => node.id !== project.id);
              renderProjects();
              renderHome();
              toast('已移除');
            } catch (error) {
              toast(describeError(error), 'error');
            }
          }
        });
        break;
      case 'delete':
        askConfirm({
          title: '删除项目',
          body:
            `将从磁盘永久删除「${project.displayName}」的整个目录：` +
            `${project.path}。其中的行为包、资源包与脚本会一并删除，无法恢复。`,
          okLabel: '永久删除',
          danger: true,
          onOk: async () => {
            try {
              await api.deleteProject(project.id);
              state.projects = state.projects.filter((node) => node.id !== project.id);
              renderProjects();
              renderHome();
              toast(`项目「${project.displayName}」已删除`);
            } catch (error) {
              toast(describeError(error), 'error');
            }
          }
        });
        break;
      default:
        break;
    }
  });

  document.addEventListener('click', (event) => {
    if (!menuProject) return;
    if (event.target.closest('#ctxmenu')) return;
    closeProjectMenu();
  });

  window.addEventListener(
    'scroll',
    () => {
      if (menuProject) closeProjectMenu();
    },
    true
  );

  window.addEventListener('resize', () => {
    if (menuProject) closeProjectMenu();
  });
}

/* 「复制项目」已从右键菜单彻底移除，连同曾经存在的 duplicateProject()。
   删掉它的原因：那个函数是纯前端假象——伪造 id、用 `${path}-copy` 拼出一个
   并不存在的目录，只往内存数组里塞一条记录，磁盘上什么都没发生。用户以为
   复制成功了，重启后副本消失。真实现需要内核新增 project.duplicate 并重写
   两个 manifest 的 UUID（否则同一份包会被游戏视为重复挂载），成本与风险都
   不小，故不做；与其留一个骗人的入口，不如整项拿掉。 */

/* ============================================================
   游戏页
   ============================================================ */

function filteredGames() {
  if (state.gameFilter === 'ok') return state.games.filter((item) => item.status === 'ok');
  if (state.gameFilter === 'bad') return state.games.filter((item) => item.status !== 'ok');
  return state.games;
}

/**
 * 把内核 game.list / game.refresh 返回的条目映射成界面模型。
 *
 * 显式逐字段映射而不是整体透传：内核会陆续加字段（例如 download.commit
 * 现在会带 registered），界面只认识自己渲染的那几项，多余的字段不进 state，
 * 免得将来某处不小心按「有字段就算有功能」去用。
 */
function mapGames(games) {
  return games.map((g) => ({
    id: g.id,
    version: g.version,
    path: g.path,
    clientType: g.clientType,
    engines: g.engines || ['opengl'],
    status: g.status,
    addedAt: g.addedAt,
    default: Boolean(g.default),
    fileCount: g.fileCount || 0
  }));
}

/**
 * 重新检查全部游戏环境，返回刷新后的 state.games。
 *
 * 「检查全部」与每行的「重新检查」是同一件事，只是一次看 N 行还是 1 行，
 * 所以抽成公共函数：两处各写一份必然会在某次改动后不同步（之前「检查全部」
 * 就只是个 toast，什么也没检查）。
 */
async function recheckGames() {
  const games = await api.refreshGames();
  state.games = mapGames(games);
  renderGames();
  renderHome();
  syncSettings();
  return state.games;
}

/**
 * 移除一个已登记的游戏版本（从列表移除配置，不动磁盘文件）。
 *
 * force 语义与内核 game.remove 对齐：
 *   false（默认）→ 若该版本仍被项目引用，内核返回 Conflict，这里转成二次确认；
 *   true         → 用户已被告知影响，重试时带 force，内核清掉项目的版本绑定后移除。
 */

/**
 * 【重要背景：为什么这里靠字符串匹配，而不是 error.kind】
 *
 * 内核的 Conflict 错误里其实带了结构化信息
 * （error.data = { kind: 'Conflict', projects: [...] }，见 core/src/route.rs
 * 的 game.remove 分支），但**这些字段到不了渲染层**。
 *
 * 原因：主进程把内核错误原样 throw 出 IPC handler 时，Electron 只把
 * Error.message 序列化过来。自定义挂在 error 上的 kind / code / data
 * 在跨进程时全部丢失，渲染进程拿到的 Error 上这些键根本不存在。
 *
 * 实测确认（Electron 45.4.1，最小复现：handler 里 throw 一个带
 * kind='Conflict'、data={projects:[...]} 的 Error）：
 *   渲染侧 error.message = "Error invoking remote method 'x': Error: 该版本正被..."
 *   error.kind === undefined        → true
 *   error.data === undefined        → true
 *   Object.keys(error).length       → 0
 * （同一实验里消息正文与其中的中文项目名都完好，只有自定义属性丢了。）
 *
 * 因此 P1-5 的前端只能退一步，用内核那条**固定措辞**的消息前缀来识别
 * Conflict。这是个脆弱点，后人必须知道：
 *   - 它依赖 core/src/route.rs 里那句「该版本正被以下项目引用：…」不被改写；
 *   - 内核若改了文案，这里会静默退化成普通的错误 toast（不会误删数据，
 *     但用户看不到二次确认）；
 *   - 根治办法是让主进程把错误包成结构化返回值（例如 { ok:false, kind, data, message }）
 *     再交给渲染层，那需要改主进程通道，不在本层职责内。
 *
 * 注：本文件其他位置的 error.kind 判断（如 test.stop 的 Conflict）同样不可靠，
 * 属于同一历史包袱，本轮只修 game.remove 这一条真正影响数据安全的路径。
 */
function removeGameConfig(game, { force = false } = {}) {
  return api.removeGame(game.id, force).then(() => {
    state.games = state.games.filter((node) => node.id !== game.id);
    renderGames();
    renderHome();
    // 默认版本顺延由内核负责（它只挑 status 为 ok 的版本，全坏才留空），
    // 前端原来在这里乐观地把 state.games[0] 设成默认，会和内核选出不同的版本，
    // 界面上「默认」徽标与设置页下拉就对不上。这里以内核结果为准重拉一次。
    return api.getConfig().then((config) => {
      state.config.defaultGameId = config.defaultGameId || null;
      state.games.forEach((node) => {
        node.default = node.id === state.config.defaultGameId;
      });
      renderGames();
      renderHome();
      syncSettings();
      toast('已移除配置');
    });
  }).catch((error) => {
    // 识别依据是消息前缀而非 error.kind —— 原因见上方【重要背景】注释块。
    if (!force && String(error && error.message).includes('该版本正被以下项目引用')) {
      const names = referencedProjectNames(error.message);
      askConfirm({
        title: '版本仍被项目引用',
        body:
          `${names || '部分项目'}仍绑定着 ${game.version}。` +
          '继续移除会清除这些项目的版本绑定，下次开测需要重新指定版本；' +
          '磁盘上的游戏文件不会被删除。',
        okLabel: '仍要移除',
        danger: true,
        onOk: () => removeGameConfig(game, { force: true })
      });
      return;
    }
    toast(describeError(error), 'error');
  });
}

/**
 * 从内核的 Conflict 消息里抠出项目名。
 *
 * 消息格式固定为「该版本正被以下项目引用：A、B。继续移除将清除…」（route.rs），
 * 但 error.data.projects 到不了渲染层（原因见 removeGameConfig 上方的
 * 【重要背景】注释块），只能从这条消息里取。
 * 取不到时返回空串，由调用方退化成「部分项目」，不会因此编造项目名。
 *
 * 实测：真实内核消息经 IPC 后正则仍能命中，取到「引用检查项目」这样的完整名称。
 */
function referencedProjectNames(message) {
  const match = /该版本正被以下项目引用：([^。]+)/.exec(String(message || ''));
  return match ? match[1].trim() : '';
}

function renderGames() {
  const host = $('#gameList');
  const emptyHost = $('#gameEmpty');
  host.innerHTML = '';
  emptyHost.innerHTML = '';

  const list = filteredGames();
  const okCount = state.games.filter((item) => item.status === 'ok').length;
  $('#gameSub').textContent = `${state.games.length} 个环境，${okCount} 个可用`;

  if (list.length === 0) {
    emptyHost.append(
      el('div', { class: 'empty' }, [
        el('div', { class: 'empty-icon' }, [icon('#i-game')]),
        el('div', { class: 'empty-title', text: '没有符合条件的游戏环境' }),
        el('div', { class: 'empty-desc', text: '导入已有游戏目录，或从开发者平台下载' })
      ])
    );
    return;
  }

  list.forEach((game) => {
    const statusBadge =
      game.status === 'ok'
        ? el('span', { class: 'badge ok' }, [el('span', { class: 'dot ok' }), '可用'])
        : game.status === 'missing'
          ? el('span', { class: 'badge warn' }, [el('span', { class: 'dot warn' }), '文件缺失'])
          : el('span', { class: 'badge danger' }, [el('span', { class: 'dot danger' }), '配置异常']);

    const row = el('div', { class: 'row' }, [
      el('div', { class: 'row-main' }, [
        el('div', { class: 'row-title' }, [
          game.version,
          game.default ? el('span', { class: 'badge accent', text: '默认' }) : null,
          statusBadge
        ]),
        el('div', { class: 'row-sub', text: game.path })
      ]),
      el('div', { class: 'row-time', text: `${timeAgo(game.addedAt)}添加` }),
      el('div', { class: 'row-actions' }, [
        game.default
          ? null
          : el('button', {
              class: 'btn xs',
              onclick: async () => {
                try {
                  await api.setDefaultGame(game.id);
                  state.games.forEach((node) => {
                    node.default = node.id === game.id;
                  });
                  state.config.defaultGameId = game.id;
                  renderGames();
                  renderHome();
                  syncSettings();
                  toast(`默认版本已切换为 ${game.version}`);
                } catch (error) {
                  toast(describeError(error), 'error');
                }
              }
            }, ['设为默认']),
        el('button', {
          class: 'icon-btn sm',
          title: '打开目录',
          onclick: () => window.mcdev?.shell.openPath(game.path)
        }, [icon('#i-folder')]),
        el('button', {
          class: 'icon-btn sm',
          title: '重新检查',
          onclick: async () => {
            try {
              // 单行重新检查：只关心这一个版本的结果
              const fresh = await recheckGames();
              const item = fresh.find((g) => g.id === game.id);
              toast(
                item && item.status === 'ok'
                  ? `${game.version} 文件完整`
                  : `${game.version} 文件缺失`
              );
            } catch (error) {
              toast(describeError(error), 'error');
            }
          }
        }, [icon('#i-refresh')]),
        el('button', {
          class: 'icon-btn sm',
          title: '移除配置',
          onclick: () => {
            askConfirm({
              title: '移除游戏配置',
              body: `仅从列表移除 ${game.version}，不会删除磁盘上的游戏文件。`,
              okLabel: '移除',
              // 先过一道普通确认，再交给 removeGameConfig：
              // 若内核回 Conflict（版本仍被项目引用），它会在 catch 里换成
              // 一个列出项目名、主按钮为危险色的二次确认，用户始终知情。
              onOk: () => removeGameConfig(game)
            });
          }
        }, [icon('#i-trash')])
      ])
    ]);

    host.append(row);
  });
}

function initGamePage() {
  $('#gameFilter').addEventListener('click', (event) => {
    const btn = event.target.closest('button[data-filter]');
    if (!btn) return;
    state.gameFilter = btn.dataset.filter;
    $$('#gameFilter button').forEach((node) => {
      node.setAttribute('aria-selected', String(node === btn));
    });
    renderGames();
  });

  // 「检查全部」是真实执行：与每行的「重新检查」共用 recheckGames()，
  // 一次重扫全部已登记环境并回填 state。按钮在请求期间禁用，避免堆叠多次扫描。
  $('#btnCheckAll').addEventListener('click', async () => {
    const button = $('#btnCheckAll');
    button.setAttribute('aria-disabled', 'true');
    try {
      await recheckGames();
      const bad = state.games.filter((item) => item.status !== 'ok').length;
      toast(
        bad === 0
          ? `已检查 ${state.games.length} 个环境，全部可用`
          : `已检查 ${state.games.length} 个环境，${bad} 个需要处理`,
        bad === 0 ? 'success' : 'info'
      );
    } catch (error) {
      toast(describeError(error), 'error');
    } finally {
      button.removeAttribute('aria-disabled');
    }
  });
}

/* ============================================================
   开测弹窗
   ============================================================ */

function openTest(projectId) {
  const project = state.projects.find((item) => item.id === projectId) || state.projects[0];
  if (!project) {
    toast('先创建一个项目', 'error');
    return;
  }

  state.test.projectId = project.id;

  // 每次打开开测弹窗都按该项目重置：默认不勾选任何额外模组，
  // 也不带入上一次新建世界的参数（只有本次在弹出的世界窗里新建才下发 world）。
  state.test.extraProjectIds = [];
  state.test.worldOptions = null;

  // 选游戏版本：项目指定 → 全局默认 → 第一个可用项
  // 三级兜底，避免数据尚未加载时选中为空
  const usable = state.games.filter((item) => item.status === 'ok');
  const preferredGame =
    state.games.find((item) => item.id === project.gameId) ||
    state.games.find((item) => item.id === state.config.defaultGameId) ||
    state.games.find((item) => item.default) ||
    usable[0] ||
    null;

  const gameId = preferredGame ? preferredGame.id : null;
  state.test.gameId = gameId;

  const boundWorlds = state.worlds.filter((item) => item.projectId === project.id);
  const preferred =
    boundWorlds.find((item) => item.levelId === project.lastWorldId) ||
    boundWorlds[0] ||
    // 没有绑定世界时，退回第一个已有存档，避免打开即空白
    state.worlds.find((item) => !item.projectId) ||
    null;
  state.test.worldId = preferred ? preferred.levelId : null;

  // 渲染引擎：跟随客户端能力，不可用时退回 OpenGL
  const allowedEngines = preferredGame ? preferredGame.engines || ['opengl'] : ['opengl'];
  if (!allowedEngines.includes(state.test.engine)) {
    state.test.engine = 'opengl';
  }

  $('#mtTitle').textContent = `开发测试 — ${project.displayName}`;
  $('#mtLead').textContent = `热重载按键 ${state.config.hotReloadKeyLabel}`;

  renderTestGames();
  renderTestWorlds();
  renderTestMods();
  renderTestEngines();

  $('#mtPlayer').value = state.test.playerName;
  $('#mtSkin').value = state.test.skin;

  renderTestRunning();
  openOverlay('modal-test');

  // 弹窗打开期间持续核对运行态：游戏可能自己退出，界面不能一直停在「运行中」
  startTestPolling();

  // 弹窗先用已知状态渲染，再与内核核对一次真实会话
  refreshTestSession();
}

function renderTestGames() {
  const select = $('#mtGame');
  select.innerHTML = '';

  state.games.forEach((game) => {
    const option = el('option', { value: game.id }, [
      game.version + (game.status === 'ok' ? '' : '（不可用）')
    ]);
    if (game.status !== 'ok') option.disabled = true;
    if (game.id === state.test.gameId) option.selected = true;
    select.append(option);
  });

  if (!state.games.some((game) => game.status === 'ok')) {
    select.append(el('option', { value: '', disabled: true, selected: true }, ['没有可用游戏环境']));
  }
}

function renderTestWorlds() {
  const host = $('#mtWorlds');
  host.innerHTML = '';

  const bound = state.worlds.filter((item) => item.projectId === state.test.projectId);
  // 未绑定任何项目的存档：也允许直接选用（读取存档做测试）
  const others = state.worlds.filter((item) => !item.projectId);

  const buildRow = (world, isBound) => {
    const selected = world.levelId === state.test.worldId;

    const row = el('div', {
      class: `subrow${selected ? ' selected' : ''}`,
      role: 'radio',
      tabindex: '0',
      'aria-checked': String(selected),
      title: isBound ? '该项目绑定的世界' : '未绑定项目的已有存档'
    }, [
      el('span', { class: 'radio' }),
      el('span', { class: 'truncate', text: world.displayName }),
      !isBound ? el('span', { class: 'badge', text: '已有存档' }) : null,
      el('span', {
        class: 'badge',
        style: 'margin-left:auto;font-variant-numeric:tabular-nums',
        text: formatSize(world.sizeMb)
      }),
      el('span', { class: 'subrow-trail' }, [
        el('button', {
          class: 'icon-btn sm',
          // 产物是真正的 zip 压缩包（内核 export.world 打包），不再是目录副本
          title: '导出世界为 zip 压缩包',
          onclick: (event) => {
            event.stopPropagation();
            exportWorld(world);
          }
        }, [icon('#i-export')])
      ])
    ]);

    const choose = () => {
      state.test.worldId = world.levelId;
      // 改选已有存档：这次不再新建世界，清掉世界参数，避免覆盖旧存档的参数。
      // 刚新建出来的世界（created）保留参数，用户点它自己也还是新建的那一份。
      if (!world.created) state.test.worldOptions = null;
      // 未绑定的存档：选中即绑定到当前项目
      if (!isBound && state.test.projectId) {
        api
          .bindWorld({
            levelId: world.levelId,
            projectId: state.test.projectId,
            displayName: world.displayName
          })
          .then(() => {
            world.projectId = state.test.projectId;
          })
          .catch(() => null);
      }
      renderTestWorlds();
    };

    row.addEventListener('click', choose);
    row.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        choose();
      }
    });

    return row;
  };

  if (bound.length > 0) {
    host.append(el('div', { class: 'subform-label', text: '该项目' }));
    bound.forEach((world) => host.append(buildRow(world, true)));
  }

  if (others.length > 0) {
    host.append(el('div', { class: 'subform-label', text: '已有存档' }));
    others.forEach((world) => host.append(buildRow(world, false)));
  }

  if (bound.length === 0 && others.length === 0) {
    host.append(el('div', { class: 'subform-empty', text: '没有可用存档，先新建一个' }));
  }

  host.append(
    el('button', {
      class: 'subrow-add',
      onclick: () => openWorldModal()
    }, [icon('#i-plus'), '新建世界'])
  );
}

/**
 * 导出单个存档为 zip 压缩包（世界模式）。
 *
 * 历史：这里原来是「目录副本」链路（core.invoke('world.export') → 复制成
 * `<levelId>.mcworld` 目录）。那个产物名字像压缩包、实际是文件夹，容易让用户
 * 按扩展名双击导入而失败，所以本轮换成真正的 zip 打包。
 *
 * 现链路（契约 v1）：
 *   1. 打开导出弹窗（世界模式）收集导出目录与压缩包名
 *   2. 内核 export.world({ levelId, targetZip, embedPacks, useGitignore })
 *   3. 进度/完成/失败/取消经 export.* 通知 → 主进程转发 export:event → 弹窗渲染
 *
 * 内核的 world.export（目录副本）仍然保留，只是前端不再走它。
 */
function exportWorld(world) {
  openExportModal({ mode: 'world', world });
}

/* ============================================================
   导出弹窗（项目 / 世界共用）
   ------------------------------------------------------------
   契约见 docs/导出功能.md。前端只负责三件事：
   收集并校验字段、驱动进度视图、展示结果；打包本身全在内核。
   ============================================================ */

/**
 * 导出弹窗的界面状态。
 *
 * 全部挂在这个对象上而不是查 DOM：进度视图与表单视图共用同一批节点，
 * 靠读 DOM 反推当前阶段既脆弱又容易与渲染不同步。
 *
 * phase: form（填表）| running（打包中）| success（已完成）| failed（可重试）
 */
const exportUi = {
  phase: 'form',
  mode: 'project', // project | world
  project: null,
  world: null,
  // 内核任务是否已启动：用于区分「还没开始」与「已开始但还没收到第一条进度」
  started: false,
  // 取消请求中：避免重复调用 export.cancel
  cancelling: false,
  // export:event 的退订函数；关弹窗/离开进度视图时必须调用
  offEvent: null,
  // 最近一次结果（成功路径用于「打开所在目录」）
  resultPath: '',
  // 覆盖确认后重试用的一次性标记，避免重复弹同一个确认框
  overwriteConfirmed: false
};

/** Windows 文件名保留名：这些名字即使带扩展名也不允许作文件名 */
const EXPORT_RESERVED_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/** 文件名里不允许出现的字符（含路径分隔符，防止穿越到别的目录） */
const EXPORT_ILLEGAL_CHARS = /[<>:"/\\|?*\x00-\x1f]/;

/**
 * 校验压缩包名，返回错误文案；合法返回空串。
 *
 * 只校验「文件名」本身（不含目录）。与内核的 targetZip 校验保持同一口径，
 * 但前端必须**先**给出即时反馈——等点导出再被内核拒绝，用户已经填完一堆字段了。
 *
 * 注意不能直接复用 ILLEGAL_FOLDER：那条规则含 \s，是给项目目录名用的
 * （目录名禁空格），而文件名允许空格（如「我的 存档.zip」）。
 */
function validateExportName(name) {
  const value = String(name || '').trim();
  if (value === '') return '请填写压缩包名称';
  if (!/\.zip$/i.test(value)) return '压缩包名称必须以 .zip 结尾';
  // 只取去掉 .zip 的主干做保留名判断：「CON.zip」同样是非法名
  const stem = value.replace(/\.zip$/i, '');
  if (stem === '') return '压缩包名称不能为空';
  if (stem !== stem.trim()) return '压缩包名称首尾不能有空格';
  if (EXPORT_ILLEGAL_CHARS.test(stem)) return '名称不能包含 \\ / : * ? " < > | 等字符';
  if (/[. ]$/.test(stem)) return '名称不能以点或空格结尾';
  // 保留名判断按主干的第一段：CON.txt.zip 里 CON 仍然是保留名
  const firstSegment = stem.split('.')[0];
  if (EXPORT_RESERVED_NAMES.test(firstSegment)) {
    return `「${firstSegment}」是系统保留名，请换一个`;
  }
  if (value.length > 120) return '名称过长，请控制在 120 个字符以内';
  return '';
}

/** 默认压缩包名：按契约第 10 条由前端生成，内核不参与命名 */
function defaultExportName({ mode, project, world }) {
  if (mode === 'project') {
    const title = (project && project.displayName) || '项目';
    return `Cpp_AddOn_${sanitizeNameForFile(title)}.zip`;
  }
  // 世界名取不到时回退 levelId（契约第 10 条的兜底口径）
  const label = (world && world.displayName) || (world && world.levelId) || '世界';
  return `Cpp_Map_${sanitizeNameForFile(label)}.zip`;
}

/** 把作品名/世界名收敛成可用作文件名的片段：去非法字符，空则回退 */
function sanitizeNameForFile(text) {
  const cleaned = String(text || '')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/, '');
  return cleaned || '未命名';
}

/** 取导出目录输入框的当前值 */
function exportDirValue() {
  return ($('#exDir').value || '').trim();
}

/**
 * 应用当前 phase：切换三个视图的显隐、按钮可用性与标题。
 *
 * 这里是「哪些能点」的唯一裁决点——分散在各个事件里改 disabled，
 * 迟早会出现「进度中还能重复点导出」这类漏洞。
 */
function renderExportUi() {
  const phase = exportUi.phase;
  const running = phase === 'running';
  const success = phase === 'success';

  // 用 .hidden 工具类而不是 el.hidden 属性：
  //   `.btn` 是 display:inline-flex、`.switch-row` 是 display:flex，
  //   都压过浏览器默认的 [hidden]{display:none}，改 hidden 属性不会真的隐藏
  //   （截图实测：表单态下「打开所在目录 / 完成」全挤在底栏）。
  //   仓库给每个 display:flex 的类单独补过 .xxx[hidden]，但 .btn 与 .switch-row
  //   没有；CSS 不在本轮写作用域内，所以统一用 base.css 里
  //   `.hidden { display: none !important }` 这条既有工具类。
  const setShown = (selector, shown) => {
    const node = $(selector);
    if (!node) return;
    node.classList.toggle('hidden', !shown);
  };

  setShown('#exForm', !running && !success);
  setShown('#exProgress', running);
  setShown('#exResult', success);

  // 关闭「×」在打包中禁用：中途关窗会让用户以为任务没了，而内核仍在写盘。
  // 但「取消」必须始终可用——它是打包中唯一能中止任务的出口。
  // 这里两个按钮的可用性**不同**，不能一起处理。
  const closeBtn = $('#exClose');
  if (running) closeBtn.setAttribute('aria-disabled', 'true');
  else closeBtn.removeAttribute('aria-disabled');

  const cancelBtn = $('#exCancel');
  // 取消请求发出后禁用，避免重复调用 export.cancel；其余时候都可点
  if (running && exportUi.cancelling) cancelBtn.setAttribute('aria-disabled', 'true');
  else cancelBtn.removeAttribute('aria-disabled');

  // 导出按钮只在表单态出现；进度态给「取消」，成功态给「完成」
  setShown('#btnDoExport', !running && !success);
  setShown('#exCancel', !success);
  setShown('#exOpenFolder', success && Boolean(exportUi.resultPath));
  setShown('#exCloseResult', success);

  // 进度条与文案
  if (running) {
    $('#exProgressLabel').textContent = exportUi.cancelling ? '正在取消' : '正在打包';
  }

  // 表单态才需要根据字段校验刷新按钮（见 refreshExportSubmit）
  if (phase === 'form') refreshExportSubmit();
}

/**
 * 表单态下重新计算「导出」按钮可用性与内联提示。
 *
 * 两条禁用理由：导出目录为空、压缩包名不合法。都不满足才可点。
 */
function refreshExportSubmit() {
  const dir = exportDirValue();
  const nameError = validateExportName($('#exName').value);
  const dirMissing = dir === '';

  const hint = $('#exNameHint');
  // 名字还没动过时不报错，避免一打开弹窗就红一片
  const touched = $('#exName').dataset.touched === '1';
  if (hint) {
    hint.textContent = nameError && touched ? nameError : '';
    hint.style.color = nameError && touched ? 'var(--danger)' : '';
  }
  setFieldInvalid($('#exName').closest('.field'), Boolean(nameError && touched));

  const blocked = dirMissing || Boolean(nameError);
  // 必须 setAttribute('aria-disabled', 'true') 而非 toggleAttribute：
  // toggleAttribute 产生的是**空值属性** aria-disabled=""，而全站禁用样式
  // 选择器是 [aria-disabled="true"]，空值不匹配 → 按钮看着可点、实际被逻辑拦住。
  // 已用探针实测：toggleAttribute 版本读回来是 ""，样式不生效。
  if (blocked) $('#btnDoExport').setAttribute('aria-disabled', 'true');
  else $('#btnDoExport').removeAttribute('aria-disabled');
  return !blocked;
}

/** 显示/隐藏表单顶部提示条（用于覆盖确认等需要醒目说明的场合） */
function showExportNotice(title, desc) {
  const notice = $('#exNotice');
  if (!title) {
    notice.classList.add('hidden');
    return;
  }
  $('#exNoticeTitle').textContent = title;
  $('#exNoticeDesc').textContent = desc || '';
  notice.classList.remove('hidden');
}

/**
 * 打开导出弹窗。
 *
 * @param {{ mode: 'project'|'world', project?: object, world?: object }} options
 */
function openExportModal({ mode, project = null, world = null }) {
  // 上一次任务如果还在跑，先拒绝——内核同一时刻只允许一个导出任务，
  // 这里抢在打开前说明，比让用户填完再被内核拒绝要好。
  if (exportUi.phase === 'running') {
    toast('已有导出任务在进行中，请等待完成或取消', 'error');
    return;
  }

  exportUi.mode = mode;
  exportUi.project = project;
  exportUi.world = world;
  exportUi.phase = 'form';
  exportUi.started = false;
  exportUi.cancelling = false;
  exportUi.resultPath = '';
  exportUi.overwriteConfirmed = false;

  $('#exTitle').textContent = mode === 'project' ? '导出项目' : '导出世界';

  // 导出目录默认沿用上次选过的目录（同一次会话内反复导出很常见）
  $('#exDir').value = state.lastExportDir || '';

  const nameInput = $('#exName');
  nameInput.value = defaultExportName({ mode, project, world });
  delete nameInput.dataset.touched;

  // 世界模式才显示「内嵌项目包」；项目模式没有这个概念。
  // 用 .hidden 类（.switch-row 是 display:flex，hidden 属性压不住）。
  $('#exEmbedRow').classList.toggle('hidden', mode !== 'world');
  $('#exEmbedPacks').checked = false;

  // 内嵌项目包要求世界已绑定项目，未绑定时把开关禁用并说明原因，
  // 而不是让用户勾上再被内核拒绝
  if (mode === 'world') {
    const bound = world && world.projectId
      ? state.projects.find((item) => item.id === world.projectId)
      : null;
    const checkbox = $('#exEmbedPacks');
    checkbox.disabled = !bound;
    if (!bound) {
      checkbox.checked = false;
      $('#exEmbedRow').querySelector('.field-hint').textContent =
        '该世界未绑定项目，无法内嵌资源包';
    } else {
      $('#exEmbedRow').querySelector('.field-hint').textContent =
        '把该世界绑定项目的资源包与行为包一并导出';
    }
  }

  showExportNotice('', '');
  $('#exFill').style.width = '0%';
  $('#exPct').textContent = '0%';
  $('#exProgressCount').textContent = '0 / 0 个条目';
  $('#exCurrentFile').textContent = '准备中';

  renderExportUi();
  openOverlay('modal-export');
}

/** 组装 targetZip：导出目录 + 文件名，统一用反斜杠（Windows 路径） */
function buildTargetZip() {
  const dir = exportDirValue().replace(/[\\/]+$/, '');
  const name = $('#exName').value.trim();
  const sep = dir.includes('/') && !dir.includes('\\') ? '/' : '\\';
  return `${dir}${sep}${name}`;
}

/** 判断 preload 的 export 域是否就绪（主进程侧单独交付，可能晚于界面） */
function exportBridge() {
  const bridge = window.mcdev && window.mcdev.export;
  if (!bridge || typeof bridge.project !== 'function' || typeof bridge.world !== 'function') {
    return null;
  }
  return bridge;
}

/**
 * 点击「导出」后的主流程。
 *
 * 顺序很重要：先本地校验 → 目标存在则二次确认 → 订阅事件 → 调内核。
 * 订阅必须早于调用：内核任务可能在 invoke 的 Promise 回来之前就发出第一条
 * 进度通知，晚订阅会丢掉开头几条。
 */
async function startExport() {
  if (exportUi.phase !== 'form') return;
  if (!refreshExportSubmit()) return;

  const bridge = exportBridge();
  if (!bridge) {
    toast('当前版本尚不支持导出，请更新后重试', 'error');
    return;
  }

  const targetZip = buildTargetZip();
  const useGitignore = $('#exUseGitignore').checked;
  const embedPacks = exportUi.mode === 'world' ? $('#exEmbedPacks').checked : false;

  // 覆盖语义：内核会直接删掉已存在的 targetZip（契约第五节第 2 条）。
  // 前端无法自查文件是否存在（渲染进程无 fs），故先做一次显式确认，
  // 确认后 overwriteConfirmed 为 true 再进入本函数，直接往下走。
  if (!exportUi.overwriteConfirmed) {
    confirmExportOverwrite(targetZip);
    return;
  }
  exportUi.overwriteConfirmed = false;

  // 记住这次的目录，下次打开预填
  state.lastExportDir = exportDirValue();

  exportUi.phase = 'running';
  exportUi.started = false;
  exportUi.cancelling = false;
  $('#exProgressLabel').textContent = '正在打包';
  $('#exFill').style.width = '0%';
  $('#exPct').textContent = '0%';
  $('#exProgressCount').textContent = '0 / 0 个条目';
  $('#exCurrentFile').textContent = '收集文件清单';
  renderExportUi();

  subscribeExportEvents();

  try {
    if (exportUi.mode === 'project') {
      await bridge.project({
        projectId: exportUi.project.id,
        targetZip,
        useGitignore
      });
    } else {
      await bridge.world({
        levelId: exportUi.world.levelId,
        targetZip,
        embedPacks,
        useGitignore
      });
    }
    exportUi.started = true;
  } catch (error) {
    // 同步拒绝（参数非法/项目不存在/已有任务在跑）不会再有通知，直接回表单可重试
    exportUi.phase = 'failed';
    unsubscribeExportEvents();
    renderExportUi();
    exportUi.phase = 'form';
    renderExportUi();
    showExportNotice('导出未能开始', humanError(error));
    toast(humanError(error), 'error');
  }
}

/**
 * 覆盖确认：用户点了「继续导出」才真正开始。
 *
 * 为什么这里不是「先查文件是否存在、存在才问」：
 * 渲染进程没有 fs，preload 也没有暴露「路径是否存在」的通道。为一个提示
 * 新增跨层通道不划算，还会把「是否覆盖」的判定拆成前端/内核两套。
 * 所以把确认无条件做一次，文案里写清「若同名文件已存在会被覆盖」——
 * 诚实告知，比假装检测过更可靠；多问一次的成本远低于悄悄覆盖旧包。
 *
 * 流程用标记而非 Promise 包裹：askConfirm 是回调式的，没有取消回调，
 * 用 Promise + 观察 DOM 去猜「用户点了取消」既复杂又容易漏路径
 * （modal-confirm 有关闭按钮、Esc 多条关闭途径）。改成：
 * 确认后置标记再调用 startExport，startExport 看到标记就直接往下走。
 */
function confirmExportOverwrite(targetZip) {
  askConfirm({
    title: '确认导出',
    body:
      `即将导出到：${targetZip}。` +
      '若该位置已有同名压缩包，它会被直接覆盖且无法恢复。',
    okLabel: '继续导出',
    // danger：覆盖是不可恢复操作，按规范 7.2 用砖红实心主按钮
    danger: true,
    onOk: () => {
      exportUi.overwriteConfirmed = true;
      startExport();
    }
  });
}

/** 订阅 export:event；重复调用安全（已有订阅时先退订） */
function subscribeExportEvents() {
  unsubscribeExportEvents();
  const bridge = exportBridge();
  if (!bridge || typeof bridge.onEvent !== 'function') return;
  exportUi.offEvent = bridge.onEvent(handleExportEvent);
}

/** 退订 export:event：关窗、切换任务、终态后都要调用，否则监听器会累积 */
function unsubscribeExportEvents() {
  if (typeof exportUi.offEvent === 'function') {
    try {
      exportUi.offEvent();
    } catch {
      /* 退订失败不影响界面 */
    }
  }
  exportUi.offEvent = null;
}

/**
 * 处理内核导出通知（经主进程转发为 { type, ... }）。
 *
 * 只认契约定义的四种 type；未知 type 忽略而不是猜——猜错会把界面推进到
 * 一个没有对应视图的状态。
 */
function handleExportEvent(event) {
  if (!event || typeof event !== 'object') return;
  const type = event.type;
  if (type !== 'progress' && type !== 'done' && type !== 'failed' && type !== 'cancelled') return;

  // 还没进入进度视图（极端时序）时，进度事件也要能推进界面
  if (exportUi.phase === 'form' && type !== 'done') return;

  if (type === 'progress') {
    const percent = Math.max(0, Math.min(100, Math.round(Number(event.percent) || 0)));
    $('#exFill').style.width = `${percent}%`;
    $('#exPct').textContent = `${percent}%`;
    $('#exProgressCount').textContent = `${Number(event.done) || 0} / ${Number(event.total) || 0} 个条目`;
    $('#exCurrentFile').textContent = event.currentFile || '准备中';
    return;
  }

  if (type === 'done') {
    exportUi.phase = 'success';
    exportUi.started = false;
    exportUi.cancelling = false;
    exportUi.resultPath = event.path || '';
    $('#exFill').style.width = '100%';
    $('#exPct').textContent = '100%';
    $('#exResultPath').textContent = event.path || '';
    $('#exResultMeta').textContent = formatExportSummary(event.entries, event.bytes);
    unsubscribeExportEvents();
    renderExportUi();
    toast('导出完成');
    return;
  }

  if (type === 'failed') {
    exportUi.phase = 'form';
    exportUi.started = false;
    exportUi.cancelling = false;
    unsubscribeExportEvents();
    renderExportUi();
    // 失败原因可能含缺失文件清单，用提示条完整展示（toast 太短会被截断）；
    // 内联展示而不关弹窗，用户改完可以直接重试。
    showExportNotice('导出失败', event.message || '未知原因');
    toast('导出失败', 'error');
    return;
  }

  // cancelled：内核已删除 .part，回到表单，用户可改字段重来
  exportUi.phase = 'form';
  exportUi.started = false;
  exportUi.cancelling = false;
  unsubscribeExportEvents();
  renderExportUi();
  showExportNotice('已取消导出', '未完成的临时文件已清理，可以调整选项后重试');
  toast('已取消导出');
}

/** 结果摘要：条目数与体积，两者都缺时给一句中性说明 */
function formatExportSummary(entries, bytes) {
  const parts = [];
  if (Number.isFinite(Number(entries)) && Number(entries) > 0) {
    parts.push(`${Number(entries)} 个条目`);
  }
  if (Number.isFinite(Number(bytes)) && Number(bytes) > 0) {
    parts.push(formatBytes(bytes));
  }
  return parts.length > 0 ? parts.join('，') : '打包完成';
}

/** 点击「取消」（进度视图）：请求内核中止，不立即改视图，等 cancelled 通知 */
async function cancelExport() {
  if (exportUi.phase !== 'running' || exportUi.cancelling) return;

  const bridge = exportBridge();
  if (!bridge || typeof bridge.cancel !== 'function') return;

  exportUi.cancelling = true;
  renderExportUi();

  try {
    await bridge.cancel();
    // 结果以内核的 export.cancelled 通知为准：这里不改 phase，
    // 否则界面会先回到表单、后台却还在写文件，用户又能点一次导出。
  } catch (error) {
    exportUi.cancelling = false;
    renderExportUi();
    toast(humanError(error), 'error');
  }
}

/**
 * 关闭导出弹窗。
 *
 * running 时直接 return：打包任务是内核侧的后台线程，关掉弹窗并不会中止它，
 * 只会让用户失去唯一的进度视图与取消入口。此时想退出只能走「取消导出」。
 *
 * 注意这个守卫只对**显式调用**生效。历史上 #exClose / #exCancel 带 data-close，
 * 元素级 handler 被守卫拦住后事件继续冒泡到 document 的通用 [data-close]
 * 处理器，那里无条件 closeOverlay —— 守卫形同虚设，弹窗关了但 phase 还是
 * running，重开时又被 openExportModal 的 running 守卫挡掉，用户彻底锁死。
 * 现在两个按钮都不带 data-close（见 index.html 注释），关闭只经这里。
 */
function closeExportModal() {
  if (exportUi.phase === 'running') return;
  unsubscribeExportEvents();
  exportUi.phase = 'form';
  exportUi.project = null;
  exportUi.world = null;
  exportUi.resultPath = '';
  closeOverlay('modal-export');
}

/**
 * 「×」与「取消」共用的关闭语义。
 *
 * 表单/成功态 → 关闭；running 态 → 「×」忽略（避免误触丢掉进度视图），
 * 「取消」转成取消导出。两者都保证不会在任务运行时把弹窗关掉。
 */
function requestCloseExport({ allowCancel = false } = {}) {
  if (exportUi.phase === 'running') {
    if (allowCancel) cancelExport();
    // 「×」在打包中不放行：内核仍在写盘，关窗只会让用户误以为任务已停
    return;
  }
  closeExportModal();
}

function initExportModal() {
  const nameInput = $('#exName');
  nameInput.addEventListener('input', () => {
    nameInput.dataset.touched = '1';
    refreshExportSubmit();
  });
  nameInput.addEventListener('blur', () => {
    nameInput.dataset.touched = '1';
    refreshExportSubmit();
  });

  $('#btnPickExportDir').addEventListener('click', async () => {
    let dir;
    try {
      dir = await window.mcdev.dialog.selectDirectory({ title: '选择导出目录' });
    } catch (error) {
      toast(humanError(error), 'error');
      return;
    }
    if (!dir) return;
    $('#exDir').value = dir;
    refreshExportSubmit();
  });

  $('#btnDoExport').addEventListener('click', startExport);
  // 「取消」：进度态转成取消导出，其余时候关闭弹窗
  $('#exCancel').addEventListener('click', () => requestCloseExport({ allowCancel: true }));
  // 「×」：打包中忽略（不关窗、不取消），避免误触把唯一进度视图关掉
  $('#exClose').addEventListener('click', () => requestCloseExport());
  $('#exCloseResult').addEventListener('click', closeExportModal);

  $('#exOpenFolder').addEventListener('click', () => {
    if (!exportUi.resultPath) return;
    // openPath 对文件路径会用默认程序打开它；这里要的是「所在目录」
    const dir = exportUi.resultPath.replace(/[\\/][^\\/]+$/, '');
    window.mcdev?.shell.openPath(dir).then((ok) => {
      if (!ok) toast('无法打开该目录', 'error');
    });
  });

  $('#exUseGitignore').addEventListener('change', refreshExportSubmit);
}

function renderTestMods() {
  const host = $('#mtMods');
  host.innerHTML = '';

  const project = state.projects.find((item) => item.id === state.test.projectId);
  if (!project) return;

  host.append(
    el('label', { class: 'subrow locked' }, [
      el('input', { type: 'checkbox', class: 'checkbox', checked: true, disabled: true }),
      el('span', { class: 'truncate', text: project.displayName }),
      el('span', { class: 'subrow-keep', text: '当前项目' })
    ])
  );

  const others = state.projects.filter(
    (item) => item.id !== project.id && item.packs.length > 0
  );

  if (others.length === 0) {
    host.append(el('div', { class: 'subform-empty', text: '没有其它可加载的模组项目' }));
    return;
  }

  others.forEach((item) => {
    const checked = state.test.extraProjectIds.includes(item.id);

    host.append(
      el('label', { class: 'subrow' }, [
        el('input', {
          type: 'checkbox',
          class: 'checkbox',
          checked,
          onchange: (event) => {
            // 只维护 state.test.extraProjectIds
            if (event.target.checked) {
              if (!state.test.extraProjectIds.includes(item.id)) {
                state.test.extraProjectIds.push(item.id);
              }
            } else {
              state.test.extraProjectIds = state.test.extraProjectIds.filter(
                (id) => id !== item.id
              );
            }
          }
        }),
        el('span', { class: 'truncate', text: item.displayName }),
        el('span', { class: 'subrow-keep', text: `${item.packs.length} 个包` })
      ])
    );
  });
}

function renderTestEngines() {
  const select = $('#mtEngine');
  const game = state.games.find((item) => item.id === state.test.gameId);
  const allowed = game ? game.engines : ['opengl'];

  select.innerHTML = '';
  ENGINE_OPTIONS.forEach((option) => {
    const node = el('option', { value: option.value }, [option.label]);
    if (!allowed.includes(option.value)) node.disabled = true;
    if (option.value === state.test.engine) node.selected = true;
    select.append(node);
  });

  const hint = $('#mtEngineHint');
  if (allowed.length === 1) {
    hint.textContent = '该环境只支持 OpenGL 客户端';
  } else {
    hint.textContent = 'RenderDragon 需要 haldra 客户端';
  }
}

/* ============================================================
   测试运行态：同一时间只允许一个测试
   ============================================================ */

/**
 * 向内核核对当前会话。
 * 内核是唯一权威：界面本地记录可能因为游戏自行退出而过期。
 *
 * 返回 true 表示状态发生了变化（用于决定是否需要重渲染）。
 */
async function refreshTestSession() {
  let next = null;
  try {
    const status = await api.testStatus();
    next = status && status.running ? status : null;
  } catch {
    // 内核未就绪时保留上一次的结论，避免闪一下「空闲」
    return false;
  }

  const before = state.testSession ? state.testSession.pid : null;
  const after = next ? next.pid : null;
  state.testSession = next;
  renderTestRunning();

  // PID 从有到无：游戏自己退出了，顺手把日志窗状态也纠正过来
  if (before !== null && after === null) {
    toast('游戏已退出');
  }

  return before !== after;
}

/**
 * 开测弹窗打开期间，每 2 秒向内核核对一次运行态。
 *
 * 为什么需要：游戏可能自行退出/崩溃，此时内核的 `reap()` 要等到下一次
 * 有请求进来才会执行。没有轮询的话，界面会一直停在「测试运行中」，
 * 用户只能看到一个再也点不动的「开始测试」。
 */
const TEST_POLL_MS = 2000;
let testPollTimer = null;

function startTestPolling() {
  if (testPollTimer !== null) return;
  testPollTimer = window.setInterval(() => {
    const overlay = $('#modal-test');
    // 弹窗关了就没必要继续问；顺便把轮询停掉
    if (!overlay || overlay.hidden) {
      stopTestPolling();
      return;
    }
    refreshTestSession();
  }, TEST_POLL_MS);
}

function stopTestPolling() {
  if (testPollTimer === null) return;
  window.clearInterval(testPollTimer);
  testPollTimer = null;
}

/** 按当前会话状态刷新开测弹窗：运行中就把表单锁住，只留停止入口 */
function renderTestRunning() {
  const bar = $('#mtRunning');
  const button = $('#btnStartTest');
  if (!bar || !button) return;

  const session = state.testSession;
  bar.hidden = !session;

  if (session) {
    const world = state.worlds.find((item) => item.levelId === session.levelId);
    const name = world ? world.displayName : session.levelId;
    // 运行条上直接给出热重载按键：用户已经把弹窗关了，不该再回设置页找
    const reloadHint = session.hotReloadReady === false
      ? '热重载不可用'
      : `按 ${state.config.hotReloadKeyLabel} 重载脚本`;
    $('#mtRunningText').textContent = `正在运行 ${name}（PID ${session.pid}）${reloadHint}`;
    button.setAttribute('aria-disabled', 'true');
    button.textContent = '已有测试在运行';
  } else {
    button.removeAttribute('aria-disabled');
    button.textContent = '开始测试';
  }
}

async function stopTest() {
  const button = $('#btnStopTest');
  button.setAttribute('aria-disabled', 'true');

  try {
    await api.stopTest();
    state.testSession = null;
    renderTestRunning();
    toast('测试已停止');
    // 内核确认退出后再开日志窗检查状态，避免与关闭时机打架
    window.mcdev?.log.close();
  } catch (error) {
    // 内核说「没有正在运行的测试」= 界面的运行态已经过期（游戏自己退出了）。
    // 这不是错误，纠正状态即可，不要弹红字吓用户。
    if (error.kind === 'Conflict') {
      const changed = await refreshTestSession();
      if (changed || !state.testSession) {
        toast('游戏已经退出，界面状态已同步');
        window.mcdev?.log.close();
      } else {
        toast(describeError(error), 'error');
      }
    } else {
      toast(describeError(error), 'error');
      await refreshTestSession();
    }
  } finally {
    button.removeAttribute('aria-disabled');
  }
}

function initTestModal() {
  $('#mtGame').addEventListener('change', (event) => {
    state.test.gameId = event.target.value;
    state.test.engine = 'opengl';
    renderTestEngines();
  });

  $('#mtPlayer').addEventListener('input', (event) => {
    state.test.playerName = event.target.value;
  });

  $('#mtSkin').addEventListener('change', (event) => {
    state.test.skin = event.target.value;
  });

  $('#mtEngine').addEventListener('change', (event) => {
    state.test.engine = event.target.value;
  });

  $('#btnStopTest').addEventListener('click', stopTest);

  // 日志窗关掉后没有别的入口能再打开它，运行条上必须留一个。
  // 重新打开的窗口仍然跟随本次会话：游戏退出后照样自动关闭。
  $('#btnShowLog').addEventListener('click', () => {
    window.mcdev?.log.open({ followSession: true });
  });

  $('#btnStartTest').addEventListener('click', async () => {
    const project = state.projects.find((item) => item.id === state.test.projectId);
    const world = state.worlds.find((item) => item.levelId === state.test.worldId);

    // 以下拉框实际选中值为准：renderTestGames 会因数据加载时序
    // 把某项设为 selected，但 state.test.gameId 可能还是旧值
    const select = $('#mtGame');
    const selectedGameId = select.value || state.test.gameId;

    if (!state.test.worldId) {
      toast('请先选择或新建一个世界', 'error');
      return;
    }

    if (!selectedGameId) {
      toast('请先选择可用的测试版本', 'error');
      return;
    }

    const game = state.games.find((item) => item.id === selectedGameId);
    if (!game || game.status !== 'ok') {
      toast('所选测试版本不可用，请重新选择', 'error');
      return;
    }

    const button = $('#btnStartTest');
    button.setAttribute('aria-disabled', 'true');
    button.textContent = '正在启动…';

    const isFresh = Boolean(world && world.created);

    // 只有「新建世界」才带 world 参数；直接选已有存档时不下发，
    // 避免用前端默认值覆盖旧存档里已有的世界设置。keepInventory 前端无控件，交给内核默认 false。
    const worldPayload = state.test.worldOptions ? { world: state.test.worldOptions } : {};

    try {
      const result = await api.startTest({
        projectId: state.test.projectId,
        gameId: selectedGameId,
        levelId: state.test.worldId,
        playerName: state.test.playerName,
        skin: state.test.skin,
        renderEngine: state.test.engine === 'renderdragon' ? 1 : 0,
        freshWorld: isFresh,
        modProjectIds: state.test.extraProjectIds,
        ...worldPayload
      });

      closeOverlay('modal-test');

      // 参数已随本次启动写入该存档，清掉避免下次启动重复覆盖
      state.test.worldOptions = null;

      if (world) {
        world.lastPlayedAt = new Date().toISOString();
        world.created = false;
      }

      toast(`游戏已启动，PID ${result.pid}`);
      state.testSession = {
        pid: result.pid,
        levelId: result.levelId,
        projectId: state.test.projectId,
        gameId: selectedGameId,
        // 热重载辅助包是否就位：false 时运行条要明说「不可用」，
        // 否则用户按半天键没反应，会以为是按键设错了
        hotReloadReady: result.hotReloadReady !== false
      };
      renderTestRunning();

      // 按键在游戏进世界后才生效；键盘提示比「启动成功」更有用
      if (result.hotReloadReady === false) {
        toast('热重载辅助包未能部署，游戏内按键不可用（详见日志）', 'error');
      } else {
        toast(`游戏内按 ${hotReloadLabel(result.hotReloadKey)} 重载脚本`);
      }

      // 打开日志窗口。跟随本次测试会话：游戏退出后窗口自动关闭。
      window.setTimeout(() => {
        window.mcdev?.log.open({ followSession: true });
      }, 600);

      renderHome();
    } catch (error) {
      // 内核拒绝说明并发发生在「检查之后、启动之前」，
      // 此时内存里已有真实会话，直接以其为准确认运行态。
      if (error.kind === 'Conflict') {
        await refreshTestSession();
      }
      toast(describeError(error), 'error');
    } finally {
      renderTestRunning();
    }
  });
}

/* ============================================================
   新建世界
   ============================================================ */

function newLevelId() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `mcdev_test_${hex}`;
}

/**
 * 打开「新建世界」弹窗。
 *
 * 关于 PRD §7「其继承开发测试 Modal 的尺寸和位置，并且覆盖于开发测试 Modal 上」：
 *
 *   **尺寸**：两者都是 `.modal.wide`（520px），由同一个 class 保证，不是各写一个宽度。
 *   **覆盖**：`#modal-world` 所在的 `.overlay.lv2` z-index 120，开测弹窗是 100，
 *           世界弹窗必然压在开测弹窗之上。
 *   **位置**：**不需要任何 JS 定位**。两个 overlay 都是 `position: fixed; inset: 0`
 *           加 `display: flex; align-items: center; justify-content: center`，
 *           即「在同一个视口矩形里居中」。宽度相同（520px）时，
 *           水平位置与垂直中心线天然重合，多写一段 getBoundingClientRect +
 *           内联 left/top 只是把浏览器的居中算法抄一遍，还引入了
 *           「窗口 resize 后内联像素值过期」的新 bug。
 *
 * 实测（真实 Electron 45.4.1，视口 1320×860，两个弹窗同时打开）：
 *   test  : left=400, centerX=660, centerY=429.99, width=520
 *   world : left=400, centerX=660, centerY=430.00, width=520
 *   → left / centerX / width 差均为 0，centerY 差 0.01px（亚像素舍入）
 *   → top 差 49.19px 是「垂直居中」的必然结果，不是位置没继承：
 *      world 高度 606.16、test 高度 704.52，高度差 98.36 的一半正是 49.18。
 *      两者共用同一条中心线；若真按 top 强制对齐，矮的那个就会偏离中心。
 *
 * 结论：位置已自然重合，这里保持纯 CSS 居中，不加内联样式，因此关闭时也无需清理。
 */
function openWorldModal() {
  const project = state.projects.find((item) => item.id === state.test.projectId);
  $('#mwName').value = project ? `${project.displayName}开发测试` : '开发测试';
  $('#mwSeed').value = '';
  $('#mwMode').value = '1';
  $('#mwDifficulty').value = '2';
  $('#mwPermission').value = '1';
  $('#mwType').value = '1';
  $('#mwCheat').checked = true;
  $('#mwMap').checked = false;
  $('#mwBonus').checked = false;
  $('#mwLevelId').value = newLevelId();

  // 朴素的 openOverlay：不写任何内联定位（见上方注释的实测依据）
  openOverlay('modal-world');
}

function initWorldModal() {
  $('#btnCreateWorld').addEventListener('click', async () => {
    const name = $('#mwName').value.trim() || '开发测试';
    const levelId = $('#mwLevelId').value;
    const button = $('#btnCreateWorld');
    button.setAttribute('aria-disabled', 'true');

    // 新建世界时把九项参数完整收集起来，随 test.start 的 world 字段下发。
    // 注意类型：seed 保持字符串（留空即随机，不转数字），其余数值项用 Number 转。
    const worldOptions = {
      name,
      seed: $('#mwSeed').value.trim(),
      gameType: Number($('#mwMode').value),
      difficulty: Number($('#mwDifficulty').value),
      permissionLevel: Number($('#mwPermission').value),
      cheat: $('#mwCheat').checked,
      worldType: Number($('#mwType').value),
      startWithMap: $('#mwMap').checked,
      bonusItems: $('#mwBonus').checked
    };

    try {
      // 登记到世界注册表并绑定当前项目（存档目录由游戏启动时创建）
      await api.bindWorld({
        levelId,
        projectId: state.test.projectId,
        displayName: name
      });

      // 绑定成功才算「本次要新建世界」，此时才记录参数
      state.test.worldOptions = worldOptions;

      const world = {
        levelId,
        displayName: name,
        projectId: state.test.projectId,
        lastPlayedAt: new Date().toISOString(),
        sizeMb: 0,
        created: true
      };

      state.worlds.unshift(world);
      state.test.worldId = world.levelId;

      // 记录为项目的默认世界
      if (state.test.projectId) {
        await api
          .updateProject({ id: state.test.projectId, lastWorldId: levelId })
          .catch(() => null);
      }

      closeOverlay('modal-world');
      renderTestWorlds();
      renderHome();

      toast(`世界「${name}」已创建，首次测试时生成存档`);
    } catch (error) {
      toast(describeError(error), 'error');
    } finally {
      button.removeAttribute('aria-disabled');
    }
  });
}

/* ============================================================
   导入游戏
   ============================================================ */

let importCandidates = [];

function initImportModal() {
  $('#btnPickImport').addEventListener('click', async () => {
    const picked = await window.mcdev?.dialog.selectDirectory({ title: '选择游戏目录' });
    if (!picked) return;

    $('#miPath').value = picked;

    const host = $('#miResult');
    host.innerHTML = '';
    host.append(el('div', { class: 'subform-empty', text: '正在识别…' }));

    try {
      // 先尝试作为安装根目录扫描；扫不到再当作单版本目录
      let candidates = [];
      try {
        candidates = await api.scanGames(picked);
      } catch {
        candidates = [];
      }

      if (candidates.length === 0) {
        // 当作单个版本目录处理
        const single = await api.importGame(picked).catch(() => null);
        if (single) {
          importCandidates = [
            {
              version: single.version,
              path: single.path,
              status: single.status,
              note: single.status === 'ok' ? '完整' : '缺少必要文件'
            }
          ];
        }
      } else {
        importCandidates = candidates.map((g) => ({
          version: g.version,
          path: g.path,
          status: g.status,
          note: g.status === 'ok' ? '完整' : '缺少必要文件'
        }));
      }

      host.innerHTML = '';

      if (importCandidates.length === 0) {
        host.append(el('div', { class: 'subform-empty', text: '未在该目录下识别到游戏版本' }));
        $('#btnDoImport').setAttribute('aria-disabled', 'true');
        return;
      }

      importCandidates.forEach((item) => {
        host.append(
          el('div', { class: 'subrow' }, [
            el('span', { class: 'radio' }),
            el('span', { text: item.version }),
            el('span', {
              class: `badge ${item.status === 'ok' ? 'ok' : 'warn'}`,
              style: 'margin-left:auto',
              text: item.note
            })
          ])
        );
      });

      $('#btnDoImport').removeAttribute('aria-disabled');
      toast(`识别到 ${importCandidates.length} 个版本`);
    } catch (error) {
      host.innerHTML = '';
      host.append(el('div', { class: 'subform-empty', text: describeError(error) }));
      $('#btnDoImport').setAttribute('aria-disabled', 'true');
    }
  });

  $('#btnDoImport').addEventListener('click', async () => {
    if (importCandidates.length === 0) return;

    const button = $('#btnDoImport');
    button.setAttribute('aria-disabled', 'true');

    try {
      let imported = 0;
      for (const candidate of importCandidates) {
        await api.importGame(candidate.path);
        imported += 1;
      }

      // 重新拉取列表，确保与内核一致
      const games = await api.listGames();
      state.games = mapGames(games);

      closeOverlay('modal-import');
      renderGames();
      renderHome();
      syncSettings();
      toast(`已导入 ${imported} 个游戏版本`);
    } catch (error) {
      toast(describeError(error), 'error');
    } finally {
      button.removeAttribute('aria-disabled');
    }
  });
}

/* ============================================================
   下载游戏
   清单来自 download.list，进度来自 download.onProgress。
   进度文案按 stage 结构化字段决定，绝不读 message（契约 4.3）。
   ============================================================ */

/** 渠道含义：清单里的 channels 是官方渠道名，这里只做中文展示 */
const CHANNEL_LABELS = {
  stable: '稳定版',
  stable_new: '预览版',
  beta: '测试版',
  test: '内测版'
};

/** 进度阶段 → 中文文案；键与契约 4.3 的 stage 取值一一对应 */
const DOWNLOAD_STAGE_TEXT = {
  discover: '正在发现下载服务',
  token: '正在获取游戏令牌',
  catalog: '正在读取版本清单',
  patch: '正在下载补丁清单',
  download: '正在下载游戏包',
  verify: '正在校验下载内容',
  extract: '正在解压游戏包',
  check: '正在校验游戏文件',
  commit: '正在写入安装目录',
  done: '安装完成',
  error: '下载失败',
  cancelled: '已暂停'
};

let downloadProgressOff = null;

/** 字节数转可读体积：清单里的 size 与进度事件的 received/total 都是字节 */
function formatBytes(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value <= 0) return '未知';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let size = value;
  let index = 0;
  while (size >= 1024 && index < units.length - 1) {
    size /= 1024;
    index += 1;
  }
  return `${size >= 10 || index === 0 ? size.toFixed(0) : size.toFixed(2)} ${units[index]}`;
}

/** 渠道文案：channels 数组优先，兼容单值 channel */
function channelTextOf(item) {
  const list = Array.isArray(item.channels)
    ? item.channels
    : item.channel
      ? [item.channel]
      : [];
  if (list.length === 0) return '未标注渠道';
  return list.map((key) => CHANNEL_LABELS[key] || key).join('、');
}

function clientTextOf(clientType) {
  return clientType === 'haldra' ? 'RenderDragon' : 'OpenGL';
}

/** 清单按内核返回的顺序（版本号降序），第一条即最新数值版本 */
function latestPackage() {
  return state.download.packages[0] || null;
}

/**
 * 版本选项标签。
 *
 * 契约 3.5 明确：稳定指针（清单里的 stable 渠道指向）不等于最新数值版本。
 * 下拉宽度有限，所以这里只放「版本号 + 渠道 + 客户端 + 体积」四项，
 * 两个概念的关系放在 mdVersionHint 里用完整句子说明，避免选项被截断后
 * 反而看不出区别。
 */
function downloadOptionText(item) {
  const stable = state.download.stableVersion;
  const marks = [];

  if (stable && item.version === stable) marks.push('稳定指针');
  if (latestPackage() && item.version === latestPackage().version) marks.push('最新');

  const parts = [item.version];
  const channelText = channelTextOf(item);
  if (channelText) parts.push(channelText);
  if (marks.length > 0) parts.push(marks.join('  '));
  parts.push(clientTextOf(item.clientType));
  if (item.size > 0) parts.push(formatBytes(item.size));
  return parts.join('  ');
}

function updateDownloadHint() {
  const hint = $('#mdVersionHint');
  const item = state.download.packages.find((pkg) => pkg.version === state.download.version);

  if (!item) {
    hint.textContent = '';
    return;
  }

  const lines = [];
  const channel = channelTextOf(item);
  lines.push(`${channel}，${item.clientType === 'haldra' ? 'RenderDragon 客户端' : 'OpenGL 客户端'}`);

  const stable = state.download.stableVersion;
  const latest = latestPackage();

  // stableVersion 在清单没有 stable_x64 时是 null（契约 3.5 允许），
  // 这时如实说明「未给出稳定指针」，不拿最新版本冒充稳定版
  if (!stable) {
    lines.push('清单未给出稳定指针，版本按数值顺序排列');
  } else if (stable === item.version) {
    lines.push('当前选中项就是稳定指针指向的版本');
  } else if (latest && latest.version !== stable) {
    lines.push(
      `稳定指针指向 ${stable}，最新数值版本是 ${latest.version}，两者不是同一个概念`
    );
  } else {
    lines.push(`稳定指针指向 ${stable}`);
  }

  if (item.size > 0) lines.push(`清单标注体积 ${formatBytes(item.size)}`);
  hint.textContent = lines.join('；');
}

/** 渲染版本下拉：只呈现真实清单，绝不补假数据 */
function renderDownloadVersions() {
  const select = $('#mdVersion');
  select.innerHTML = '';

  // 下载目录始终回填当前配置，避免弹窗里显示上一次的残值
  const rootInput = $('#mdRoot');
  if (rootInput) rootInput.value = state.config.gameInstallRoot || '';

  const packages = state.download.packages;

  if (packages.length === 0) {
    // 未登录时不是「没有版本」，而是「拿不到清单」，两者不能混为一谈
    const placeholder =
      state.auth.state === 'signed' ? '暂无可下载版本' : '登录后可获取版本清单';
    select.append(el('option', { value: '' }, [placeholder]));
    select.value = '';
    state.download.version = '';
    updateDownloadHint();
    renderDownloadNotice();
    renderDownloadAction();
    return;
  }

  packages.forEach((item) => {
    select.append(el('option', { value: item.version }, [downloadOptionText(item)]));
  });

  // 选中项必须真实存在于清单里，否则回落到最新数值版本
  if (!packages.some((pkg) => pkg.version === state.download.version)) {
    state.download.version = packages[0].version;
  }
  select.value = state.download.version;

  updateDownloadHint();
  renderDownloadNotice();
  renderDownloadAction();
}

/**
 * 弹窗内的提示条：未登录 / 清单拉取失败 / 清单为空 三种情况都要明说。
 * 清单就绪且已登录时不显示提示条。
 */
function renderDownloadNotice() {
  const notice = $('#mdNotice');
  const title = $('#mdNoticeTitle');
  const desc = $('#mdNoticeDesc');

  const signed = state.auth.state === 'signed';
  const catalog = state.download.catalogState;

  if (!signed) {
    notice.classList.remove('hidden');
    title.textContent = state.auth.state === 'expired' ? '登录已过期' : '需要登录开发者账号';
    desc.textContent = '版本清单由网易开发者平台签发，未登录无法获取下载地址。';
    return;
  }

  if (catalog === 'error') {
    notice.classList.remove('hidden');
    title.textContent = '无法获取版本清单';
    desc.textContent = state.download.catalogError || '请稍后重试。';
    return;
  }

  if (catalog === 'empty') {
    notice.classList.remove('hidden');
    title.textContent = '清单里没有可下载版本';
    desc.textContent = '当前账号可见的清单为空，可能是账号没有下载权限。';
    return;
  }

  if (catalog === 'loading') {
    notice.classList.remove('hidden');
    title.textContent = '正在读取版本清单';
    desc.textContent = '清单由开发者平台实时签发，请稍候。';
    return;
  }

  if (catalog === 'ready' && state.download.skipped > 0) {
    notice.classList.remove('hidden');
    title.textContent = `已忽略 ${state.download.skipped} 条无效清单项`;
    desc.textContent = '这些条目的地址或校验值不符合规范，未列入可下载版本。';
    return;
  }

  notice.classList.add('hidden');
}

/**
 * 主按钮在两态之间切换：可下载 → 取消下载。
 *
 * 「未配置安装目录」时按钮禁用，但同时要把原因说出来——
 * 之前只禁用不给提示，用户会以为按钮坏了或没登录。
 */
function renderDownloadAction() {
  const button = $('#btnStartDownload');
  const signed = state.auth.state === 'signed';
  const running = state.download.running;
  const hasVersion = Boolean(state.download.version);
  const hasRoot = Boolean(state.config.gameInstallRoot);

  button.classList.toggle('primary', !running);
  button.textContent = running ? '取消下载' : '开始下载';

  if (running) {
    button.removeAttribute('aria-disabled');
    // 运行中不需要「未配置目录」提示
    button.removeAttribute('title');
    return;
  }

  const blocked = !signed || !hasVersion || !hasRoot;
  button.toggleAttribute('aria-disabled', blocked);

  // 明确指出被什么挡住，而不是让用户猜
  if (blocked) {
    if (!signed) button.title = '请先登录开发者账号';
    else if (!hasVersion) button.title = '清单里没有可下载的版本';
    else button.title = '请先选择下载目录';
  } else {
    button.removeAttribute('title');
  }
}

/**
 * 进度面板。
 * fraction 可能为 null（总长未知），此时不画进度条，只显示阶段与已下载量，
 * 不编造百分比。
 */
function renderDownloadProgress(progress) {
  const host = $('#mdProgress');
  host.innerHTML = '';

  if (!progress) return;

  const stageText = DOWNLOAD_STAGE_TEXT[progress.stage] || progress.stage;
  const fraction = typeof progress.fraction === 'number' ? progress.fraction : null;

  const line = el('div', { class: 'progress-line' }, []);
  const track = el('div', { class: 'progress-track' }, [
    el('div', {
      class: 'progress-fill',
      style: `width:${fraction === null ? 0 : Math.round(fraction * 100)}%`
    })
  ]);

  line.append(track);

  if (fraction !== null) {
    line.append(el('span', { class: 'progress-pct' }, [`${Math.round(fraction * 100)}%`]));
  }

  host.append(el('div', { class: 'field' }, [
    el('div', { class: 'field-label' }, [stageText]),
    line,
    progress.total > 0
      ? el('div', { class: 'field-hint' }, [
          `已下载 ${formatBytes(progress.received)} / ${formatBytes(progress.total)}`
        ])
      : progress.received > 0
        ? el('div', { class: 'field-hint' }, [`已下载 ${formatBytes(progress.received)}`])
        : null
  ]));
}

/**
 * 订阅下载进度。
 *
 * **全局唯一订阅**：不再随弹窗开关反复订阅/退订，因为悬浮球要求
 * 关闭弹窗后仍持续显示进度。订阅一次，所有视图（弹窗、悬浮球、详情面板）
 * 都从 state.download 读数据。
 */
function subscribeDownloadProgress() {
  if (downloadProgressOff) return;
  const api2 = window.mcdev?.download;
  if (!api2 || typeof api2.onProgress !== 'function') return;

  downloadProgressOff = api2.onProgress((progress) => {
    if (!progress || typeof progress !== 'object') return;

    state.download.progress = progress;
    trackSpeedSample(progress);

    if (progress.stage === 'done') {
      state.download.running = false;
      renderDownloadProgress(progress);
      renderDownloadAction();
      renderDownloadOrb();
      // 把 done 事件传下去：finishDownload 要用 registered 决定提示语义
      finishDownload(progress);
      return;
    }

    if (progress.stage === 'error') {
      state.download.running = false;
      renderDownloadProgress(progress);
      renderDownloadAction();
      renderDownloadOrb();
      toast(humanError({ message: progress.message || '下载失败' }), 'error');
      return;
    }

    if (progress.stage === 'cancelled') {
      state.download.running = false;
      renderDownloadProgress(progress);
      renderDownloadAction();
      renderDownloadOrb();
      toast('已暂停，重试会继续', 'info');
      return;
    }

    state.download.running = true;
    renderDownloadProgress(progress);
    renderDownloadAction();
    renderDownloadOrb();
    renderDownloadPanel();
  });
}

/* ============================================================
   下载悬浮球与详情面板
   ------------------------------------------------------------
   需求：有下载在进行时，左下角常驻圆形按钮，环形描边显示进度；
   点击展开成面板，显示速度、曲线与取消入口。

   状态来源只有一个：state.download（全局订阅填充）。
   三个视图（弹窗内进度、悬浮球、详情面板）都从它读，不各自维护副本。
   ============================================================ */

/** 速度采样：只保留最近 N 个点画曲线 */
const SPEED_SAMPLES_MAX = 60;
let speedSamples = [];
let lastSpeedSample = null;

/** 悬浮球进度环周长（r=21 → 2πr），与 index.html 里的 r 对应 */
const ORB_RING_CIRCUMFERENCE = 2 * Math.PI * 21;

/**
 * 记录一次速度采样。
 *
 * 速度用「相邻两次进度事件的字节差 / 时间差」算，而不是用总进度平均——
 * 平均速度在续传场景（.part 已有 2GB）下会严重失真。
 */
function trackSpeedSample(progress) {
  const now = Date.now();
  const received = Number(progress.received) || 0;

  if (!lastSpeedSample) {
    lastSpeedSample = { at: now, received };
    return;
  }

  // 阶段切换时重置：解压/校验阶段的 received 不再是下载字节，算速度没意义
  if (progress.stage !== 'download') {
    lastSpeedSample = { at: now, received };
    return;
  }

  const elapsed = now - lastSpeedSample.at;
  const delta = received - lastSpeedSample.received;

  // 采样间隔太短会被网络抖动放大，至少隔 400ms 才算一次
  if (elapsed < 400) return;

  lastSpeedSample = { at: now, received };

  // 字节数回退（换了文件或重下）时丢弃这一点，避免出现负速度
  if (delta < 0) return;

  speedSamples.push({
    at: now,
    bytesPerSec: (delta * 1000) / elapsed
  });
  if (speedSamples.length > SPEED_SAMPLES_MAX) speedSamples.shift();
}

/** 当前速度（最近采样的平滑值）；没有有效采样时返回 0 */
function currentSpeed() {
  if (speedSamples.length === 0) return 0;
  // 取最近 3 个点平均，压下瞬时抖动
  const recent = speedSamples.slice(-3);
  const sum = recent.reduce((acc, item) => acc + item.bytesPerSec, 0);
  return sum / recent.length;
}

/** 把秒数格式化为「约 X 分 Y 秒」；未知返回空串 */
function formatEta(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return '';
  if (seconds < 60) return `约 ${Math.max(1, Math.round(seconds))} 秒`;
  const minutes = Math.floor(seconds / 60);
  const rest = Math.round(seconds % 60);
  if (minutes < 60) return `约 ${minutes} 分 ${rest} 秒`;
  const hours = Math.floor(minutes / 60);
  return `约 ${hours} 小时 ${minutes % 60} 分`;
}

/** 下载是否处于「值得展示悬浮球」的状态 */
function downloadIsActive() {
  return state.download.running;
}

/**
 * 渲染悬浮球。
 *
 * 显示规则：只在下载中显示，且**面板展开时让位**（由 panelOpen 决定）。
 * 结束（完成/取消/失败）时隐藏——结果由 toast 与弹窗负责告知，
 * 不在角落长期挂一个球让用户不知道怎么消掉。
 *
 * 注意：这个函数会被每个进度事件调用（约 150ms 一次），
 * 所以显示状态必须由 state 推导，不能靠「记住上一次是谁设的 hidden」。
 */
function renderDownloadOrb() {
  const orb = $('#dlOrb');
  const ring = $('#dlOrbRing');
  if (!orb || !ring) return;

  const active = downloadIsActive();
  const panelOpen = downloadPanelOpen();
  orb.hidden = !active || panelOpen;

  if (!active) {
    // 收起面板，避免面板留在屏幕上却已无对应任务
    closeDownloadPanel();
    return;
  }

  const progress = state.download.progress || {};
  const fraction = typeof progress.fraction === 'number' ? progress.fraction : null;

  // 环：dashoffset 从满周长（0%）到 0（100%）
  const ratio = fraction === null ? 0 : Math.max(0, Math.min(1, fraction));
  ring.setAttribute(
    'stroke-dashoffset',
    String(ORB_RING_CIRCUMFERENCE * (1 - ratio))
  );

  // 悬浮球的可访问性文案随进度更新，读屏用户也能知道进度
  orb.setAttribute(
    'aria-label',
    fraction === null
      ? '下载进行中，进度未知'
      : `下载进行中，已完成 ${Math.round(ratio * 100)}%`
  );
}

/** 展开详情面板并同步数据 */
function openDownloadPanel() {
  const panel = $('#dlPanel');
  if (!panel || !downloadIsActive()) return;
  panel.hidden = false;
  renderDownloadPanel();
}

function closeDownloadPanel() {
  const panel = $('#dlPanel');
  if (panel) panel.hidden = true;
}

/** 面板是否开着（用于决定要不要在进度事件里更新面板） */
function downloadPanelOpen() {
  const panel = $('#dlPanel');
  return Boolean(panel && !panel.hidden);
}

/**
 * 渲染详情面板。
 *
 * 只在面板可见时更新：面板关着时做这些 DOM 操作纯属浪费，
 * 而进度事件每 150ms 就来一次。
 */
function renderDownloadPanel() {
  if (!downloadPanelOpen()) return;

  const progress = state.download.progress || {};
  const fraction = typeof progress.fraction === 'number' ? progress.fraction : null;
  const stageText = DOWNLOAD_STAGE_TEXT[progress.stage] || progress.stage || '准备中';

  const versionNode = $('#dlPanelVersion');
  const stage = $('#dlPanelStage');
  const pct = $('#dlPanelPct');
  const fill = $('#dlPanelFill');
  const speedNode = $('#dlStatSpeed');
  const receivedNode = $('#dlStatReceived');
  const etaNode = $('#dlStatEta');
  const cancelBtn = $('#dlPanelCancel');

  // 版本号退为次要信息（12px 灰）：主视觉让给百分比
  if (versionNode) {
    versionNode.textContent = progress.version ? `版本 ${progress.version}` : '下载游戏';
  }
  if (stage) stage.textContent = stageText;

  const percent = fraction === null ? null : Math.round(fraction * 100);
  if (pct) pct.textContent = percent === null ? '—' : `${percent}%`;
  if (fill) fill.style.width = `${percent === null ? 0 : percent}%`;

  // 速度只在下载阶段有意义；解压/校验阶段显示「—」而不是假数字
  const speed = progress.stage === 'download' ? currentSpeed() : 0;
  if (speedNode) {
    speedNode.textContent = speed > 0 ? `${formatBytes(speed)}/s` : '—';
  }

  if (receivedNode) {
    receivedNode.textContent =
      progress.total > 0
        ? `${formatBytes(progress.received)} / ${formatBytes(progress.total)}`
        : progress.received > 0
          ? formatBytes(progress.received)
          : '—';
  }

  if (etaNode) {
    const remainingBytes =
      progress.total > 0 && progress.received > 0 ? progress.total - progress.received : 0;
    const eta = speed > 0 && remainingBytes > 0 ? formatEta(remainingBytes / speed) : '';
    etaNode.textContent = eta || '—';
  }

  if (cancelBtn) {
    cancelBtn.textContent =
      progress.stage === 'download' || progress.stage === 'patch' ? '取消下载' : '停止';
  }

  // 曲线只在展开时重绘：收起状态下没必要每 150ms 算一遍路径
  if (sparkExpanded()) renderSparkline();
}

/** 速度曲线是否展开 */
function sparkExpanded() {
  const wrap = $('#dlSparkWrap');
  return Boolean(wrap && !wrap.hidden);
}

/** 展开/收起速度曲线 */
function setSparkExpanded(expanded) {
  const wrap = $('#dlSparkWrap');
  const toggle = $('#dlSparkToggle');
  if (!wrap || !toggle) return;
  wrap.hidden = !expanded;
  toggle.setAttribute('aria-expanded', String(expanded));
  if (expanded) renderSparkline();
}

/**
 * 画速度曲线。
 *
 * 纵轴用**对数刻度**，但归一化范围取「本次采样的最小~最大值」，
 * 不用固定的绝对下限。
 *
 * 为什么：下载速度通常稳定在某个区间（例如 62~124 MB/s），
 * 若下界写死成 64 KB/s，所有点都会挤在顶部百分之几的高度里，
 * 曲线看起来是一条贴顶直线，面积填充反而像一块实心矩形——
 * 这正是最初版本的显示 bug。改用实际范围后，波动能被真实看见。
 *
 * 点少于 2 个时不画：单个点连不成线。
 */
function renderSparkline() {
  const line = $('#dlSparkLine');
  const area = $('#dlSparkArea');
  if (!line || !area) return;

  const samples = speedSamples;
  if (samples.length < 2) {
    line.setAttribute('d', '');
    area.setAttribute('d', '');
    return;
  }

  const width = 280;
  // 与 index.html 里 #dlSpark 的 viewBox 高度保持一致（52）
  const height = 52;
  const padTop = 6;
  const padBottom = 6;
  const usable = height - padTop - padBottom;

  const values = samples.map((s) => Math.max(s.bytesPerSec, 1));
  const min = Math.min(...values);
  const max = Math.max(...values);

  const stepX = width / (samples.length - 1);

  // 全部点数值几乎相同（速度稳如直线）时，不画面积，只画一条居中的细线，
  // 避免「没有波动却显示一大块填充」的误导。
  const flat = max / min < 1.02;
  if (flat) {
    const midY = padTop + usable / 2;
    const flatPath = `M0 ${midY.toFixed(1)} L${width} ${midY.toFixed(1)}`;
    line.setAttribute('d', flatPath);
    area.setAttribute('d', '');
    return;
  }

  const logMin = Math.log(min);
  const logMax = Math.log(max);
  const logRange = logMax - logMin;

  const points = samples.map((sample, index) => {
    const x = index * stepX;
    const value = Math.max(sample.bytesPerSec, 1);
    const ratio = (Math.log(value) - logMin) / logRange;
    const y = height - padBottom - Math.max(0, Math.min(1, ratio)) * usable;
    return { x, y };
  });

  const linePath = points
    .map((point, index) => `${index === 0 ? 'M' : 'L'}${point.x.toFixed(1)} ${point.y.toFixed(1)}`)
    .join(' ');

  line.setAttribute('d', linePath);

  // 面积：线 + 回到右下角 + 左下角闭合
  const areaPath = `${linePath} L${width} ${height} L0 ${height} Z`;
  area.setAttribute('d', areaPath);
}

/** 初始化悬浮球与面板的交互 */
function initDownloadOrb() {
  const orb = $('#dlOrb');
  const panel = $('#dlPanel');
  const cancelBtn = $('#dlPanelCancel');
  const sparkToggle = $('#dlSparkToggle');

  if (!orb || !panel) return;

  orb.addEventListener('click', () => {
    if (!downloadIsActive()) return;
    // 球与面板互斥显示：面板开着时球让位，收起后再露出来
    orb.hidden = true;
    openDownloadPanel();
  });

  const collapse = () => {
    closeDownloadPanel();
    renderDownloadOrb();
  };

  // 速度曲线折叠：默认收起，展开后重绘一次
  if (sparkToggle) {
    sparkToggle.addEventListener('click', () => {
      setSparkExpanded(!sparkExpanded());
    });
  }

  // 点击面板外部收起。
  //
  // 面板没有右上角 ×，收起完全靠点外部（或 Esc）。
  // 用 mousedown 而不是 click：click 在拖动选中文字后也可能触发，
  // 且与页面其它 click 处理器（如打开弹窗）容易抢顺序。
  //
  // 注意判断顺序：
  //   · 点面板内部 → 什么都不做
  //   · 点悬浮球 → 交给球自己的 handler（它是「展开」而非「收起」）
  //   · 点其它任何位置 → 收起
  document.addEventListener('mousedown', (event) => {
    if (!downloadPanelOpen()) return;
    const target = event.target;
    if (!target || typeof target.closest !== 'function') return;
    // 面板内部（含折叠开关、取消按钮）：不收起
    if (target.closest('#dlPanel')) return;
    // 悬浮球：由球的 click 处理，别在这里抢
    if (target.closest('#dlOrb')) return;
    collapse();
  });

  // Esc 收起面板（与弹窗的 Esc 语义一致）
  window.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    if (downloadPanelOpen()) {
      event.stopPropagation();
      collapse();
    }
  });

  if (cancelBtn) {
    cancelBtn.addEventListener('click', async () => {
      cancelBtn.setAttribute('aria-disabled', 'true');
      try {
        await window.mcdev.download.cancel();
        // 结果经进度事件（cancelled）回流，这里不重复改状态
      } catch (error) {
        toast(humanError(error), 'error');
      } finally {
        cancelBtn.removeAttribute('aria-disabled');
      }
    });
  }
}

/**
 * 安装完成：关弹窗、刷新游戏列表。
 *
 * @param {object} [progress] 本次 stage:'done' 的进度事件。
 *
 * 为什么要看 progress.registered：内核 download.commit 装完会顺带登记版本
 * （route.rs 的 register_installed_game），登记成功才是「用户无需手动导入就能
 * 在游戏列表里看到」。登记失败时文件已落盘但列表里没有，此时若还弹
 * 「已加入游戏列表」，就是对着没达成的事做承诺——用户去游戏页找不到版本，
 * 会以为界面在骗人。
 *
 * 字段约定（主进程 ipc-auth.js 的 emitProgress）：
 *   registered === false → 事件带 registered:false，message 是带版本号的自助文案
 *   registered === true 或旧内核无该字段 → 不带 registered 字段
 * 所以判断必须是 `=== false`（严格相等）。用 `!progress.registered` 会把
 * 「旧内核的 undefined」也算成失败，凭空吓用户一跳。
 */
async function finishDownload(progress) {
  // 措辞必须体现「已进入游戏列表」：用户不需要再手动导入一遍。
  // 若只说「安装完成」，用户仍会去点「导入游戏」，等于把已经完成的事再做一次。
  if (progress && progress.registered === false) {
    // 主进程已经写好了带版本号的自助文案（说明「装好了」+「列表里没有」+「怎么办」），
    // 直接用它，避免两处各写一版走样；取不到时退回一句同义兜底。
    //
    // 类型用 error 而不是 success/info：
    //   - success 显然错，登记没成功；
    //   - info 在当前 ui.js 里走 `glyph = '#i-check'`（对勾）且没有颜色类，
    //     视觉上与成功几乎一样，用户扫一眼会以为「加进列表了」。
    //   - error 是警告三角 + 橙红色，与「需要你手动补一步」的语义一致。
    toast(
      progress.message || '游戏已安装，但未能加入游戏列表，请到游戏页手动导入',
      'error'
    );
  } else {
    toast('游戏已安装并加入游戏列表', 'success');
  }

  // 注意：**不在这里退订**。订阅是全局唯一的，退订后下一次下载就收不到进度。
  // 终态清理只做「收起悬浮球与面板」。
  closeOverlay('modal-download');
  closeDownloadPanel();
  speedSamples = [];
  lastSpeedSample = null;
  renderDownloadOrb();

  try {
    const games = await api.listGames();
    state.games = mapGames(games);
    renderGames();
    renderHome();
    syncSettings();
  } catch (error) {
    toast(humanError(error), 'error');
  }
}

/**
 * 拉取真实版本清单。
 * 未登录时直接不拉：主进程会拒绝，前端再请求一次只会得到一条错误 toast。
 */
async function loadDownloadCatalog({ force = false } = {}) {
  if (state.auth.state !== 'signed') {
    state.download.catalogState = 'idle';
    state.download.packages = [];
    state.download.stableVersion = null;
    state.download.version = '';
    renderDownloadVersions();
    return;
  }

  if (state.download.catalogState === 'loading') return;

  state.download.catalogState = 'loading';
  renderDownloadNotice();
  renderDownloadAction();

  try {
    const result = await window.mcdev.download.list({ force });
    state.download.packages = Array.isArray(result.packages) ? result.packages : [];
    state.download.stableVersion = result.stableVersion || null;
    state.download.skipped = Number(result.skipped) || 0;
    state.download.catalogError = '';
    state.download.catalogState = state.download.packages.length > 0 ? 'ready' : 'empty';
  } catch (error) {
    state.download.packages = [];
    state.download.stableVersion = null;
    state.download.version = '';
    state.download.catalogError = humanError(error);
    state.download.catalogState = 'error';
  }

  renderDownloadVersions();
}

/** 打开下载弹窗：先渲染已知状态，已登录再拉清单 */
function openDownloadModal() {
  renderDownloadVersions();
  // 安装目录跟随全局配置回填。
  // 之前只在启动和手动选目录时写这个输入框，弹窗重开时是空的，
  // 导致按钮被判为「未选目录」而禁用，看起来像点不动。
  const rootInput = $('#mdRoot');
  if (rootInput && !rootInput.value) rootInput.value = state.config.gameInstallRoot || '';

  openOverlay('modal-download');

  if (state.download.running) {
    // 订阅是全局的，这里只负责把已有进度重绘进弹窗
    renderDownloadProgress(state.download.progress);
    renderDownloadAction();
    return;
  }

  // 空闲态打开时清掉上次遗留的进度/终态提示，否则会显示一条过期的
  // 「正在下载游戏包」或上一次的失败信息
  state.download.progress = null;
  renderDownloadProgress(null);
  renderDownloadAction();
  loadDownloadCatalog();
}

/**
 * 弹窗关闭时的收尾。
 *
 * **只收起弹窗自身，不取消下载、不退订进度**：
 * 下载继续在后台跑，由左下角悬浮球继续显示进度。
 */
function closeDownloadModal() {
  // 没有任何要清理的订阅（订阅是全局的）；
  // 保留这个函数是因为多处关闭路径都调它，将来若需要收尾有地方可挂。
}

async function startDownload() {
  const button = $('#btnStartDownload');

  if (state.download.running) {
    button.setAttribute('aria-disabled', 'true');
    try {
      await window.mcdev.download.cancel();
      // 不能在这里恢复按钮：此刻仍是「下载中」，恢复可点会让用户重复点取消。
      // 按钮的最终状态由 cancelled 终态事件驱动的 renderDownloadAction() 决定。
      // 加一个兜底定时器：若 3 秒内没收到终态（例如主进程正准备阶段就卡住），
      // 主动把界面放开，避免按钮永久变灰——这正是用户遇到的「变灰但不取消」。
      window.setTimeout(() => {
        if (!state.download.running) {
          renderDownloadAction();
        }
      }, 3000);
    } catch (error) {
      toast(humanError(error), 'error');
      button.removeAttribute('aria-disabled');
    }
    return;
  }

  if (state.auth.state !== 'signed') {
    closeOverlay('modal-download');
    openOverlay('modal-login');
    toast('下载游戏需要先登录开发者账号', 'error');
    return;
  }

  if (!state.download.version) {
    toast('清单里没有可下载的版本', 'error');
    return;
  }

  if (!state.config.gameInstallRoot) {
    toast('请先选择下载目录', 'error');
    return;
  }

  button.setAttribute('aria-disabled', 'true');

  try {
    const result = await window.mcdev.download.start({
      version: state.download.version,
      root: state.config.gameInstallRoot
    });

    // accepted: false 表示准备阶段就失败（拉清单失败 / 用户取消）。
    // 此时主进程已经推过终态事件，界面不要再自作主张设成 running，
    // 否则按钮会卡在「取消下载」退不出来。
    if (result && result.accepted === false) {
      renderDownloadAction();
      renderDownloadOrb();
      return;
    }

    state.download.running = true;
    state.download.progress = {
      stage: 'catalog',
      version: state.download.version,
      received: 0,
      total: 0,
      fraction: null,
      message: ''
    };
    renderDownloadProgress(state.download.progress);
    renderDownloadAction();
    renderDownloadOrb();

    // 启动成功后交接给右下角面板：
    // 关掉居中弹窗，直接展开详情面板，让用户马上看到进度与速度。
    // 这样「确认参数」和「盯进度」是两个阶段，不需要用户再点一次悬浮球。
    closeOverlay('modal-download');
    openDownloadPanel();
  } catch (error) {
    state.download.running = false;
    renderDownloadAction();
    renderDownloadOrb();
    toast(humanError(error), 'error');
  }
}

function initDownloadModal() {
  $('#mdVersion').addEventListener('change', (event) => {
    state.download.version = event.target.value;
    updateDownloadHint();
    renderDownloadAction();
  });

  $('#btnPickDownloadRoot').addEventListener('click', async () => {
    const picked = await window.mcdev?.dialog.selectDirectory({ title: '选择游戏安装根目录' });
    if (!picked) return;
    state.config.gameInstallRoot = picked;
    $('#mdRoot').value = picked;
    $('#setGameRoot').value = picked;
    renderDownloadAction();
  });

  $('#btnStartDownload').addEventListener('click', startDownload);
}

/* ============================================================
   登录
   登录态唯一来源是主进程：启动 auth.status 拉一次，之后靠 auth.changed 推送。
   447 挑战由主进程开内嵌窗口处理，前端只负责把表单切到「等待安全验证」。
   ============================================================ */

/** 登录弹窗的三种表单态：idle（可填写）| submitting（登录中）| challenge（等待验证） */
let loginPhase = 'idle';

let authChangedOff = null;

/** 协议未勾或字段为空时主按钮禁用 */
function refreshLoginReady() {
  if (loginPhase !== 'idle') return;
  const account = $('#mlAccount');
  const password = $('#mlPassword');
  const agree = $('#mlAgree');
  const submit = $('#btnDoLogin');
  if (!account || !password || !agree || !submit) return;

  const ready = account.value.trim() !== '' && password.value !== '' && agree.checked;
  submit.toggleAttribute('aria-disabled', !ready);
}

function clearPassword() {
  const password = $('#mlPassword');
  if (password) password.value = '';
  refreshLoginReady();
}

/** 切换表单态：可填写 / 登录中 / 等待安全验证 */
function setLoginPhase(phase) {
  loginPhase = phase;

  const account = $('#mlAccount');
  const password = $('#mlPassword');
  const submit = $('#btnDoLogin');
  const hint = $('#mlChallengeHint');

  // 等待验证时整块表单收起来，只留一句提示与「取消验证」，
  // 避免用户误以为还能改账号密码
  const fields = [$('#mlAccountField'), $('#mlPasswordField'), $('#mlSwitchGroup'), $('#mlAgreeRow')];
  fields.forEach((node) => {
    if (node) node.classList.toggle('hidden', phase === 'challenge');
  });

  if (account) account.disabled = phase !== 'idle';
  if (password) password.disabled = phase !== 'idle';

  if (hint) hint.classList.toggle('hidden', phase !== 'challenge');

  if (phase === 'submitting') {
    submit.textContent = '登录中…';
    submit.setAttribute('aria-disabled', 'true');
  } else if (phase === 'challenge') {
    submit.textContent = '取消验证';
    submit.removeAttribute('aria-disabled');
  } else {
    submit.textContent = '登录';
    refreshLoginReady();
  }
}

async function submitLogin() {
  const account = $('#mlAccount');
  const password = $('#mlPassword');
  const agree = $('#mlAgree');
  const keepLogin = $('#mlKeep');
  const submit = $('#btnDoLogin');

  // 等待验证态下，这个按钮的语义是「取消验证」
  if (loginPhase === 'challenge') {
    submit.setAttribute('aria-disabled', 'true');
    try {
      await window.mcdev.auth.cancelChallenge();
    } catch (error) {
      toast(humanError(error), 'error');
      submit.removeAttribute('aria-disabled');
    }
    return;
  }

  // 登录进行中禁止重复提交
  if (loginPhase !== 'idle') return;

  setFieldInvalid(account.closest('.field'), false);
  setFieldInvalid(password.closest('.field'), false);

  if (!account.value.trim()) {
    setFieldInvalid(account.closest('.field'), true);
    return;
  }
  if (!password.value) {
    setFieldInvalid(password.closest('.field'), true);
    return;
  }
  if (!agree.checked) {
    toast('请先阅读并同意用户协议与隐私政策', 'error');
    return;
  }

  setLoginPhase('submitting');

  const email = account.value.trim();
  const secret = password.value;

  try {
    const payload = await window.mcdev.auth.login({
      email,
      password: secret,
      keepLogin: keepLogin ? keepLogin.checked : true
    });

    // 447：主进程已打开内嵌验证窗口，表单切等待态，结果经 auth.changed 推送
    if (payload && payload.state === 'challenge') {
      setLoginPhase('challenge');
      return;
    }

    if (payload && payload.state === 'signed') {
      applyAuthState(payload);
      setLoginPhase('idle');
      clearPassword();
      agree.checked = false;
      closeOverlay('modal-login');
      toast('登录成功', 'success');
      return;
    }

    // 其余状态按「未登录」收尾
    setLoginPhase('idle');
    clearPassword();
    toast('登录未完成，请确认账号后重试', 'error');
  } catch (error) {
    setLoginPhase('idle');
    // 失败一律清空密码框；错误文案里不得出现密码或 token
    clearPassword();
    toast(humanError(error), 'error');
  }
}

/** 启动时初始化登录态，并订阅后续推送 */
async function initAuthState() {
  const authApi = window.mcdev?.auth;
  if (!authApi) return;

  if (typeof authApi.onChanged === 'function') {
    authChangedOff = authApi.onChanged((payload) => {
      // 截图覆盖生效时，真实登录态不再回写：否则本机已登录的账号信息
      // 会把覆盖数据冲掉，公开截图里就会露出真名。
      if (shotStubData) return;
      applyAuthState(payload);
    });
  }

  try {
    if (!shotStubData) applyAuthState(await authApi.status());
  } catch (error) {
    console.warn('[app] 读取登录态失败：', error && error.message);
  }
}

function initLoginModal() {
  const account = $('#mlAccount');
  const password = $('#mlPassword');
  const agree = $('#mlAgree');
  const submit = $('#btnDoLogin');

  [account, password, agree].forEach((node) => {
    node.addEventListener('input', refreshLoginReady);
    node.addEventListener('change', refreshLoginReady);
  });

  // IME 守卫：中文选词确认伴生的 Enter 不能把表单提交出去
  const ime = createImeGuard();
  ime.attach(password);
  ime.attach(account);

  submit.addEventListener('click', () => {
    if (ime.isComposing()) return;
    submitLogin();
  });

  [account, password].forEach((node) => {
    node.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter') return;
      if (ime.isComposing()) return;
      event.preventDefault();
      submitLogin();
    });
  });

  $('#btnLoginHelp').addEventListener('click', () => {
    window.mcdev?.shell.openExternal('https://mcdev.webapp.163.com/');
  });

  // 协议链接：用系统浏览器打开，不触发勾选、不关闭弹窗
  const AGREEMENT_LINKS = {
    linkPrivacy: 'https://mc.163.com/yszc.html',
    linkTerms:
      'https://mcdev.webapp.163.com/static/%E7%94%A8%E6%88%B7%E5%8D%8F%E8%AE%AE.html'
  };

  Object.entries(AGREEMENT_LINKS).forEach(([id, url]) => {
    const link = $(`#${id}`);
    if (!link) return;
    link.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      window.mcdev?.shell.openExternal(url);
    });
  });

  $('#btnLogin').addEventListener('click', () => {
    if (state.auth.state === 'signed' || state.auth.state === 'expired') {
      // 切换账号：先退出再用新账号登录，避免两个会话叠在一起
      logout().then(() => openOverlay('modal-login'));
      return;
    }
    openOverlay('modal-login');
  });

  $('#sideUser').addEventListener('click', (event) => {
    if (state.auth.state === 'signed') {
      const menu = $('#userMenu');
      const rect = event.currentTarget.getBoundingClientRect();
      openMenu(menu, rect.left, rect.bottom + 4);
    } else {
      openOverlay('modal-login');
    }
  });

  $('#userMenu').addEventListener('click', (event) => {
    const item = event.target.closest('[data-user-act]');
    if (!item) return;
    closeMenus();
    if (item.dataset.userAct === 'logout') {
      logout();
      return;
    }
    // 切换账号 = 退出当前会话后重新登录
    logout().then(() => openOverlay('modal-login'));
  });
}

/**
 * 把主进程返回的登录态落到界面。
 * 触发点：启动 auth.status、auth.changed 推送、登录成功后的本地兜底。
 */
function applyAuthState(payload) {
  if (!payload || typeof payload !== 'object') return;

  // 截图覆盖生效时，真实登录态一律不落到界面上：本机已登录的话，
  // 账号昵称与「登录成功」提示都会混进公开截图。
  if (shotStubData) return;

  const before = state.auth.state;

  state.auth = {
    state: payload.state || 'anonymous',
    user: payload.user || null
  };

  syncAccount();
  renderHome();
  renderDownloadNotice();
  renderDownloadAction();

  // 下载清单依赖登录态
  if (state.auth.state === 'signed') {
    if (before !== 'signed' || state.download.catalogState === 'idle') {
      loadDownloadCatalog();
    }
    // 开发者数据同样只在进入 signed 时拉一次，切页或重渲染不会重复请求
    if (before !== 'signed' && state.devstats.state !== 'ok') {
      loadDevStats();
    }
  } else {
    state.download.packages = [];
    state.download.stableVersion = null;
    state.download.version = '';
    state.download.catalogState = 'idle';
    state.download.catalogError = '';
    renderDownloadVersions();

    // 离开 signed：数据不再有效，清空以免把上一个账号的数字留在界面上
    if (state.devstats.state !== 'idle' || state.devstats.overview) {
      state.devstats = {
        state: 'idle',
        message: '',
        fetchedAt: 0,
        overview: null,
        loading: false
      };
      renderDevStats();
    }
  }

  // 登录弹窗：按状态收敛表单
  const modal = $('#modal-login');
  const modalOpen = modal && !modal.hidden;

  if (state.auth.state === 'signed') {
    setLoginPhase('idle');
    clearPassword();
    const agree = $('#mlAgree');
    if (agree) agree.checked = false;
    if (modalOpen) closeOverlay(modal);
    if (before !== 'signed' && !modalOpen) toast('登录成功', 'success');
  } else if (state.auth.state === 'challenge') {
    setLoginPhase('challenge');
  } else {
    // anonymous / expired 都回到可填写态；过期只换措辞，不清账号
    if (loginPhase !== 'submitting') setLoginPhase('idle');
    if (before === 'signed' && state.auth.state !== 'signed') toast('已退出登录');
    if (before !== 'expired' && state.auth.state === 'expired') {
      toast('登录已过期，请重新登录', 'error');
    }
  }
}

function syncAccount() {
  const authState = state.auth.state;
  const user = state.auth.user;
  const signed = authState === 'signed';
  // expired 仍保留账号记录（昵称/ID），只是凭据失效，不该当成本地没登录过
  const hasAccount = Boolean(user && (signed || authState === 'expired'));

  const name = hasAccount ? user.nickname || user.email || '开发者账号' : '未登录';

  let stateText = '登录后可下载游戏';
  if (authState === 'expired') stateText = '登录已过期';
  else if (authState === 'challenge') stateText = '等待安全验证';
  else if (signed) stateText = '开发者账号';

  let subText = '登录后可下载游戏版本';
  if (authState === 'expired') subText = '登录已过期，请重新登录';
  else if (authState === 'challenge') subText = '请在弹出窗口中完成安全验证';
  else if (signed) subText = user && user.id ? `开发者 ID ${user.id}` : '开发者账号';

  const initial = hasAccount ? (user.nickname || user.email || '开').slice(0, 1) : '未';

  $('#sideUserName').textContent = name;
  $('#sideUserState').textContent = stateText;
  $('#sideUserDot').className = `dot ${signed ? 'ok' : authState === 'expired' ? 'warn' : ''}`;
  renderAvatar($('#sideAvatar'), hasAccount ? user.avatarUrl : '', initial);

  $('#accountName').textContent = name;
  $('#accountSub').textContent = subText;
  renderAvatar($('#accountAvatar'), hasAccount ? user.avatarUrl : '', initial);
  $('#btnLogin').textContent = signed ? '切换' : authState === 'expired' ? '重新登录' : '登录';

  // 清除凭据：本来就没登录过时没必要可点
  const clear = $('#btnClearAuth');
  if (clear) clear.toggleAttribute('aria-disabled', !hasAccount);
}

/**
 * 渲染头像：有真实头像就显示图片，否则回退为首字母。
 *
 * 为什么不用 innerHTML 拼 `<img src>`：
 *   头像 URL 来自远端接口，属于外部输入。直接拼 HTML 等于把远端字符串
 *   交给浏览器解析，这里改为 createElement + 属性赋值，URL 只当属性值，
 *   不会被当成标记解析。
 *
 * 图片加载失败（403、超时、链接过期）也要能回退：
 *   头像服务不可用时不留一个破图，退回首字母即可，不影响其它信息展示。
 *
 * @param {HTMLElement|null} node 头像容器
 * @param {string} url 头像地址，空串表示用首字母
 * @param {string} initial 首字母兜底
 */
function renderAvatar(node, url, initial) {
  if (!node) return;

  const showInitial = () => {
    node.textContent = initial;
  };

  if (!url) {
    showInitial();
    return;
  }

  const image = document.createElement('img');
  image.alt = '';
  image.decoding = 'async';
  image.referrerPolicy = 'no-referrer';
  image.addEventListener('error', () => {
    // 加载失败：退回首字母，且只退一次，避免反复重试
    image.removeEventListener('error', showInitial);
    showInitial();
  });
  image.src = url;
  node.replaceChildren(image);
}

/** 退出登录：真正走主进程清凭据 */
async function logout() {
  try {
    await window.mcdev.auth.logout();
    // 主进程会推送 auth.changed，这里不重复改状态
  } catch (error) {
    toast(humanError(error), 'error');
  }
}

/* ============================================================
   项目配置
   ============================================================ */

let configProject = null;

function openConfig(project) {
  configProject = project;

  $('#mcName').value = project.displayName;
  $('#mcFolder').value = project.path;
  $('#mcNamespace').value = project.namespace;
  setFieldInvalid($('#mcNameField'), false);
  setFieldInvalid($('#mcNsField'), false);

  const gameSelect = $('#mcGame');
  gameSelect.innerHTML = '';
  gameSelect.append(el('option', { value: '' }, ['跟随全局默认']));
  state.games.forEach((game) => {
    if (game.status !== 'ok') return;
    gameSelect.append(el('option', { value: game.id }, [game.version]));
  });
  gameSelect.value = project.gameId || '';

  const worldSelect = $('#mcWorld');
  worldSelect.innerHTML = '';
  worldSelect.append(el('option', { value: '' }, ['上次测试的世界']));
  state.worlds
    .filter((world) => world.projectId === project.id)
    .forEach((world) => {
      worldSelect.append(el('option', { value: world.levelId }, [world.displayName]));
    });
  worldSelect.value = project.lastWorldId || '';

  openOverlay('modal-config');
}

function initConfigModal() {
  const nameInput = $('#mcName');
  const nsInput = $('#mcNamespace');

  $('#btnSaveConfig').addEventListener('click', async () => {
    if (!configProject) return;

    const displayName = nameInput.value.trim();
    const namespace = nsInput.value.trim();

    // 作品名称必填；命名空间可留空，非空时必须合法
    if (!displayName) {
      setFieldInvalid($('#mcNameField'), true);
      toast('请填写作品名称', 'error');
      nameInput.focus();
      return;
    }
    setFieldInvalid($('#mcNameField'), false);

    if (namespace !== '' && !NS_RULE.test(namespace)) {
      setFieldInvalid($('#mcNsField'), true);
      toast('命名空间仅允许小写字母、数字与下划线，且不能以数字开头', 'error');
      return;
    }
    setFieldInvalid($('#mcNsField'), false);

    const payload = {
      id: configProject.id,
      displayName,
      gameId: $('#mcGame').value || '',
      lastWorldId: $('#mcWorld').value || '',
      namespace
    };

    try {
      const updated = await api.updateProject(payload);
      configProject.displayName = updated.displayName;
      configProject.gameId = updated.gameId || null;
      configProject.lastWorldId = updated.lastWorldId || null;
      configProject.namespace = updated.namespace;
      configProject.updatedAt = updated.updatedAt;

      closeOverlay('modal-config');
      renderProjects();
      renderHome();
      toast('配置已保存');
    } catch (error) {
      toast(describeError(error), 'error');
    }
  });
}

/* ============================================================
   新建项目
   ============================================================ */

/**
 * 打开新建项目弹窗。
 * 「存放位置」每次都用设置里的默认项目目录重置，弹窗内的点选只作用于本次。
 * 模板下拉同时按最新 state.templates 重建：模板可能在弹窗上次关闭后被导入或删除，
 * 复用旧选项会让用户提交一个已不存在的模板 id。
 */
function openNewProjectModal() {
  $('#npLocation').value = state.config.projectRoot || '';
  renderTemplateOptions();
  openOverlay('modal-newproject');
}

function initNewProjectModal() {
  const nameInput = $('#npName');
  const nsInput = $('#npNs');
  const titleInput = $('#npTitleInput');
  const locationInput = $('#npLocation');

  bindFieldRevalidate(nameInput, (value) => value !== '' && ILLEGAL_FOLDER.test(value));
  bindFieldRevalidate(nsInput, (value) => value !== '' && !NS_RULE.test(value));

  titleInput.addEventListener('input', () => {
    if (titleInput.value.trim() && !nameInput.dataset.touched) {
      const slug = titleInput.value.trim().replace(ILLEGAL_FOLDER, '');
      if (slug) nsInput.value = slug.toLowerCase().replace(/[^a-z0-9_]/g, '');
    }
  });

  nameInput.addEventListener('input', () => {
    nameInput.dataset.touched = '1';
  });

  $('#btnPickProjectRoot').addEventListener('click', async () => {
    const picked = await window.mcdev?.dialog.selectDirectory({ title: '选择项目存放位置' });
    if (!picked) return;
    locationInput.value = picked;
  });

  $('#btnCreateProject').addEventListener('click', async () => {
    const displayName = titleInput.value.trim();
    const folderName = nameInput.value.trim();
    const namespace = nsInput.value.trim();

    // 模板不可用是前置条件，先于字段校验判：此时无论表单填得多好都建不出来
    const templateId = $('#npTemplate').value;
    if (!templateId) {
      syncTemplateAvailability();
      toast('请先在模板页导入模板', 'error');
      return;
    }

    setFieldInvalid($('#npNameField'), folderName === '' || ILLEGAL_FOLDER.test(folderName));
    setFieldInvalid($('#npNsField'), namespace === '' || !NS_RULE.test(namespace));

    if (!displayName) {
      toast('请填写作品名称', 'error');
      titleInput.focus();
      return;
    }
    if (!folderName || ILLEGAL_FOLDER.test(folderName)) return;
    if (!namespace || !NS_RULE.test(namespace)) return;

    if (state.projects.some((item) => item.folderName === folderName)) {
      setFieldInvalid($('#npNameField'), true);
      toast('该目录名已存在', 'error');
      return;
    }

    const button = $('#btnCreateProject');
    button.setAttribute('aria-disabled', 'true');

    try {
      // 只传 templateId，不传 builtinRoot：内置模板根目录由主进程按安装位置注入，
      // 渲染进程既拿不到也不该持有绝对路径（契约 4.5 + 5.x）。
      const created = await api.createProject({
        displayName,
        folderName,
        namespace,
        root: locationInput.value,
        type: $('#npType').value,
        templateId
      });

      state.projects.unshift({
        id: created.id,
        displayName: created.displayName,
        folderName: created.folderName,
        namespace: created.namespace,
        path: created.path,
        type: created.type,
        pinned: false,
        updatedAt: created.updatedAt,
        packs: created.packs || [],
        gameId: null,
        lastWorldId: null
      });

      closeOverlay('modal-newproject');
      renderProjects();
      renderHome();
      goPage('dev');
      toast(`项目「${displayName}」已创建`);

      titleInput.value = '';
      nameInput.value = '';
      nameInput.dataset.touched = '';
    } catch (error) {
      toast(humanError(error), 'error');
    } finally {
      // 不用无条件删 aria-disabled：模板全损坏时按钮必须保持禁用，
      // 这里交回给唯一的状态推导函数，避免两处各自维护同一属性。
      syncTemplateAvailability();
    }
  });
}

/* ============================================================
   设置
   ============================================================ */

function syncSettings() {
  const gameSelect = $('#setDefaultGame');
  gameSelect.innerHTML = '';
  state.games.forEach((game) => {
    gameSelect.append(
      el('option', { value: game.id }, [game.version + (game.status === 'ok' ? '' : '（不可用）')])
    );
  });
  gameSelect.value = state.config.defaultGameId || '';

  $('#setGameRoot').value = state.config.gameInstallRoot || '';
  $('#setProjectRoot').value = state.config.projectRoot || '';
  $('#setAutoCheck').checked = state.config.autoCheckGames;
  $('#setKeepLogin').checked = state.config.keepLogin;
  $('#setReloadNotify').checked = state.config.reloadNotify;
  $('#setLogFilter').checked = state.config.logFilter;
  $('#setTheme').value = state.config.theme;
  $('#setReduceMotion').checked = state.config.reduceMotion;
  $('#setReloadKey').textContent = state.config.hotReloadKeyLabel;
}

/**
 * 主题与动效偏好统一由主进程持有，切换后广播给所有窗口
 * （日志子窗口、后续可能出现的其它窗口都会同步）。
 */
function pushAppearance() {
  window.mcdev?.appearance.set({
    theme: state.config.theme,
    reduceMotion: state.config.reduceMotion
  });
}

function applyTheme(theme) {
  state.config.theme = theme;
  document.documentElement.dataset.theme = theme === 'dark' ? 'dark' : 'light';
  document.documentElement.style.colorScheme = theme === 'dark' ? 'dark' : 'light';
  pushAppearance();
}

function applyMotionPreference(reduce) {
  state.config.reduceMotion = Boolean(reduce);
  document.documentElement.dataset.reduceMotion = String(Boolean(reduce));
  pushAppearance();
}

function initSettings() {
  $('#settingsNav').addEventListener('click', (event) => {
    const btn = event.target.closest('button[data-pane]');
    if (!btn) return;
    $$('#settingsNav button').forEach((node) => node.classList.toggle('active', node === btn));
    $$('.pane').forEach((pane) => {
      pane.hidden = pane.id !== `pane-${btn.dataset.pane}`;
    });
  });

  $('#setDefaultGame').addEventListener('change', async (event) => {
    const id = event.target.value;
    try {
      await api.setConfig({ defaultGameId: id });
      state.config.defaultGameId = id;
      state.games.forEach((game) => {
        game.default = game.id === id;
      });
      renderGames();
      renderHome();
      toast('默认版本已更新');
    } catch (error) {
      toast(describeError(error), 'error');
    }
  });

  $('#btnPickGameRoot').addEventListener('click', async () => {
    const picked = await window.mcdev?.dialog.selectDirectory({ title: '选择游戏安装根目录' });
    if (!picked) return;
    try {
      await api.setConfig({ gameInstallRoot: picked });
      state.config.gameInstallRoot = picked;
      $('#setGameRoot').value = picked;
      $('#mdRoot').value = picked;

      // 目录变更后自动扫描一次，提示能识别到多少版本
      const found = await api.scanGames(picked).catch(() => []);
      toast(
        found.length > 0
          ? `安装目录已更新，识别到 ${found.length} 个版本`
          : '安装目录已更新，暂未识别到游戏版本'
      );
    } catch (error) {
      toast(describeError(error), 'error');
    }
  });

  $('#setAutoCheck').addEventListener('change', async (event) => {
    state.config.autoCheckGames = event.target.checked;
    await api.setConfig({ autoCheckGames: event.target.checked }).catch(() => null);
  });
  $('#btnPickDefaultProjectRoot').addEventListener('click', async () => {
    const picked = await window.mcdev?.dialog.selectDirectory({ title: '选择默认项目目录' });
    if (!picked) return;
    try {
      await api.setConfig({ projectRoot: picked });
      state.config.projectRoot = picked;
      $('#setProjectRoot').value = picked;
      toast('默认项目目录已更新');
    } catch (error) {
      toast(describeError(error), 'error');
    }
  });

  $('#setKeepLogin').addEventListener('change', (event) => {
    state.config.keepLogin = event.target.checked;
    api.setConfig({ keepLogin: event.target.checked }).catch(() => null);
  });

  $('#setReloadNotify').addEventListener('change', (event) => {
    state.config.reloadNotify = event.target.checked;
    api.setConfig({ reloadNotify: event.target.checked }).catch(() => null);
  });

  $('#setLogFilter').addEventListener('change', (event) => {
    state.config.logFilter = event.target.checked;
    api.setConfig({ logFilter: event.target.checked }).catch(() => null);
  });

  $('#setTheme').addEventListener('change', (event) => {
    state.config.theme = event.target.value;
    applyTheme(event.target.value);
    // 设置属次要操作：落盘失败不打断界面，内存态已生效
    api.setConfig({ theme: event.target.value }).catch(() => null);
  });

  $('#setReduceMotion').addEventListener('change', (event) => {
    state.config.reduceMotion = event.target.checked;
    applyMotionPreference(event.target.checked);
    api.setConfig({ reduceMotion: event.target.checked }).catch(() => null);
  });

  $('#btnClearAuth').addEventListener('click', () => {
    if (state.auth.state === 'anonymous') return;
    logout();
  });

  initKeyCapture();
}

/* ---------- 热重载键位捕获 ---------- */

/**
 * 捕获任意**单个**按键并落盘（PRD 6.4）。
 *
 * 只接受单键而不是组合键：游戏侧 `OnKeyPressInGame` 只给一个键码，
 * 组合键需要软件自己维护修饰键时序、窗口失焦与重复按下，不可靠。
 *
 * 拒收的按键分三类，各有理由：
 * - 修饰键本身（Shift / Ctrl / Alt）：它是组合键成分，单独绑定没有意义；
 * - 按住修饰键时按下的键：那是组合键，游戏侧收不到组合语义；
 * - 输入法组字中的按键：`keyCode` 会变成 229，不代表用户想绑的物理键。
 *
 * 录制语义对齐已被验证过的一套约束（参考 MCDevHelper）：
 * 只认按下、忽略长按重复（`event.repeat`）、Esc 取消。
 */
function initKeyCapture() {
  const button = $('#setReloadKey');
  let capturing = false;

  const stop = () => {
    capturing = false;
    button.classList.remove('capturing');
    button.textContent = state.config.hotReloadKeyLabel;
    window.removeEventListener('keydown', onKey, true);
  };

  const onKey = (event) => {
    // 捕获态吞掉全部按键：否则 Space 会滚动页面、Tab 会跳焦点、
    // 单字母会触发全局快捷键，录制过程会被这些副作用打断。
    event.preventDefault();
    event.stopPropagation();

    if (event.key === 'Escape') {
      stop();
      toast('已取消按键录入');
      return;
    }

    const code = virtualKeyOf(event);
    if (code === null) {
      // 明确告诉用户为什么没录上，而不是静默无反应。
      // 判断顺序很重要：组合键里 event.key 是「被按的那个键」（如 Ctrl+R 的 'r'），
      // 先判修饰键本身会把组合键误报成「该键不可用」。
      if (isModifierKey(event) || hasModifier(event)) {
        button.textContent = '按单键，不支持组合键';
      } else if (!event.repeat) {
        // 长按重复无需提示，否则提示会一直闪
        button.textContent = '该键不可用作热重载键';
      }
      return;
    }

    const label = keyLabel(code);
    state.config.hotReloadKey = code;
    state.config.hotReloadKeyLabel = label;
    syncReloadKeyDisplays();

    // 落盘失败不打断捕获流程，但要让用户知道没保存成功
    api
      .setConfig({ hotReloadKey: code })
      .then(() => toast(`热重载按键已改为 ${label}`))
      .catch(() => toast('热重载按键未能保存，请重试', 'error'));

    stop();
  };

  button.addEventListener('click', () => {
    if (capturing) {
      stop();
      return;
    }
    capturing = true;
    button.classList.add('capturing');
    button.textContent = '按下任意单键';
    window.addEventListener('keydown', onKey, true);
  });
}

/** 是否是「修饰键本身」——这类键不能作为单键绑定 */
function isModifierKey(event) {
  return ['Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'AltGraph'].includes(
    event.key
  );
}

/** 是否按住了修饰键（即组合键） */
function hasModifier(event) {
  return Boolean(event.ctrlKey || event.altKey || event.metaKey || event.shiftKey);
}

/** 把当前键位同步到所有展示点（设置页按钮 + 开测弹窗引导文案） */
function syncReloadKeyDisplays() {
  const label = state.config.hotReloadKeyLabel;
  const button = $('#setReloadKey');
  if (button && !button.classList.contains('capturing')) {
    button.textContent = label;
  }
  const lead = $('#mtLead');
  if (lead) lead.textContent = `热重载按键 ${label}`;
}

/* ============================================================
   全局事件
   ============================================================ */

function initGlobalEvents() {
  // 弹窗开关
  document.addEventListener('click', (event) => {
    const opener = event.target.closest('[data-open]');
    if (opener) {
      const target = opener.dataset.open;
      // 开测弹窗必须走 openTest：它负责选项目、选版本、选世界，
      // 还要按内核会话状态渲染「运行中」。直接 openOverlay 会跳过这些。
      if (target === 'modal-test') {
        openTest(opener.dataset.project || state.test.projectId || undefined);
      } else if (target === 'modal-newproject') openNewProjectModal();
      else if (target === 'modal-world') openWorldModal();
      else if (target === 'modal-download') openDownloadModal();
      else openOverlay(target);
      return;
    }

    const closer = event.target.closest('[data-close]');
    if (closer) {
      const overlay = closer.closest('.overlay');
      closeOverlay(overlay);
      // 开测弹窗关掉后没必要继续核对运行态
      if (overlay && overlay.id === 'modal-test') stopTestPolling();
      // 下载弹窗关掉就取消进度订阅，避免监听在后台堆积
      if (overlay && overlay.id === 'modal-download') closeDownloadModal();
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
      requestCloseExport({ allowCancel: true });
      return;
    }

    if (closeTopOverlay()) {
      // Esc 关掉的是最上层弹窗；如果开测弹窗已经不可见就停掉轮询
      const testOverlay = $('#modal-test');
      if (!testOverlay || testOverlay.hidden) stopTestPolling();
      const downloadOverlay = $('#modal-download');
      if (!downloadOverlay || downloadOverlay.hidden) closeDownloadModal();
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

/* ============================================================
   初始化
   ============================================================ */

function boot() {
  initWindowControls();
  initSidebarResize();
  initNav();
  initDevPage();
  initTemplatesPage();
  initProjectMenu();
  initGamePage();
  initTestModal();
  initWorldModal();
  initImportModal();
  initExportModal();
  initDownloadModal();
  initDownloadOrb();
  initDevStats();
  initLoginModal();
  initConfigModal();
  initNewProjectModal();
  initImportProjectModal();
  initSettings();
  initGlobalEvents();
  initTooltips();
  bindConfirm();

  // 主窗口启动时以自己的配置为准，并推送给主进程（子窗口据此继承）
  document.documentElement.dataset.theme = state.config.theme === 'dark' ? 'dark' : 'light';
  document.documentElement.dataset.reduceMotion = String(Boolean(state.config.reduceMotion));
  document.documentElement.style.colorScheme =
    state.config.theme === 'dark' ? 'dark' : 'light';
  pushAppearance();

  // 先用内核未就绪时的空态渲染一次，避免首屏空白；随后用真实数据覆盖
  syncAccount();
  syncSettings();
  renderHome();
  renderProjects();
  renderGames();
  renderTemplates();
  renderTemplateOptions();
  renderDownloadVersions();
  $('#mdRoot').value = state.config.gameInstallRoot || '';
  $('#setGameRoot').value = state.config.gameInstallRoot || '';

  // 登录态：启动拉一次，之后靠 auth.changed 推送
  initAuthState();

  // 下载进度：全局订阅一次。悬浮球要在弹窗关闭后继续更新，
  // 所以不能像以前那样「开弹窗才订阅、关弹窗就退订」。
  subscribeDownloadProgress();
  renderDownloadOrb();

  // 拉取真实数据
  loadFromCore();

  // 软件重启后可能仍有游戏在跑（会话由内核持有），启动即对齐一次
  refreshTestSession();
}

/* ============================================================
   从业务内核加载真实数据
   ============================================================ */

let coreLoaded = false;

async function loadFromCore() {
  try {
    const [config, games, projects, worlds] = await Promise.all([
      api.getConfig(),
      api.listGames(),
      api.listProjects(),
      api.listWorlds()
    ]);

    // 配置
    state.config.gameInstallRoot = config.gameInstallRoot || '';    state.config.defaultGameId = config.defaultGameId || null;
    state.config.autoCheckGames = config.autoCheckGames ?? true;
    state.config.hotReloadKey = config.hotReloadKey ?? 119;
    state.config.hotReloadKeyLabel = hotReloadLabel(config.hotReloadKey ?? 119);
    state.config.projectRoot = config.projectRoot || '';
    state.config.theme = config.theme || 'light';
    state.config.keepLogin = config.keepLogin ?? true;
    state.config.reloadNotify = config.reloadNotify ?? true;
    state.config.logFilter = config.logFilter ?? true;
    state.config.reduceMotion = config.reduceMotion ?? false;

    // 落盘的设置要在启动时真正套用，否则重启后 UI 回到默认（主题/减弱动效）
    applyTheme(state.config.theme);
    applyMotionPreference(state.config.reduceMotion);

    state.games = mapGames(games);

    state.projects = projects.map((p) => ({
      id: p.id,
      displayName: p.displayName,
      folderName: p.folderName,
      namespace: p.namespace,
      path: p.path,
      type: p.type,
      pinned: Boolean(p.pinned),
      updatedAt: p.updatedAt,
      packs: p.packs || [],
      gameId: p.gameId || null,
      lastWorldId: p.lastWorldId || null
    }));

    state.worlds = worlds.map((w) => ({
      levelId: w.levelId,
      displayName: w.displayName,
      projectId: w.projectId || null,
      lastPlayedAt: w.lastPlayedAt,
      sizeMb: w.sizeMb || 0,
      gameId: w.gameId || null
    }));

    coreLoaded = true;

    // 安装根目录没配置时，从已登记的游戏路径反推。
    //
    // 为什么需要这一步：用户可能用「导入游戏」加入过版本（路径如
    // D:\MCStudioDownload\game\MinecraftPE_Netease\3.9.0.401155），
    // 但 gameInstallRoot 一直是空的。结果下载弹窗里按钮被禁用、
    // tooltip 只说「请先选择下载目录」，用户会以为是取消按钮坏了。
    // 反推是安全的：已装版本的父目录就是天然的安装根目录。
    if (!state.config.gameInstallRoot) {
      const inferred = inferInstallRootFromGames(state.games);
      if (inferred) {
        state.config.gameInstallRoot = inferred;
        // 落盘，下次启动直接可用（失败不影响本次会话）
        api.setConfig({ gameInstallRoot: inferred }).catch(() => null);
      }
    }

    syncSettings();
    renderHome();
    renderProjects();
    renderGames();
    renderDownloadVersions();
    $('#mdRoot').value = state.config.gameInstallRoot || '';
    $('#setGameRoot').value = state.config.gameInstallRoot || '';
    // 安装根目录可能在配置里，下载按钮的可用性要跟着重算
    renderDownloadAction();

    // 模板与项目同步刷新时机（契约 6.4）：两者都在启动时拉一次，
    // 之后任何增删再各自重拉。模板失败不阻塞项目/游戏显示，故单独走一条链路。
    loadTemplates();

    // 若开测弹窗已打开，用最新数据重新填充，避免停在旧数据上
    const testOverlay = $('#modal-test');
    if (testOverlay && !testOverlay.hidden && state.test.projectId) {
      openTest(state.test.projectId);
    }

    // 截图覆盖数据可能被内核回来的真实数据盖掉：内核是异步的，
    // 截图脚本调用 MC_SHOT_STUB 的时刻未必晚于 loadFromCore。
    // 这里再应用一次，保证截图里始终是覆盖后的数据。
    if (shotStubData) applyShotStubData();
  } catch (error) {
    console.error('[app] 内核数据加载失败:', error);
    coreLoaded = false;
    toast(`业务内核未就绪：${describeError(error)}`, 'error');
  }
}

/**
 * 从已登记的游戏路径反推安装根目录。
 *
 * 依据：每个已装版本的目录名就是版本号，其父目录即安装根目录
 * （与内核 `game.rs` 的扫描规则一致：扫根目录下形如 3.10.0.448891 的子目录）。
 *
 * 只在一个候选占多数时才采纳，避免多盘符下随便挑一个；
 * 完全相同才采纳（多数票）可以容忍历史遗留的个别异常路径。
 *
 * @param {Array<{path?: string, version?: string}>} games
 * @returns {string} 推断出的根目录，无法确定时返回空串
 */
function inferInstallRootFromGames(games) {
  if (!Array.isArray(games) || games.length === 0) return '';

  const tally = new Map();
  for (const game of games) {
    const full = game && typeof game.path === 'string' ? game.path : '';
    if (!full) continue;
    // 取父目录：同时兼容 \ 与 /，去掉末尾分隔符
    const normalized = full.replace(/[\\/]+$/, '');
    const cut = Math.max(normalized.lastIndexOf('\\'), normalized.lastIndexOf('/'));
    if (cut <= 0) continue;
    const parent = normalized.slice(0, cut);
    tally.set(parent, (tally.get(parent) || 0) + 1);
  }

  let best = '';
  let bestCount = 0;
  for (const [root, count] of tally) {
    if (count > bestCount) {
      best = root;
      bestCount = count;
    }
  }
  return best;
}

function hotReloadLabel(code) {
  return keyLabel(code);
}

/* ============================================================
   截图/探针用的确定性界面态
   真实登录必须有可用账号，自动化截图跑不到这些态，
   这里注入与 IPC 返回结构完全一致的数据，只用于核对排版，
   不参与任何业务判断（真实运行时一律以 IPC 返回为准）。
   ============================================================ */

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
  syncAccount();
  renderDownloadVersions();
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
  renderDevStats();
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
  renderTemplates();
  renderTemplateOptions();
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

/** 当前生效的覆盖数据；null 表示没有覆盖，走真实数据 */
let shotStubData = null;

/**
 * 把覆盖数据落到 state 并重绘受影响的区域。
 *
 * 只重绘被覆盖到的区域：没覆盖的字段保持原样，避免把真实数据也一起冲掉。
 */
function applyShotStubData() {
  const stub = shotStubData;
  if (!stub) return;

  if (stub.projects) state.projects = stub.projects.map((item) => ({ ...item }));
  if (stub.worlds) state.worlds = stub.worlds.map((item) => ({ ...item }));
  if (stub.games) state.games = stub.games.map((item) => ({ ...item }));
  if (stub.config) Object.assign(state.config, stub.config);
  if (stub.auth) {
    state.auth = { ...stub.auth };
    syncAccount();
  }
  if (stub.templates) {
    state.templates = stub.templates.map((item) => ({ ...item, packs: [...(item.packs || [])] }));
    state.templatesError = '';
    state.templatesLoaded = true;
    renderTemplates();
    renderTemplateOptions();
  }
  if (stub.devstats) applyDevStatsStub(DEVSTATS_STUB_OK);
  if (stub.theme) applyTheme(stub.theme);

  // 清掉在覆盖生效之前弹出的通知：比如本机已登录时启动弹的「登录成功」，
  // 它带着真实会话的痕迹，留在公开截图里不合适。
  const toastHost = document.getElementById('toasts');
  if (toastHost) toastHost.innerHTML = '';

  renderHome();
  renderProjects();
  renderGames();
  renderDownloadVersions();

  // 开测弹窗若已经打开，要用覆盖后的项目与存档重新填一遍：
  // 弹窗标题、版本下拉、世界列表、加载模组列表都是打开那一刻的数据，
  // 不重填就会留着真实项目名（截图里最明显的一处泄漏）。
  const testOverlay = document.getElementById('modal-test');
  if (testOverlay && !testOverlay.hidden && state.projects.length > 0) {
    openTest(state.projects[0].id);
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
  shotStubData = data || {};
  applyShotStubData();
  return true;
};

/* 供截图/自动化调用 */
window.MC_TEST = function apply(target) {  switch (target) {
    case 'home':
      goPage('home');
      return 'home';
    case 'home-devstats':
      // 开发者数据「有数据」态：用与 IPC 返回结构完全一致的示例值，
      // 不依赖网络与登录，只用于核对排版。
      stubSignedState();
      applyDevStatsStub(DEVSTATS_STUB_OK);
      goPage('home');
      return 'home-devstats';
    case 'home-devstats-dark':
      // 暗色下的开发者数据：仅用于核对趋势色在暗底的对比度与图标底是否发灰
      stubSignedState();
      applyDevStatsStub(DEVSTATS_STUB_OK);
      applyTheme('dark');
      goPage('home');
      return 'home-devstats-dark';
    case 'home-devstats-zero-base':
      // 昨日为 0、当日增量为负的真实形态：不应出现涨跌徽标，
      // 更不应把主数值再抄一遍当差额（回归用例）
      stubSignedState();
      applyDevStatsStub(DEVSTATS_STUB_ZERO_BASE);
      goPage('home');
      return 'home-devstats-zero-base';
    case 'home-devstats-error':
      stubSignedState();
      applyDevStatsStub(DEVSTATS_STUB_ERROR);
      goPage('home');
      return 'home-devstats-error';
    case 'home-devstats-expired':
      // 未登录态：区块给出去登录入口，而不是空白或假数据
      applyDevStatsStub(DEVSTATS_STUB_EXPIRED);
      goPage('home');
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
      goPage('dev');
      return 'dev';
    case 'templates':
      goPage('templates');
      return 'templates';
    case 'templates-stub': {
      // 三种来源 + 一种损坏形态：用于核对徽标、包数量文案与删除入口的有无。
      // 损坏条目的 packs 为空数组，是契约 4.1 的合法返回形态，不是异常数据。
      stubTemplatesState();
      goPage('templates');
      return 'templates-stub';
    }
    case 'templates-empty':
      state.templates = [];
      state.templatesError = '';
      state.templatesLoaded = true;
      renderTemplates();
      renderTemplateOptions();
      goPage('templates');
      return 'templates-empty';
    case 'templates-error':
      state.templates = [];
      state.templatesError = '业务内核未启动';
      state.templatesLoaded = true;
      renderTemplates();
      renderTemplateOptions();
      goPage('templates');
      return 'templates-error';
    case 'templates-dark':
      stubTemplatesState();
      applyTheme('dark');
      goPage('templates');
      return 'templates-dark';
    case 'dev-hover': {
      goPage('dev');
      const card = document.querySelector('.pcard');
      if (card) card.classList.add('ctx');
      return 'dev-hover';
    }
    case 'game':
      goPage('game');
      return 'game';
    case 'settings':
      goPage('settings');
      return 'settings';
    case 'modal-newproject':
      goPage('dev');
      openNewProjectModal();
      return 'modal-newproject';
    case 'modal-newproject-templates':
      // 模板下拉的「有可用模板」态：用于核对首项内置、来源后缀与损坏项被排除。
      // 来源后缀与卡片徽标是两套文案，必须分别核对。
      stubTemplatesState();
      goPage('dev');
      openNewProjectModal();
      return 'modal-newproject-templates';
    case 'modal-tplimport':
      stubTemplatesState();
      goPage('templates');
      openTemplateImportModal();
      return 'modal-tplimport';
    case 'modal-tplfromproject':
      stubTemplatesState();
      goPage('templates');
      openTemplateFromProjectModal();
      return 'modal-tplfromproject';
    case 'modal-importproject':
      goPage('dev');
      resetImportProject();
      openOverlay('modal-importproject');
      return 'modal-importproject';
    case 'modal-test':
      openTest(state.projects[0].id);
      return 'modal-test';
    case 'modal-world':
      openTest(state.projects[0].id);
      openWorldModal();
      return 'modal-world';
    case 'modal-export-project':
      // 导出弹窗（项目模式）：供截图/探针核对表单布局与默认文件名
      openExportModal({ mode: 'project', project: state.projects[0] });
      return 'modal-export-project';
    case 'modal-export-world': {
      // 导出弹窗（世界模式）：取第一个世界，没有则退回 stub，
      // 保证截图入口在任何数据状态下都能打开，不因数据空而失败。
      const firstWorld = state.worlds[0];
      if (!firstWorld) return 'modal-export-world:no-world';
      openExportModal({ mode: 'world', world: firstWorld });
      return 'modal-export-world';
    }
    case 'modal-download':
      goPage('game');
      openDownloadModal();
      return 'modal-download';
    case 'modal-login':
      openOverlay('modal-login');
      return 'modal-login';
    case 'login-challenge':
      // 等待安全验证态：真实 447 才有，这里给截图/探针一个确定性界面态。
      // 真实链路是 auth.changed 推送 challenge，所以走 applyAuthState 才与线上一致。
      applyAuthState({ state: 'challenge', user: null });
      openOverlay('modal-login');
      setLoginPhase('challenge');
      return 'login-challenge';
    case 'login-signed':
      // 已登录态：侧边栏与设置页账号区
      stubSignedState();
      goPage('settings');
      return 'login-signed';
    case 'login-expired':
      applyAuthState({
        state: 'expired',
        user: { nickname: '示例开发者', id: '10086', email: 'dev@example.com' }
      });
      goPage('settings');
      return 'login-expired';
    case 'modal-download-signed':
      // 已登录 + 有清单：版本选项、稳定指针区分、可下载按钮
      stubSignedState();
      goPage('game');
      openOverlay('modal-download');
      renderDownloadVersions();
      return 'modal-download-signed';
    case 'modal-download-progress':
      // 下载中：进度条 + 阶段文案 + 已下载/总量，按钮变「取消」
      stubSignedState();
      goPage('game');
      openOverlay('modal-download');
      renderDownloadVersions();
      state.download.running = true;
      renderDownloadProgress({
        stage: 'download',
        version: state.download.version,
        received: 486539264,
        total: 1593835520,
        fraction: 0.3053,
        message: ''
      });
      renderDownloadAction();
      return 'modal-download-progress';
    case 'modal-download-nostable':
      // 清单没有 stable_x64 时 stableVersion 为 null（契约 3.5 允许），
      // 界面必须如实说明，不能拿最新数值版本冒充稳定版
      stubSignedState();
      state.download.stableVersion = null;
      goPage('game');
      openOverlay('modal-download');
      renderDownloadVersions();
      return 'modal-download-nostable';
    case 'modal-download-error':
      // 清单拉取失败：明确提示，不显示假数据
      stubSignedState();
      state.download.packages = [];
      state.download.version = '';
      state.download.catalogState = 'error';
      state.download.catalogError = '账号不存在或当前无法登录，请确认账号后重试（ret=806）';
      goPage('game');
      openOverlay('modal-download');
      renderDownloadVersions();
      return 'modal-download-error';
    case 'dev-dark':
      applyTheme('dark');
      goPage('dev');
      return 'dev-dark';
    case 'appearance-dark':
      $('#setTheme').value = 'dark';
      applyTheme('dark');
      goPage('settings');
      $$('#settingsNav button').forEach((node) => {
        node.classList.toggle('active', node.dataset.pane === 'appearance');
      });
      $$('.pane').forEach((pane) => {
        pane.hidden = pane.id !== 'pane-appearance';
      });
      return 'appearance-dark';
    case 'appearance-light':
      $('#setTheme').value = 'light';
      applyTheme('light');
      goPage('settings');
      $$('#settingsNav button').forEach((node) => {
        node.classList.toggle('active', node.dataset.pane === 'appearance');
      });
      $$('.pane').forEach((pane) => {
        pane.hidden = pane.id !== 'pane-appearance';
      });
      return 'appearance-light';
    case 'collapsed':
      goPage('dev');
      setCollapsed(true);
      return 'collapsed';
    case 'sidebar-narrow':
      goPage('dev');
      setCollapsed(false);
      sidebarState.width = 168;
      applySidebarWidth();
      return 'sidebar-narrow';
    case 'sidebar-wide':
      goPage('dev');
      setCollapsed(false);
      sidebarState.width = 300;
      applySidebarWidth();
      return 'sidebar-wide';
    case 'sidebar-hover':
      goPage('dev');
      setCollapsed(false);
      sidebarState.width = 216;
      applySidebarWidth();
      document.querySelectorAll('.nav-item').forEach((node, i) => {
        if (i === 1) node.classList.add('force-hover');
      });
      return 'sidebar-hover';
    case 'settings-dev':
      goPage('settings');
      $$('#settingsNav button').forEach((node) => {
        node.classList.toggle('active', node.dataset.pane === 'dev');
      });
      $$('.pane').forEach((pane) => {
        pane.hidden = pane.id !== 'pane-dev';
      });
      return 'settings-dev';
    case 'tooltip': {
      goPage('dev');
      openNewProjectModal();
      const hint = document.querySelector('#modal-newproject .hint');
      if (hint) {
        const rect = hint.getBoundingClientRect();
        hint.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, clientX: rect.left, clientY: rect.top }));
      }
      return 'tooltip';
    }
    case 'settings-appearance':
      goPage('settings');
      $$('#settingsNav button').forEach((node) => {
        node.classList.toggle('active', node.dataset.pane === 'appearance');
      });
      $$('.pane').forEach((pane) => {
        pane.hidden = pane.id !== 'pane-appearance';
      });
      return 'settings-appearance';
    case 'settings-about':
      goPage('settings');
      $$('#settingsNav button').forEach((node) => {
        node.classList.toggle('active', node.dataset.pane === 'about');
      });
      $$('.pane').forEach((pane) => {
        pane.hidden = pane.id !== 'pane-about';
      });
      return 'settings-about';
    case 'menu':
      goPage('dev');
      openProjectMenu(state.projects[0], 420, 220, document.querySelector('.pcard'));
      return 'menu';
    default:
      return 'unknown';
  }
};

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', boot);
} else {
  boot();
}
