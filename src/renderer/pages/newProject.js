/**
 * 新建项目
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
import { keyLabel, virtualKeyOf } from '../keys.js';

/**
 * 打开新建项目弹窗。
 * 「存放位置」每次都用设置里的默认项目目录重置，弹窗内的点选只作用于本次。
 * 模板下拉同时按最新 state.templates 重建：模板可能在弹窗上次关闭后被导入或删除，
 * 复用旧选项会让用户提交一个已不存在的模板 id。
 */
function openNewProjectModal() {
  $('#npLocation').value = state.config.projectRoot || '';
  ctx.call('templates', 'renderTemplateOptions');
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
      ctx.call('templates', 'syncTemplateAvailability');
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
      ctx.call('dev', 'renderProjects');
      ctx.call('home', 'renderHome');
      ctx.call('navigation', 'goPage', 'dev');
      toast(`项目「${displayName}」已创建`);

      titleInput.value = '';
      nameInput.value = '';
      nameInput.dataset.touched = '';
    } catch (error) {
      toast(humanError(error), 'error');
    } finally {
      // 不用无条件删 aria-disabled：模板全损坏时按钮必须保持禁用，
      // 这里交回给唯一的状态推导函数，避免两处各自维护同一属性。
      ctx.call('templates', 'syncTemplateAvailability');
    }
  });
}

export { initNewProjectModal };
export { openNewProjectModal };
