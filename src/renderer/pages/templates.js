/**
 * 模板页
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
import { ILLEGAL_FOLDER, NS_RULE } from '../core/validation.js';
import { keyLabel, virtualKeyOf } from '../keys.js';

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
  if (probe.shotStubData) return state.templates;
  try {
    const result = await api.listTemplates();
    // 请求是在覆盖生效**之前**发出去的，响应回来时可能已经有覆盖数据了。
    if (probe.shotStubData) return state.templates;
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
    ctx.call('navigation', 'goPage', 'templates');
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
    ctx.call('navigation', 'goPage', 'templates');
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

export { initTemplatesPage };
export { renderTemplates };
export { renderTemplateOptions };
export { loadTemplates };
export { syncTemplateAvailability };
export { openTemplateImportModal };
export { openTemplateFromProjectModal };
