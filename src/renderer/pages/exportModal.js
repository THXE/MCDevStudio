/**
 * 导出弹窗（项目 / 世界共用）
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
import { ENGINE_OPTIONS } from '../data.js';
import { ILLEGAL_FOLDER, NS_RULE } from '../core/validation.js';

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
    parts.push(ctx.call('download', 'formatBytes', bytes));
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

export { initExportModal };
export { openExportModal };
export { requestCloseExport };
export { renderTestEngines };
export { renderTestMods };
