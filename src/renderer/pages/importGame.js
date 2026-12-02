/**
 * 导入游戏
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

let importCandidates = [];

function initImportModal() {
  $('#btnPickImport').addEventListener('click', async () => {
    const picked = await window.mcdev?.dialog.selectDirectory({ title: '选择游戏目录' });
    if (!picked) return;

    $('#miPath').value = picked;

    const host = $('#miResult');
    host.innerHTML = '';
    host.append(el('div', { class: 'subform-empty', text: '正在识别…' }));

    try {
      // 先尝试作为安装根目录扫描；扫不到再当作单版本目录
      let candidates = [];
      try {
        candidates = await api.scanGames(picked);
      } catch {
        candidates = [];
      }

      if (candidates.length === 0) {
        // 当作单个版本目录处理
        const single = await api.importGame(picked).catch(() => null);
        if (single) {
          importCandidates = [
            {
              version: single.version,
              path: single.path,
              status: single.status,
              note: single.status === 'ok' ? '完整' : '缺少必要文件'
            }
          ];
        }
      } else {
        importCandidates = candidates.map((g) => ({
          version: g.version,
          path: g.path,
          status: g.status,
          note: g.status === 'ok' ? '完整' : '缺少必要文件'
        }));
      }

      host.innerHTML = '';

      if (importCandidates.length === 0) {
        host.append(el('div', { class: 'subform-empty', text: '未在该目录下识别到游戏版本' }));
        $('#btnDoImport').setAttribute('aria-disabled', 'true');
        return;
      }

      importCandidates.forEach((item) => {
        host.append(
          el('div', { class: 'subrow' }, [
            el('span', { class: 'radio' }),
            el('span', { text: item.version }),
            el('span', {
              class: `badge ${item.status === 'ok' ? 'ok' : 'warn'}`,
              style: 'margin-left:auto',
              text: item.note
            })
          ])
        );
      });

      $('#btnDoImport').removeAttribute('aria-disabled');
      toast(`识别到 ${importCandidates.length} 个版本`);
    } catch (error) {
      host.innerHTML = '';
      host.append(el('div', { class: 'subform-empty', text: describeError(error) }));
      $('#btnDoImport').setAttribute('aria-disabled', 'true');
    }
  });

  $('#btnDoImport').addEventListener('click', async () => {
    if (importCandidates.length === 0) return;

    const button = $('#btnDoImport');
    button.setAttribute('aria-disabled', 'true');

    try {
      let imported = 0;
      for (const candidate of importCandidates) {
        await api.importGame(candidate.path);
        imported += 1;
      }

      // 重新拉取列表，确保与内核一致
      const games = await api.listGames();
      state.games = ctx.call('game', 'mapGames', games);

      closeOverlay('modal-import');
      ctx.call('game', 'renderGames');
      ctx.call('home', 'renderHome');
      ctx.call('settings', 'syncSettings');
      toast(`已导入 ${imported} 个游戏版本`);
    } catch (error) {
      toast(describeError(error), 'error');
    } finally {
      button.removeAttribute('aria-disabled');
    }
  });
}

export { initImportModal };
