/**
 * 下载游戏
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

/** 渠道含义：清单里的 channels 是官方渠道名，这里只做中文展示 */
const CHANNEL_LABELS = {
  stable: '稳定版',
  stable_new: '预览版',
  beta: '测试版',
  test: '内测版'
};

/** 进度阶段 → 中文文案；键与契约 4.3 的 stage 取值一一对应 */
const DOWNLOAD_STAGE_TEXT = {
  discover: '正在发现下载服务',
  token: '正在获取游戏令牌',
  catalog: '正在读取版本清单',
  patch: '正在下载补丁清单',
  download: '正在下载游戏包',
  verify: '正在校验下载内容',
  extract: '正在解压游戏包',
  check: '正在校验游戏文件',
  commit: '正在写入安装目录',
  done: '安装完成',
  error: '下载失败',
  cancelled: '已暂停'
};

let downloadProgressOff = null;

/** 字节数转可读体积：清单里的 size 与进度事件的 received/total 都是字节 */
function formatBytes(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value <= 0) return '未知';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let size = value;
  let index = 0;
  while (size >= 1024 && index < units.length - 1) {
    size /= 1024;
    index += 1;
  }
  return `${size >= 10 || index === 0 ? size.toFixed(0) : size.toFixed(2)} ${units[index]}`;
}

/** 渠道文案：channels 数组优先，兼容单值 channel */
function channelTextOf(item) {
  const list = Array.isArray(item.channels)
    ? item.channels
    : item.channel
      ? [item.channel]
      : [];
  if (list.length === 0) return '未标注渠道';
  return list.map((key) => CHANNEL_LABELS[key] || key).join('、');
}

function clientTextOf(clientType) {
  return clientType === 'haldra' ? 'RenderDragon' : 'OpenGL';
}

/** 清单按内核返回的顺序（版本号降序），第一条即最新数值版本 */
function latestPackage() {
  return state.download.packages[0] || null;
}

/**
 * 版本选项标签。
 *
 * 契约 3.5 明确：稳定指针（清单里的 stable 渠道指向）不等于最新数值版本。
 * 下拉宽度有限，所以这里只放「版本号 + 渠道 + 客户端 + 体积」四项，
 * 两个概念的关系放在 mdVersionHint 里用完整句子说明，避免选项被截断后
 * 反而看不出区别。
 */
function downloadOptionText(item) {
  const stable = state.download.stableVersion;
  const marks = [];

  if (stable && item.version === stable) marks.push('稳定指针');
  if (latestPackage() && item.version === latestPackage().version) marks.push('最新');

  const parts = [item.version];
  const channelText = channelTextOf(item);
  if (channelText) parts.push(channelText);
  if (marks.length > 0) parts.push(marks.join('  '));
  parts.push(clientTextOf(item.clientType));
  if (item.size > 0) parts.push(formatBytes(item.size));
  return parts.join('  ');
}

function updateDownloadHint() {
  const hint = $('#mdVersionHint');
  const item = state.download.packages.find((pkg) => pkg.version === state.download.version);

  if (!item) {
    hint.textContent = '';
    return;
  }

  const lines = [];
  const channel = channelTextOf(item);
  lines.push(`${channel}，${item.clientType === 'haldra' ? 'RenderDragon 客户端' : 'OpenGL 客户端'}`);

  const stable = state.download.stableVersion;
  const latest = latestPackage();

  // stableVersion 在清单没有 stable_x64 时是 null（契约 3.5 允许），
  // 这时如实说明「未给出稳定指针」，不拿最新版本冒充稳定版
  if (!stable) {
    lines.push('清单未给出稳定指针，版本按数值顺序排列');
  } else if (stable === item.version) {
    lines.push('当前选中项就是稳定指针指向的版本');
  } else if (latest && latest.version !== stable) {
    lines.push(
      `稳定指针指向 ${stable}，最新数值版本是 ${latest.version}，两者不是同一个概念`
    );
  } else {
    lines.push(`稳定指针指向 ${stable}`);
  }

  if (item.size > 0) lines.push(`清单标注体积 ${formatBytes(item.size)}`);
  hint.textContent = lines.join('；');
}

