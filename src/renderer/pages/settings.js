/**
 * 设置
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
import {
  applyColorScheme,
  applyFonts,
  applyMotionPreference as applyMotion,
  listColorSchemes,
  loadColorSchemes,
  pushAppearance
} from '../core/appearance.js';

function syncSettings() {
  const gameSelect = $('#setDefaultGame');
  gameSelect.innerHTML = '';
  state.games.forEach((game) => {
    gameSelect.append(
      el('option', { value: game.id }, [game.version + (game.status === 'ok' ? '' : '（不可用）')])
    );
  });
  gameSelect.value = state.config.defaultGameId || '';

  $('#setGameRoot').value = state.config.gameInstallRoot || '';
  $('#setProjectRoot').value = state.config.projectRoot || '';
  $('#setAutoCheck').checked = state.config.autoCheckGames;
  $('#setKeepLogin').checked = state.config.keepLogin;
  $('#setReloadNotify').checked = state.config.reloadNotify;
  $('#setLogFilter').checked = state.config.logFilter;
  $('#setReduceMotion').checked = state.config.reduceMotion;
  $('#setUiFont').value = state.config.uiFont || '';
  $('#setMonoFont').value = state.config.monoFont || '';
  $('#setReloadKey').textContent = state.config.hotReloadKeyLabel;

  renderColorSchemeOptions();
}

/**
 * 渲染配色方案下拉。
 *
 * 列表 = 内置 light/dark + 用户 themes 目录里的方案。
 * 当前方案若不在列表里（文件被删），补一个占位项，让用户看到真实状态
 * 而不是下拉默默跳到别的方案。
 */
function renderColorSchemeOptions() {
  const select = $('#setColorScheme');
  if (!select) return;

  const schemes = listColorSchemes();
  const current = state.config.colorScheme || state.config.theme || 'light';
  const known = schemes.some((item) => item.id === current);

  select.innerHTML = '';
  for (const item of schemes) {
    select.append(el('option', { value: item.id }, [item.label]));
  }
  if (!known) {
    select.append(el('option', { value: current }, [`${current}（不可用）`]));
  }
  select.value = current;
}

/**
 * 主题与动效偏好统一由主进程持有，切换后广播给所有窗口
 * （日志子窗口、后续可能出现的其它窗口都会同步）。
 */

function applyTheme(colorSchemeId) {
  applyColorScheme(colorSchemeId, state.config);
  pushAppearance(state.config);
}

function applyMotionPreference(reduce) {
  applyMotion(reduce, state.config);
  pushAppearance(state.config);
}

/**
 * 字体改动：应用到本窗口，提交时才同步给其它窗口与落盘。
 *
 * @param {boolean} persist 是否提交（输入过程中只做本地预览）
 */
function applyFontSettings(persist) {
  state.config.uiFont = $('#setUiFont').value.trim();
  state.config.monoFont = $('#setMonoFont').value.trim();
  applyFonts(state.config);

  if (!persist) return;

  pushAppearance(state.config);
  api
    .setConfig({ uiFont: state.config.uiFont, monoFont: state.config.monoFont })
    .catch(() => null);
}

/**
 * 按当前 state.config 重新应用字体。
 *
 * 供 loadCore 在内核配置到达后调用——启动时 boot 用的是示例数据里的默认值，
 * 真实字体偏好要等 `core.config.get` 返回后才拿到，那时需要再套用一次。
 */
function applyFontsFromConfig() {
  applyFonts(state.config);
  pushAppearance(state.config);
}

