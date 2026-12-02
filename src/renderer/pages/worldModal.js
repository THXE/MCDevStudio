/**
 * 新建世界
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
      ctx.call('testModal', 'renderTestWorlds');
      ctx.call('home', 'renderHome');

      toast(`世界「${name}」已创建，首次测试时生成存档`);
    } catch (error) {
      toast(describeError(error), 'error');
    } finally {
      button.removeAttribute('aria-disabled');
    }
  });
}

export { initWorldModal };
export { openWorldModal };