/** 渲染版本下拉：只呈现真实清单，绝不补假数据 */
function renderDownloadVersions() {
  const select = $('#mdVersion');
  select.innerHTML = '';

  // 下载目录始终回填当前配置，避免弹窗里显示上一次的残值
  const rootInput = $('#mdRoot');
  if (rootInput) rootInput.value = state.config.gameInstallRoot || '';

  const packages = state.download.packages;

  if (packages.length === 0) {
    // 未登录时不是「没有版本」，而是「拿不到清单」，两者不能混为一谈
    const placeholder =
      state.auth.state === 'signed' ? '暂无可下载版本' : '登录后可获取版本清单';
    select.append(el('option', { value: '' }, [placeholder]));
    select.value = '';
    state.download.version = '';
    updateDownloadHint();
    renderDownloadNotice();
    renderDownloadAction();
    return;
  }

  packages.forEach((item) => {
    select.append(el('option', { value: item.version }, [downloadOptionText(item)]));
  });

  // 选中项必须真实存在于清单里，否则回落到最新数值版本
  if (!packages.some((pkg) => pkg.version === state.download.version)) {
    state.download.version = packages[0].version;
  }
  select.value = state.download.version;

  updateDownloadHint();
  renderDownloadNotice();
  renderDownloadAction();
}

/**
 * 弹窗内的提示条：未登录 / 清单拉取失败 / 清单为空 三种情况都要明说。
 * 清单就绪且已登录时不显示提示条。
 */
function renderDownloadNotice() {
  const notice = $('#mdNotice');
  const title = $('#mdNoticeTitle');
  const desc = $('#mdNoticeDesc');

  const signed = state.auth.state === 'signed';
  const catalog = state.download.catalogState;

  if (!signed) {
    notice.classList.remove('hidden');
    title.textContent = state.auth.state === 'expired' ? '登录已过期' : '需要登录开发者账号';
    desc.textContent = '版本清单由网易开发者平台签发，未登录无法获取下载地址。';
    return;
  }

  if (catalog === 'error') {
    notice.classList.remove('hidden');
    title.textContent = '无法获取版本清单';
    desc.textContent = state.download.catalogError || '请稍后重试。';
    return;
  }

  if (catalog === 'empty') {
    notice.classList.remove('hidden');
    title.textContent = '清单里没有可下载版本';
    desc.textContent = '当前账号可见的清单为空，可能是账号没有下载权限。';
    return;
  }

  if (catalog === 'loading') {
    notice.classList.remove('hidden');
    title.textContent = '正在读取版本清单';
    desc.textContent = '清单由开发者平台实时签发，请稍候。';
    return;
  }

  if (catalog === 'ready' && state.download.skipped > 0) {
    notice.classList.remove('hidden');
    title.textContent = `已忽略 ${state.download.skipped} 条无效清单项`;
    desc.textContent = '这些条目的地址或校验值不符合规范，未列入可下载版本。';
    return;
  }

  notice.classList.add('hidden');
}

/**
 * 主按钮在两态之间切换：可下载 → 取消下载。
 *
 * 「未配置安装目录」时按钮禁用，但同时要把原因说出来——
 * 之前只禁用不给提示，用户会以为按钮坏了或没登录。
 */
function renderDownloadAction() {
  const button = $('#btnStartDownload');
  const signed = state.auth.state === 'signed';
  const running = state.download.running;
  const hasVersion = Boolean(state.download.version);
  const hasRoot = Boolean(state.config.gameInstallRoot);

  button.classList.toggle('primary', !running);
  button.textContent = running ? '取消下载' : '开始下载';

  if (running) {
    button.removeAttribute('aria-disabled');
    // 运行中不需要「未配置目录」提示
    button.removeAttribute('title');
    return;
  }

  const blocked = !signed || !hasVersion || !hasRoot;
  button.toggleAttribute('aria-disabled', blocked);

  // 明确指出被什么挡住，而不是让用户猜
  if (blocked) {
    if (!signed) button.title = '请先登录开发者账号';
    else if (!hasVersion) button.title = '清单里没有可下载的版本';
    else button.title = '请先选择下载目录';
  } else {
    button.removeAttribute('title');
  }
}

