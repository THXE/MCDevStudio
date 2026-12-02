/**
 * 项目配置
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
      ctx.call('dev', 'renderProjects');
      ctx.call('home', 'renderHome');
      toast('配置已保存');
    } catch (error) {
      toast(describeError(error), 'error');
    }
  });
}

export { initConfigModal };
export { openConfig };
