/* ============================================================
   app.js — 主窗口渲染与交互
   ============================================================ */

import {
  GAME_VERSIONS,
  PROJECTS,
  WORLDS,
  CONFIG,
  DOWNLOAD_VERSIONS,
  AUTH,
  ENGINE_OPTIONS,
  RUNTIME
} from './data.js';

import {
  $,
  $$,
  el,
  icon,
  timeAgo,
  formatDateTime,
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
  auth: { ...AUTH },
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

  // 下载
  download: {
    version: DOWNLOAD_VERSIONS[0].id,
    running: false,
    percent: 0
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
   ============================================================ */

function renderDownloadVersions() {
  const select = $('#mdVersion');
  select.innerHTML = '';

  DOWNLOAD_VERSIONS.forEach((item) => {
    select.append(
      el('option', { value: item.id }, [`${item.version}  ${formatSize(item.sizeMb)}`])
    );
  });

  select.value = state.download.version;
  updateDownloadHint();

  const signed = state.auth.state === 'signed';
  $('#btnStartDownload').toggleAttribute('aria-disabled', !signed || !state.config.gameInstallRoot);
  $('#mdNotice').classList.toggle('hidden', signed);
}

function updateDownloadHint() {
  const item = DOWNLOAD_VERSIONS.find((v) => v.id === state.download.version);
  if (!item) return;
  $('#mdVersionHint').textContent =
    `发布于 ${formatDateTime(item.publishedAt)}，${item.clientType === 'haldra' ? 'RenderDragon 客户端' : 'OpenGL 客户端'}`;
}

function initDownloadModal() {
  $('#mdVersion').addEventListener('change', (event) => {
    state.download.version = event.target.value;
    updateDownloadHint();
  });

  $('#btnPickDownloadRoot').addEventListener('click', async () => {
    const picked = await window.mcdev?.dialog.selectDirectory({ title: '选择游戏安装根目录' });
    if (!picked) return;
    state.config.gameInstallRoot = picked;
    $('#mdRoot').value = picked;
    $('#setGameRoot').value = picked;
    $('#btnStartDownload').toggleAttribute('aria-disabled', state.auth.state !== 'signed');
  });

  $('#btnStartDownload').addEventListener('click', () => {
    if (state.auth.state !== 'signed') {
      closeOverlay('modal-download');
      openOverlay('modal-login');
      toast('下载游戏需要先登录开发者账号', 'error');
      return;
    }

    if (!state.config.gameInstallRoot) {
      toast('请先选择安装根目录', 'error');
      return;
    }

    toast('已开始下载，进度会显示在列表里');
    closeOverlay('modal-download');
  });
}

/* ============================================================
   登录
   ============================================================ */

function initLoginModal() {
  const account = $('#mlAccount');
  const password = $('#mlPassword');
  const agree = $('#mlAgree');
  const submit = $('#btnDoLogin');

  const refresh = () => {
    const ready = account.value.trim() !== '' && password.value !== '' && agree.checked;
    submit.toggleAttribute('aria-disabled', !ready);
  };

  [account, password, agree].forEach((node) => {
    node.addEventListener('input', refresh);
    node.addEventListener('change', refresh);
  });

  const ime = createImeGuard();
  ime.attach(password);
  ime.attach(account);

  const doSubmit = () => {
    if (submit.hasAttribute('aria-disabled')) return;
    if (ime.isComposing()) return;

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

    submit.textContent = '登录中…';
    submit.setAttribute('aria-disabled', 'true');

    // 接入 sidecar 后由 auth.login 真实返回驱动
    window.setTimeout(() => {
      submit.textContent = '登录';
      refresh();
      toast('账号登录需要连接开发者平台接口', 'error');
    }, 900);
  };

  submit.addEventListener('click', doSubmit);

  [account, password].forEach((node) => {
    node.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter') return;
      if (ime.isComposing()) return;
      event.preventDefault();
      doSubmit();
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

  $('#btnLogin').addEventListener('click', () => openOverlay('modal-login'));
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
      state.auth = { state: 'anonymous', user: null };
      syncAccount();
      toast('已退出登录');
    } else {
      openOverlay('modal-login');
    }
  });
}

function syncAccount() {
  const signed = state.auth.state === 'signed';
  const user = state.auth.user;

  $('#sideUserName').textContent = signed && user ? user.nickname : '未登录';
  $('#sideUserState').textContent = signed ? '开发者账号' : '登录后可下载游戏';
  $('#sideUserDot').className = `dot ${signed ? 'ok' : ''}`;
  $('#sideAvatar').textContent = signed && user ? user.nickname.slice(0, 1) : '未';

  $('#accountName').textContent = signed && user ? user.nickname : '未登录';
  $('#accountSub').textContent = signed && user ? `开发者 ID ${user.id}` : '登录后可下载游戏版本';
  $('#accountAvatar').textContent = signed && user ? user.nickname.slice(0, 1) : '未';
  $('#btnLogin').textContent = signed ? '切换' : '登录';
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
    state.auth = { state: 'anonymous', user: null };
    syncAccount();
    toast('本地登录凭据已清除');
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
      else if (target === 'modal-download') renderDownloadVersions();
      else openOverlay(target);
      return;
    }

    const closer = event.target.closest('[data-close]');
    if (closer) {
      const overlay = closer.closest('.overlay');
      closeOverlay(overlay);
      // 开测弹窗关掉后没必要继续核对运行态
      if (overlay && overlay.id === 'modal-test') stopTestPolling();
    }
  });

  $$('.overlay').forEach((overlay) => {
    overlay.addEventListener('mousedown', (event) => {
      if (event.target === overlay) {
        closeOverlay(overlay);
        if (overlay.id === 'modal-test') stopTestPolling();
      }
    });
  });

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

  // 先用示例数据渲染一次，避免首屏空白；随后用内核真实数据覆盖
  syncAccount();
  syncSettings();
  renderHome();
  renderProjects();
  renderGames();
  renderDownloadVersions();
  $('#mdRoot').value = state.config.gameInstallRoot || '';
  $('#setGameRoot').value = state.config.gameInstallRoot || '';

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
    state.config.gameInstallRoot = config.gameInstallRoot || '';
    state.config.defaultGameId = config.defaultGameId || null;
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

    syncSettings();
    renderHome();
    renderProjects();
    renderGames();
    renderDownloadVersions();
    $('#mdRoot').value = state.config.gameInstallRoot || '';
    $('#setGameRoot').value = state.config.gameInstallRoot || '';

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
      renderDownloadVersions();
      openOverlay('modal-download');
      return 'modal-download';
    case 'modal-login':
      openOverlay('modal-login');
      return 'modal-login';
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
