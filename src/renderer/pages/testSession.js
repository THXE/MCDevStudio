/**
 * 测试运行态：同一时间只允许一个测试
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
    ctx.call('exportModal', 'renderTestEngines');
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
        toast(`游戏内按 ${ctx.call('loadCore', 'hotReloadLabel', result.hotReloadKey)} 重载脚本`);
      }

      // 打开日志窗口。跟随本次测试会话：游戏退出后窗口自动关闭。
      window.setTimeout(() => {
        window.mcdev?.log.open({ followSession: true });
      }, 600);

      ctx.call('home', 'renderHome');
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

export { initTestModal };
export { refreshTestSession };
export { renderTestRunning };
export { stopTestPolling };
export { startTestPolling };
