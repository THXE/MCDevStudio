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
  // 登录态：唯一来源是主进程 auth.status / auth:changed，前端不保存示例值
  auth: { state: 'anonymous', user: null },
  config: { ...CONFIG },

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

function resetImportProject() {
  importProbe = null;
  $('#ipPath').value = '';
  $('#ipName').value = '';
  $('#ipTitleInput').value = '';
  $('#ipNs').value = '';
  setFieldInvalid($('#ipPathField'), false);
  setFieldInvalid($('#ipNsField'), false);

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
  } catch (error) {
    $('#ipName').value = '';
    $('#ipTitleInput').value = '';
    $('#ipNs').value = '';

    displayImportProbeFailure();
    setFieldInvalid($('#ipPathField'), true);
    toast(describeError(error), 'error');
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

async function doImportProject() {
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
    toast(describeError(error), 'error');
  } finally {
    button.removeAttribute('aria-disabled');
  }
}

function initImportProjectModal() {
  $('#btnPickImportProject').addEventListener('click', pickImportProjectDir);
  $('#btnDoImportProject').addEventListener('click', doImportProject);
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
        toast(`用 VSCode 打开 ${project.folderName}`);
        break;
      case 'export':
        toast(`正在导出 ${project.displayName}`);
        break;
      case 'copy':
        duplicateProject(project);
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

function duplicateProject(project) {
  const suffix = ' 副本';
  let displayName = project.displayName + suffix;
  let folderName = project.folderName + 'Copy';
  let index = 2;
  while (state.projects.some((item) => item.folderName === folderName)) {
    displayName = `${project.displayName}${suffix} ${index}`;
    folderName = `${project.folderName}Copy${index}`;
    index += 1;
  }

  const copy = {
    ...project,
    id: `p-${Date.now().toString(36)}`,
    displayName,
    folderName,
    path: `${project.path}-copy`,
    pinned: false,
    updatedAt: new Date().toISOString()
  };

  state.projects.unshift(copy);
  renderProjects();
  renderHome();
  toast('已复制项目');
}

/* ============================================================
   游戏页
   ============================================================ */

function filteredGames() {
  if (state.gameFilter === 'ok') return state.games.filter((item) => item.status === 'ok');
  if (state.gameFilter === 'bad') return state.games.filter((item) => item.status !== 'ok');
  return state.games;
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
              const games = await api.refreshGames();
              state.games = games.map((g) => ({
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
              renderGames();
              renderHome();
              const fresh = state.games.find((g) => g.id === game.id);
              toast(
                fresh && fresh.status === 'ok'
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
              onOk: async () => {
                try {
                  await api.removeGame(game.id);
                  state.games = state.games.filter((node) => node.id !== game.id);
                  if (game.default && state.games.length > 0) {
                    state.games[0].default = true;
                    state.config.defaultGameId = state.games[0].id;
                  }
                  renderGames();
                  renderHome();
                  syncSettings();
                  toast('已移除配置');
                } catch (error) {
                  toast(describeError(error), 'error');
                }
              }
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

  $('#btnCheckAll').addEventListener('click', () => {
    toast('正在检查全部游戏环境');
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
          title: '导出世界',
          onclick: (event) => {
            event.stopPropagation();
            toast(`正在导出 ${world.displayName}`);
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
    $('#mtRunningText').textContent = `正在运行 ${name}（PID ${session.pid}）`;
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
        gameId: selectedGameId
      };
      renderTestRunning();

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
      state.games = games.map((g) => ({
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
      finishDownload();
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

function unsubscribeDownloadProgress() {
  if (!downloadProgressOff) return;
  downloadProgressOff();
  downloadProgressOff = null;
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

/** 安装完成：关弹窗、刷新游戏列表 */
async function finishDownload() {
  toast('游戏已安装完成', 'success');

  // 注意：**不在这里退订**。订阅是全局唯一的，退订后下一次下载就收不到进度。
  // 终态清理只做「收起悬浮球与面板」。
  closeOverlay('modal-download');
  closeDownloadPanel();
  speedSamples = [];
  lastSpeedSample = null;
  renderDownloadOrb();

  try {
    const games = await api.listGames();
    state.games = games.map((g) => ({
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
    authChangedOff = authApi.onChanged((payload) => applyAuthState(payload));
  }

  try {
    applyAuthState(await authApi.status());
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
  } else {
    state.download.packages = [];
    state.download.stableVersion = null;
    state.download.version = '';
    state.download.catalogState = 'idle';
    state.download.catalogError = '';
    renderDownloadVersions();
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
 */
function openNewProjectModal() {
  $('#npLocation').value = state.config.projectRoot || '';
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
      const created = await api.createProject({
        displayName,
        folderName,
        namespace,
        root: locationInput.value,
        type: $('#npType').value,
        template: $('#npTemplate').value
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
      toast(describeError(error), 'error');
    } finally {
      button.removeAttribute('aria-disabled');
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

const CAPTURE_KEYS = [
  { code: 119, label: 'F8' },
  { code: 120, label: 'F9' },
  { code: 118, label: 'F7' },
  { code: 117, label: 'F6' },
  { code: 121, label: 'F10' },
  { code: 122, label: 'F11' }
];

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
    event.preventDefault();
    event.stopPropagation();

    if (event.key === 'Escape') {
      stop();
      return;
    }

    const matched = CAPTURE_KEYS.find((item) => item.label === event.key);
    if (!matched) return;

    state.config.hotReloadKey = matched.code;
    state.config.hotReloadKeyLabel = matched.label;
    $('#mtLead').textContent = `热重载按键 ${matched.label}`;
    // 落盘失败不打断捕获流程
    api.setConfig({ hotReloadKey: matched.code }).catch(() => null);
    stop();
    toast(`热重载按键已改为 ${matched.label}`);
  };

  button.addEventListener('click', () => {
    if (capturing) {
      stop();
      return;
    }
    capturing = true;
    button.classList.add('capturing');
    button.textContent = '按下 F 键';
    window.addEventListener('keydown', onKey, true);
  });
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
  initProjectMenu();
  initGamePage();
  initTestModal();
  initWorldModal();
  initImportModal();
  initDownloadModal();
  initDownloadOrb();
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

    state.games = games.map((g) => ({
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

    // 若开测弹窗已打开，用最新数据重新填充，避免停在旧数据上
    const testOverlay = $('#modal-test');
    if (testOverlay && !testOverlay.hidden && state.test.projectId) {
      openTest(state.test.projectId);
    }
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

const HOTKEY_LABELS = {
  117: 'F6',
  118: 'F7',
  119: 'F8',
  120: 'F9',
  121: 'F10',
  122: 'F11'
};

function hotReloadLabel(code) {
  return HOTKEY_LABELS[code] || `键码 ${code}`;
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

/* 供截图/自动化调用 */
window.MC_TEST = function apply(target) {  switch (target) {
    case 'home':
      goPage('home');
      return 'home';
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
