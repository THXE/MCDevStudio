/**
 * 开发页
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
import { CONFIG } from '../data.js';
import { ILLEGAL_FOLDER, NS_RULE } from '../core/validation.js';
import { keyLabel, virtualKeyOf } from '../keys.js';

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
            ctx.call('testModal', 'openTest', project.id);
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
      ctx.call('testModal', 'openTest', project.id);
    });

    card.addEventListener('dblclick', () => ctx.call('testModal', 'openTest', project.id));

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
      ctx.call('home', 'renderHome');
      ctx.call('navigation', 'goPage', 'dev');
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
    ctx.call('home', 'renderHome');
    ctx.call('navigation', 'goPage', 'dev');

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
        ctx.call('projectConfig', 'openConfig', project);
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
        ctx.call('exportModal', 'openExportModal', { mode: 'project', project });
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
              ctx.call('home', 'renderHome');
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
              ctx.call('home', 'renderHome');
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

export { initDevPage };
export { initProjectMenu };
export { initImportProjectModal };
export { renderProjects };
export { openProjectMenu };
export { resetImportProject };