function initSettings() {
  $('#settingsNav').addEventListener('click', (event) => {
    const btn = event.target.closest('button[data-pane]');
    if (!btn) return;
    $$('#settingsNav button').forEach((node) => node.classList.toggle('active', node === btn));
    $$('.pane').forEach((pane) => {
      pane.hidden = pane.id !== `pane-${btn.dataset.pane}`;
    });
  });

  $('#setDefaultGame').addEventListener('change', async (event) => {
    const id = event.target.value;
    try {
      await api.setConfig({ defaultGameId: id });
      state.config.defaultGameId = id;
      state.games.forEach((game) => {
        game.default = game.id === id;
      });
      ctx.call('game', 'renderGames');
      ctx.call('home', 'renderHome');
      toast('默认版本已更新');
    } catch (error) {
      toast(describeError(error), 'error');
    }
  });

  $('#btnPickGameRoot').addEventListener('click', async () => {
    const picked = await window.mcdev?.dialog.selectDirectory({ title: '选择游戏安装根目录' });
    if (!picked) return;
    try {
      await api.setConfig({ gameInstallRoot: picked });
      state.config.gameInstallRoot = picked;
      $('#setGameRoot').value = picked;
      $('#mdRoot').value = picked;

      // 目录变更后自动扫描一次，提示能识别到多少版本
      const found = await api.scanGames(picked).catch(() => []);
      toast(
        found.length > 0
          ? `安装目录已更新，识别到 ${found.length} 个版本`
          : '安装目录已更新，暂未识别到游戏版本'
      );
    } catch (error) {
      toast(describeError(error), 'error');
    }
  });

  $('#setAutoCheck').addEventListener('change', async (event) => {
    state.config.autoCheckGames = event.target.checked;
    await api.setConfig({ autoCheckGames: event.target.checked }).catch(() => null);
  });
  $('#btnPickDefaultProjectRoot').addEventListener('click', async () => {
    const picked = await window.mcdev?.dialog.selectDirectory({ title: '选择默认项目目录' });
    if (!picked) return;
    try {
      await api.setConfig({ projectRoot: picked });
      state.config.projectRoot = picked;
      $('#setProjectRoot').value = picked;
      toast('默认项目目录已更新');
    } catch (error) {
      toast(describeError(error), 'error');
    }
  });

  $('#setKeepLogin').addEventListener('change', (event) => {
    state.config.keepLogin = event.target.checked;
    api.setConfig({ keepLogin: event.target.checked }).catch(() => null);
  });

  $('#setReloadNotify').addEventListener('change', (event) => {
    state.config.reloadNotify = event.target.checked;
    api.setConfig({ reloadNotify: event.target.checked }).catch(() => null);
  });

  $('#setLogFilter').addEventListener('change', (event) => {
    state.config.logFilter = event.target.checked;
    api.setConfig({ logFilter: event.target.checked }).catch(() => null);
  });

  $('#setColorScheme').addEventListener('change', (event) => {
    const id = event.target.value;
    applyTheme(id);
    // 设置属次要操作：落盘失败不打断界面，内存态已生效
    api
      .setConfig({ colorScheme: id, theme: state.config.theme })
      .catch(() => null);
  });

  // 重新扫描 themes 目录：用户刚往里放了文件，不必重启软件
  $('#btnRescanSchemes').addEventListener('click', async () => {
    try {
      const schemes = await loadColorSchemes();
      renderColorSchemeOptions();
      // 方案文件更新后，当前方案的颜色可能已变，重放一次
      applyColorScheme(state.config.colorScheme, state.config);
      pushAppearance(state.config);
      toast(`已扫描到 ${schemes.length} 个自定义配色方案`);
    } catch (error) {
      toast(describeError(error), 'error');
    }
  });

  // 打开 themes 目录：用户要往里放 .json 文件
  $('#btnOpenSchemesDir').addEventListener('click', async () => {
    try {
      const result = await window.mcdev?.theme?.list();
      const dir = result && result.dir;
      if (!dir) throw new Error('无法定位配色方案目录');
      await window.mcdev?.theme?.openDir({ dir });
    } catch (error) {
      toast(describeError(error), 'error');
    }
  });

  // 字体：输入时只在本窗口实时预览（不发 IPC，避免每敲一个字符就推一次）；
  // change 在失焦且值有变时触发，那时才落盘并同步给其它窗口。
  $('#setUiFont').addEventListener('input', () => applyFontSettings(false));
  $('#setMonoFont').addEventListener('input', () => applyFontSettings(false));
  for (const id of ['#setUiFont', '#setMonoFont']) {
    $(id).addEventListener('change', () => applyFontSettings(true));
    $(id).addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        applyFontSettings(true);
        event.target.blur();
      }
    });
  }

  $('#setReduceMotion').addEventListener('change', (event) => {
    state.config.reduceMotion = event.target.checked;
    applyMotionPreference(event.target.checked);
    api.setConfig({ reduceMotion: event.target.checked }).catch(() => null);
  });

  $('#btnClearAuth').addEventListener('click', () => {
    if (state.auth.state === 'anonymous') return;
    ctx.call('login', 'logout');
  });

  initKeyCapture();
}