/**
 * 进度面板。
 * fraction 可能为 null（总长未知），此时不画进度条，只显示阶段与已下载量，
 * 不编造百分比。
 */
function renderDownloadProgress(progress) {
  const host = $('#mdProgress');
  host.innerHTML = '';

  if (!progress) return;

  const stageText = DOWNLOAD_STAGE_TEXT[progress.stage] || progress.stage;
  const fraction = typeof progress.fraction === 'number' ? progress.fraction : null;

  const line = el('div', { class: 'progress-line' }, []);
  const track = el('div', { class: 'progress-track' }, [
    el('div', {
      class: 'progress-fill',
      style: `width:${fraction === null ? 0 : Math.round(fraction * 100)}%`
    })
  ]);

  line.append(track);

  if (fraction !== null) {
    line.append(el('span', { class: 'progress-pct' }, [`${Math.round(fraction * 100)}%`]));
  }

  host.append(el('div', { class: 'field' }, [
    el('div', { class: 'field-label' }, [stageText]),
    line,
    progress.total > 0
      ? el('div', { class: 'field-hint' }, [
          `已下载 ${formatBytes(progress.received)} / ${formatBytes(progress.total)}`
        ])
      : progress.received > 0
        ? el('div', { class: 'field-hint' }, [`已下载 ${formatBytes(progress.received)}`])
        : null
  ]));
}

/**
 * 订阅下载进度。
 *
 * **全局唯一订阅**：不再随弹窗开关反复订阅/退订，因为悬浮球要求
 * 关闭弹窗后仍持续显示进度。订阅一次，所有视图（弹窗、悬浮球、详情面板）
 * 都从 state.download 读数据。
 */
function subscribeDownloadProgress() {
  if (downloadProgressOff) return;
  const api2 = window.mcdev?.download;
  if (!api2 || typeof api2.onProgress !== 'function') return;

  downloadProgressOff = api2.onProgress((progress) => {
    if (!progress || typeof progress !== 'object') return;

    state.download.progress = progress;
    ctx.call('downloadOrb', 'trackSpeedSample', progress);

    if (progress.stage === 'done') {
      state.download.running = false;
      renderDownloadProgress(progress);
      renderDownloadAction();
      ctx.call('downloadOrb', 'renderDownloadOrb');
      // 把 done 事件传下去：finishDownload 要用 registered 决定提示语义
      ctx.call('downloadOrb', 'finishDownload', progress);
      return;
    }

    if (progress.stage === 'error') {
      state.download.running = false;
      renderDownloadProgress(progress);
      renderDownloadAction();
      ctx.call('downloadOrb', 'renderDownloadOrb');
      toast(humanError({ message: progress.message || '下载失败' }), 'error');
      return;
    }

    if (progress.stage === 'cancelled') {
      state.download.running = false;
      renderDownloadProgress(progress);
      renderDownloadAction();
      ctx.call('downloadOrb', 'renderDownloadOrb');
      toast('已暂停，重试会继续', 'info');
      return;
    }

    state.download.running = true;
    renderDownloadProgress(progress);
    renderDownloadAction();
    ctx.call('downloadOrb', 'renderDownloadOrb');
    ctx.call('downloadOrb', 'renderDownloadPanel');
  });
}

export { renderDownloadVersions };
export { renderDownloadAction };
export { renderDownloadNotice };
export { renderDownloadProgress };
export { subscribeDownloadProgress };
export { formatBytes };
export { updateDownloadHint };
