/**
 * 开测弹窗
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
  ctx.call('exportModal', 'renderTestMods');
  ctx.call('exportModal', 'renderTestEngines');

  $('#mtPlayer').value = state.test.playerName;
  $('#mtSkin').value = state.test.skin;

  ctx.call('testSession', 'renderTestRunning');
  openOverlay('modal-test');

  // 弹窗打开期间持续核对运行态：游戏可能自己退出，界面不能一直停在「运行中」
  ctx.call('testSession', 'startTestPolling');

  // 弹窗先用已知状态渲染，再与内核核对一次真实会话
  ctx.call('testSession', 'refreshTestSession');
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
      onclick: () => ctx.call('worldModal', 'openWorldModal')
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
  ctx.call('exportModal', 'openExportModal', { mode: 'world', world });
}

export { openTest };
export { renderTestWorlds };