/* ---------- 热重载键位捕获 ---------- */

/**
 * 捕获任意**单个**按键并落盘（PRD 6.4）。
 *
 * 只接受单键而不是组合键：游戏侧 `OnKeyPressInGame` 只给一个键码，
 * 组合键需要软件自己维护修饰键时序、窗口失焦与重复按下，不可靠。
 *
 * 拒收的按键分三类，各有理由：
 * - 修饰键本身（Shift / Ctrl / Alt）：它是组合键成分，单独绑定没有意义；
 * - 按住修饰键时按下的键：那是组合键，游戏侧收不到组合语义；
 * - 输入法组字中的按键：`keyCode` 会变成 229，不代表用户想绑的物理键。
 *
 * 录制语义对齐已被验证过的一套约束（参考 MCDevHelper）：
 * 只认按下、忽略长按重复（`event.repeat`）、Esc 取消。
 */
function initKeyCapture() {
  const button = $('#setReloadKey');
  let capturing = false;

  const stop = () => {
    capturing = false;
    button.classList.remove('capturing');
    button.textContent = state.config.hotReloadKeyLabel;
    window.removeEventListener('keydown', onKey, true);
  };

  const onKey = (event) => {
    // 捕获态吞掉全部按键：否则 Space 会滚动页面、Tab 会跳焦点、
    // 单字母会触发全局快捷键，录制过程会被这些副作用打断。
    event.preventDefault();
    event.stopPropagation();

    if (event.key === 'Escape') {
      stop();
      toast('已取消按键录入');
      return;
    }

    const code = virtualKeyOf(event);
    if (code === null) {
      // 明确告诉用户为什么没录上，而不是静默无反应。
      // 判断顺序很重要：组合键里 event.key 是「被按的那个键」（如 Ctrl+R 的 'r'），
      // 先判修饰键本身会把组合键误报成「该键不可用」。
      if (isModifierKey(event) || hasModifier(event)) {
        button.textContent = '按单键，不支持组合键';
      } else if (!event.repeat) {
        // 长按重复无需提示，否则提示会一直闪
        button.textContent = '该键不可用作热重载键';
      }
      return;
    }

    const label = keyLabel(code);
    state.config.hotReloadKey = code;
    state.config.hotReloadKeyLabel = label;
    syncReloadKeyDisplays();

    // 落盘失败不打断捕获流程，但要让用户知道没保存成功
    api
      .setConfig({ hotReloadKey: code })
      .then(() => toast(`热重载按键已改为 ${label}`))
      .catch(() => toast('热重载按键未能保存，请重试', 'error'));

    stop();
  };

  button.addEventListener('click', () => {
    if (capturing) {
      stop();
      return;
    }
    capturing = true;
    button.classList.add('capturing');
    button.textContent = '按下任意单键';
    window.addEventListener('keydown', onKey, true);
  });
}

/** 是否是「修饰键本身」——这类键不能作为单键绑定 */
function isModifierKey(event) {
  return ['Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'AltGraph'].includes(
    event.key
  );
}

/** 是否按住了修饰键（即组合键） */
function hasModifier(event) {
  return Boolean(event.ctrlKey || event.altKey || event.metaKey || event.shiftKey);
}

/** 把当前键位同步到所有展示点（设置页按钮 + 开测弹窗引导文案） */
function syncReloadKeyDisplays() {
  const label = state.config.hotReloadKeyLabel;
  const button = $('#setReloadKey');
  if (button && !button.classList.contains('capturing')) {
    button.textContent = label;
  }
  const lead = $('#mtLead');
  if (lead) lead.textContent = `热重载按键 ${label}`;
}

export { initSettings };
export { syncSettings };
export { applyTheme };
export { applyMotionPreference };
export { applyFontsFromConfig };
export { pushAppearance };
