/**
 * 从业务内核加载真实数据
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
import { PROJECTS, WORLDS, CONFIG } from '../data.js';
import { keyLabel } from '../keys.js';
import { ILLEGAL_FOLDER, NS_RULE } from '../core/validation.js';
import { loadColorSchemes } from '../core/appearance.js';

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
    // 外观：字体与配色方案
    state.config.uiFont = config.uiFont || '';
    state.config.monoFont = config.monoFont || '';
    state.config.colorScheme = config.colorScheme || config.theme || 'light';

    // 落盘的设置要在启动时真正套用，否则重启后 UI 回到默认（配色/字体/动效）。
    // 配色方案目录可能在上次运行后新增了文件，这里重新扫描一次再应用，
    // 保证「改了 themes 目录 → 重启 → 生效」这条路径可靠。
    await loadColorSchemes();
    ctx.call('settings', 'applyTheme', state.config.colorScheme);
    ctx.call('settings', 'applyMotionPreference', state.config.reduceMotion);
    ctx.call('settings', 'applyFontsFromConfig');

    state.games = ctx.call('game', 'mapGames', games);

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

    ctx.call('settings', 'syncSettings');
    ctx.call('home', 'renderHome');
    ctx.call('dev', 'renderProjects');
    ctx.call('game', 'renderGames');
    ctx.call('download', 'renderDownloadVersions');
    $('#mdRoot').value = state.config.gameInstallRoot || '';
    $('#setGameRoot').value = state.config.gameInstallRoot || '';
    // 安装根目录可能在配置里，下载按钮的可用性要跟着重算
    ctx.call('download', 'renderDownloadAction');

    // 模板与项目同步刷新时机（契约 6.4）：两者都在启动时拉一次，
    // 之后任何增删再各自重拉。模板失败不阻塞项目/游戏显示，故单独走一条链路。
    ctx.call('templates', 'loadTemplates');

    // 若开测弹窗已打开，用最新数据重新填充，避免停在旧数据上
    const testOverlay = $('#modal-test');
    if (testOverlay && !testOverlay.hidden && state.test.projectId) {
      ctx.call('testModal', 'openTest', state.test.projectId);
    }

    // 截图覆盖数据可能被内核回来的真实数据盖掉：内核是异步的，
    // 截图脚本调用 MC_SHOT_STUB 的时刻未必晚于 loadFromCore。
    // 这里再应用一次，保证截图里始终是覆盖后的数据。
    if (probe.shotStubData) ctx.call('probeState', 'applyShotStubData');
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

function hotReloadLabel(code) {
  return keyLabel(code);
}

export { loadFromCore };
export { hotReloadLabel };
