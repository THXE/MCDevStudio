/**
 * 游戏页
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
import { PROJECTS, CONFIG } from '../data.js';
import { ILLEGAL_FOLDER, NS_RULE } from '../core/validation.js';
import { keyLabel, virtualKeyOf } from '../keys.js';

function filteredGames() {
  if (state.gameFilter === 'ok') return state.games.filter((item) => item.status === 'ok');
  if (state.gameFilter === 'bad') return state.games.filter((item) => item.status !== 'ok');
  return state.games;
}

/**
 * 把内核 game.list / game.refresh 返回的条目映射成界面模型。
 *
 * 显式逐字段映射而不是整体透传：内核会陆续加字段（例如 download.commit
 * 现在会带 registered），界面只认识自己渲染的那几项，多余的字段不进 state，
 * 免得将来某处不小心按「有字段就算有功能」去用。
 */
function mapGames(games) {
  return games.map((g) => ({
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
}

/**
 * 重新检查全部游戏环境，返回刷新后的 state.games。
 *
 * 「检查全部」与每行的「重新检查」是同一件事，只是一次看 N 行还是 1 行，
 * 所以抽成公共函数：两处各写一份必然会在某次改动后不同步（之前「检查全部」
 * 就只是个 toast，什么也没检查）。
 */
async function recheckGames() {
  const games = await api.refreshGames();
  state.games = mapGames(games);
  renderGames();
  ctx.call('home', 'renderHome');
  ctx.call('settings', 'syncSettings');
  return state.games;
}

/**
 * 移除一个已登记的游戏版本（从列表移除配置，不动磁盘文件）。
 *
 * force 语义与内核 game.remove 对齐：
 *   false（默认）→ 若该版本仍被项目引用，内核返回 Conflict，这里转成二次确认；
 *   true         → 用户已被告知影响，重试时带 force，内核清掉项目的版本绑定后移除。
 */

/**
 * 【重要背景：为什么这里靠字符串匹配，而不是 error.kind】
 *
 * 内核的 Conflict 错误里其实带了结构化信息
 * （error.data = { kind: 'Conflict', projects: [...] }，见 core/src/route.rs
 * 的 game.remove 分支），但**这些字段到不了渲染层**。
 *
 * 原因：主进程把内核错误原样 throw 出 IPC handler 时，Electron 只把
 * Error.message 序列化过来。自定义挂在 error 上的 kind / code / data
 * 在跨进程时全部丢失，渲染进程拿到的 Error 上这些键根本不存在。
 *
 * 实测确认（Electron 45.4.1，最小复现：handler 里 throw 一个带
 * kind='Conflict'、data={projects:[...]} 的 Error）：
 *   渲染侧 error.message = "Error invoking remote method 'x': Error: 该版本正被..."
 *   error.kind === undefined        → true
 *   error.data === undefined        → true
 *   Object.keys(error).length       → 0
 * （同一实验里消息正文与其中的中文项目名都完好，只有自定义属性丢了。）
 *
 * 因此 P1-5 的前端只能退一步，用内核那条**固定措辞**的消息前缀来识别
 * Conflict。这是个脆弱点，后人必须知道：
 *   - 它依赖 core/src/route.rs 里那句「该版本正被以下项目引用：…」不被改写；
 *   - 内核若改了文案，这里会静默退化成普通的错误 toast（不会误删数据，
 *     但用户看不到二次确认）；
 *   - 根治办法是让主进程把错误包成结构化返回值（例如 { ok:false, kind, data, message }）
 *     再交给渲染层，那需要改主进程通道，不在本层职责内。
 *
 * 注：本文件其他位置的 error.kind 判断（如 test.stop 的 Conflict）同样不可靠，
 * 属于同一历史包袱，本轮只修 game.remove 这一条真正影响数据安全的路径。
 */
function removeGameConfig(game, { force = false } = {}) {
  return api.removeGame(game.id, force).then(() => {
    state.games = state.games.filter((node) => node.id !== game.id);
    renderGames();
    ctx.call('home', 'renderHome');
    // 默认版本顺延由内核负责（它只挑 status 为 ok 的版本，全坏才留空），
    // 前端原来在这里乐观地把 state.games[0] 设成默认，会和内核选出不同的版本，
    // 界面上「默认」徽标与设置页下拉就对不上。这里以内核结果为准重拉一次。
    return api.getConfig().then((config) => {
      state.config.defaultGameId = config.defaultGameId || null;
      state.games.forEach((node) => {
        node.default = node.id === state.config.defaultGameId;
      });
      renderGames();
      ctx.call('home', 'renderHome');
      ctx.call('settings', 'syncSettings');
      toast('已移除配置');
    });
  }).catch((error) => {
    // 识别依据是消息前缀而非 error.kind —— 原因见上方【重要背景】注释块。
    if (!force && String(error && error.message).includes('该版本正被以下项目引用')) {
      const names = referencedProjectNames(error.message);
      askConfirm({
        title: '版本仍被项目引用',
        body:
          `${names || '部分项目'}仍绑定着 ${game.version}。` +
          '继续移除会清除这些项目的版本绑定，下次开测需要重新指定版本；' +
          '磁盘上的游戏文件不会被删除。',
        okLabel: '仍要移除',
        danger: true,
        onOk: () => removeGameConfig(game, { force: true })
      });
      return;
    }
    toast(describeError(error), 'error');
  });
}

/**
 * 从内核的 Conflict 消息里抠出项目名。
 *
 * 消息格式固定为「该版本正被以下项目引用：A、B。继续移除将清除…」（route.rs），
 * 但 error.data.projects 到不了渲染层（原因见 removeGameConfig 上方的
 * 【重要背景】注释块），只能从这条消息里取。
 * 取不到时返回空串，由调用方退化成「部分项目」，不会因此编造项目名。
 *
 * 实测：真实内核消息经 IPC 后正则仍能命中，取到「引用检查项目」这样的完整名称。
 */
function referencedProjectNames(message) {
  const match = /该版本正被以下项目引用：([^。]+)/.exec(String(message || ''));
  return match ? match[1].trim() : '';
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
                  ctx.call('home', 'renderHome');
                  ctx.call('settings', 'syncSettings');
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
              // 单行重新检查：只关心这一个版本的结果
              const fresh = await recheckGames();
              const item = fresh.find((g) => g.id === game.id);
              toast(
                item && item.status === 'ok'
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
              // 先过一道普通确认，再交给 removeGameConfig：
              // 若内核回 Conflict（版本仍被项目引用），它会在 catch 里换成
              // 一个列出项目名、主按钮为危险色的二次确认，用户始终知情。
              onOk: () => removeGameConfig(game)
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

  // 「检查全部」是真实执行：与每行的「重新检查」共用 recheckGames()，
  // 一次重扫全部已登记环境并回填 state。按钮在请求期间禁用，避免堆叠多次扫描。
  $('#btnCheckAll').addEventListener('click', async () => {
    const button = $('#btnCheckAll');
    button.setAttribute('aria-disabled', 'true');
    try {
      await recheckGames();
      const bad = state.games.filter((item) => item.status !== 'ok').length;
      toast(
        bad === 0
          ? `已检查 ${state.games.length} 个环境，全部可用`
          : `已检查 ${state.games.length} 个环境，${bad} 个需要处理`,
        bad === 0 ? 'success' : 'info'
      );
    } catch (error) {
      toast(describeError(error), 'error');
    } finally {
      button.removeAttribute('aria-disabled');
    }
  });
}

export { initGamePage };
export { renderGames };
export { mapGames };
