/**
 * 下载悬浮球与详情面板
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

/** 速度采样：只保留最近 N 个点画曲线 */
const SPEED_SAMPLES_MAX = 60;
let speedSamples = [];
let lastSpeedSample = null;

/** 悬浮球进度环周长（r=21 → 2πr），与 index.html 里的 r 对应 */
const ORB_RING_CIRCUMFERENCE = 2 * Math.PI * 21;

/**
 * 记录一次速度采样。
 *
 * 速度用「相邻两次进度事件的字节差 / 时间差」算，而不是用总进度平均——
 * 平均速度在续传场景（.part 已有 2GB）下会严重失真。
 */
function trackSpeedSample(progress) {
  const now = Date.now();
  const received = Number(progress.received) || 0;

  if (!lastSpeedSample) {
    lastSpeedSample = { at: now, received };
    return;
  }

  // 阶段切换时重置：解压/校验阶段的 received 不再是下载字节，算速度没意义
  if (progress.stage !== 'download') {
    lastSpeedSample = { at: now, received };
    return;
  }

  const elapsed = now - lastSpeedSample.at;
  const delta = received - lastSpeedSample.received;

  // 采样间隔太短会被网络抖动放大，至少隔 400ms 才算一次
  if (elapsed < 400) return;

  lastSpeedSample = { at: now, received };

  // 字节数回退（换了文件或重下）时丢弃这一点，避免出现负速度
  if (delta < 0) return;

  speedSamples.push({
    at: now,
    bytesPerSec: (delta * 1000) / elapsed
  });
  if (speedSamples.length > SPEED_SAMPLES_MAX) speedSamples.shift();
}

/** 当前速度（最近采样的平滑值）；没有有效采样时返回 0 */
function currentSpeed() {
  if (speedSamples.length === 0) return 0;
  // 取最近 3 个点平均，压下瞬时抖动
  const recent = speedSamples.slice(-3);
  const sum = recent.reduce((acc, item) => acc + item.bytesPerSec, 0);
  return sum / recent.length;
}

/** 把秒数格式化为「约 X 分 Y 秒」；未知返回空串 */
function formatEta(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return '';
  if (seconds < 60) return `约 ${Math.max(1, Math.round(seconds))} 秒`;
  const minutes = Math.floor(seconds / 60);
  const rest = Math.round(seconds % 60);
  if (minutes < 60) return `约 ${minutes} 分 ${rest} 秒`;
  const hours = Math.floor(minutes / 60);
  return `约 ${hours} 小时 ${minutes % 60} 分`;
}

/** 下载是否处于「值得展示悬浮球」的状态 */
function downloadIsActive() {
  return state.download.running;
}

/**
 * 渲染悬浮球。
 *
 * 显示规则：只在下载中显示，且**面板展开时让位**（由 panelOpen 决定）。
 * 结束（完成/取消/失败）时隐藏——结果由 toast 与弹窗负责告知，
 * 不在角落长期挂一个球让用户不知道怎么消掉。
 *
 * 注意：这个函数会被每个进度事件调用（约 150ms 一次），
 * 所以显示状态必须由 state 推导，不能靠「记住上一次是谁设的 hidden」。
 */
function renderDownloadOrb() {
  const orb = $('#dlOrb');
  const ring = $('#dlOrbRing');
  if (!orb || !ring) return;

  const active = downloadIsActive();
  const panelOpen = downloadPanelOpen();
  orb.hidden = !active || panelOpen;

  if (!active) {
    // 收起面板，避免面板留在屏幕上却已无对应任务
    closeDownloadPanel();
    return;
  }

  const progress = state.download.progress || {};
  const fraction = typeof progress.fraction === 'number' ? progress.fraction : null;

  // 环：dashoffset 从满周长（0%）到 0（100%）
  const ratio = fraction === null ? 0 : Math.max(0, Math.min(1, fraction));
  ring.setAttribute(
    'stroke-dashoffset',
    String(ORB_RING_CIRCUMFERENCE * (1 - ratio))
  );

  // 悬浮球的可访问性文案随进度更新，读屏用户也能知道进度
  orb.setAttribute(
    'aria-label',
    fraction === null
      ? '下载进行中，进度未知'
      : `下载进行中，已完成 ${Math.round(ratio * 100)}%`
  );
}

/** 展开详情面板并同步数据 */
function openDownloadPanel() {
  const panel = $('#dlPanel');
  if (!panel || !downloadIsActive()) return;
  panel.hidden = false;
  renderDownloadPanel();
}

function closeDownloadPanel() {
  const panel = $('#dlPanel');
  if (panel) panel.hidden = true;
}

/** 面板是否开着（用于决定要不要在进度事件里更新面板） */
function downloadPanelOpen() {
  const panel = $('#dlPanel');
  return Boolean(panel && !panel.hidden);
}

/**
 * 渲染详情面板。
 *
 * 只在面板可见时更新：面板关着时做这些 DOM 操作纯属浪费，
 * 而进度事件每 150ms 就来一次。
 */
function renderDownloadPanel() {
  if (!downloadPanelOpen()) return;

  const progress = state.download.progress || {};
  const fraction = typeof progress.fraction === 'number' ? progress.fraction : null;
  const stageText = DOWNLOAD_STAGE_TEXT[progress.stage] || progress.stage || '准备中';

  const versionNode = $('#dlPanelVersion');
  const stage = $('#dlPanelStage');
  const pct = $('#dlPanelPct');
  const fill = $('#dlPanelFill');
  const speedNode = $('#dlStatSpeed');
  const receivedNode = $('#dlStatReceived');
  const etaNode = $('#dlStatEta');
  const cancelBtn = $('#dlPanelCancel');

  // 版本号退为次要信息（12px 灰）：主视觉让给百分比
  if (versionNode) {
    versionNode.textContent = progress.version ? `版本 ${progress.version}` : '下载游戏';
  }
  if (stage) stage.textContent = stageText;

  const percent = fraction === null ? null : Math.round(fraction * 100);
  if (pct) pct.textContent = percent === null ? '—' : `${percent}%`;
  if (fill) fill.style.width = `${percent === null ? 0 : percent}%`;

  // 速度只在下载阶段有意义；解压/校验阶段显示「—」而不是假数字
  const speed = progress.stage === 'download' ? currentSpeed() : 0;
  if (speedNode) {
    speedNode.textContent = speed > 0 ? `${ctx.call('download', 'formatBytes', speed)}/s` : '—';
  }

  if (receivedNode) {
    receivedNode.textContent =
      progress.total > 0
        ? `${ctx.call('download', 'formatBytes', progress.received)} / ${ctx.call('download', 'formatBytes', progress.total)}`
        : progress.received > 0
          ? ctx.call('download', 'formatBytes', progress.received)
          : '—';
  }

  if (etaNode) {
    const remainingBytes =
      progress.total > 0 && progress.received > 0 ? progress.total - progress.received : 0;
    const eta = speed > 0 && remainingBytes > 0 ? formatEta(remainingBytes / speed) : '';
    etaNode.textContent = eta || '—';
  }

  if (cancelBtn) {
    cancelBtn.textContent =
      progress.stage === 'download' || progress.stage === 'patch' ? '取消下载' : '停止';
  }

  // 曲线只在展开时重绘：收起状态下没必要每 150ms 算一遍路径
  if (sparkExpanded()) renderSparkline();
}

/** 速度曲线是否展开 */
function sparkExpanded() {
  const wrap = $('#dlSparkWrap');
  return Boolean(wrap && !wrap.hidden);
}

/** 展开/收起速度曲线 */
function setSparkExpanded(expanded) {
  const wrap = $('#dlSparkWrap');
  const toggle = $('#dlSparkToggle');
  if (!wrap || !toggle) return;
  wrap.hidden = !expanded;
  toggle.setAttribute('aria-expanded', String(expanded));
  if (expanded) renderSparkline();
}

/**
 * 画速度曲线。
 *
 * 纵轴用**对数刻度**，但归一化范围取「本次采样的最小~最大值」，
 * 不用固定的绝对下限。
 *
 * 为什么：下载速度通常稳定在某个区间（例如 62~124 MB/s），
 * 若下界写死成 64 KB/s，所有点都会挤在顶部百分之几的高度里，
 * 曲线看起来是一条贴顶直线，面积填充反而像一块实心矩形——
 * 这正是最初版本的显示 bug。改用实际范围后，波动能被真实看见。
 *
 * 点少于 2 个时不画：单个点连不成线。
 */
function renderSparkline() {
  const line = $('#dlSparkLine');
  const area = $('#dlSparkArea');
  if (!line || !area) return;

  const samples = speedSamples;
  if (samples.length < 2) {
    line.setAttribute('d', '');
    area.setAttribute('d', '');
    return;
  }

  const width = 280;
  // 与 index.html 里 #dlSpark 的 viewBox 高度保持一致（52）
  const height = 52;
  const padTop = 6;
  const padBottom = 6;
  const usable = height - padTop - padBottom;

  const values = samples.map((s) => Math.max(s.bytesPerSec, 1));
  const min = Math.min(...values);
  const max = Math.max(...values);

  const stepX = width / (samples.length - 1);

  // 全部点数值几乎相同（速度稳如直线）时，不画面积，只画一条居中的细线，
  // 避免「没有波动却显示一大块填充」的误导。
  const flat = max / min < 1.02;
  if (flat) {
    const midY = padTop + usable / 2;
    const flatPath = `M0 ${midY.toFixed(1)} L${width} ${midY.toFixed(1)}`;
    line.setAttribute('d', flatPath);
    area.setAttribute('d', '');
    return;
  }

  const logMin = Math.log(min);
  const logMax = Math.log(max);
  const logRange = logMax - logMin;

  const points = samples.map((sample, index) => {
    const x = index * stepX;
    const value = Math.max(sample.bytesPerSec, 1);
    const ratio = (Math.log(value) - logMin) / logRange;
    const y = height - padBottom - Math.max(0, Math.min(1, ratio)) * usable;
    return { x, y };
  });

  const linePath = points
    .map((point, index) => `${index === 0 ? 'M' : 'L'}${point.x.toFixed(1)} ${point.y.toFixed(1)}`)
    .join(' ');

  line.setAttribute('d', linePath);

  // 面积：线 + 回到右下角 + 左下角闭合
  const areaPath = `${linePath} L${width} ${height} L0 ${height} Z`;
  area.setAttribute('d', areaPath);
}

/** 初始化悬浮球与面板的交互 */
function initDownloadOrb() {
  const orb = $('#dlOrb');
  const panel = $('#dlPanel');
  const cancelBtn = $('#dlPanelCancel');
  const sparkToggle = $('#dlSparkToggle');

  if (!orb || !panel) return;

  orb.addEventListener('click', () => {
    if (!downloadIsActive()) return;
    // 球与面板互斥显示：面板开着时球让位，收起后再露出来
    orb.hidden = true;
    openDownloadPanel();
  });

  const collapse = () => {
    closeDownloadPanel();
    renderDownloadOrb();
  };

  // 速度曲线折叠：默认收起，展开后重绘一次
  if (sparkToggle) {
    sparkToggle.addEventListener('click', () => {
      setSparkExpanded(!sparkExpanded());
    });
  }

  // 点击面板外部收起。
  //
  // 面板没有右上角 ×，收起完全靠点外部（或 Esc）。
  // 用 mousedown 而不是 click：click 在拖动选中文字后也可能触发，
  // 且与页面其它 click 处理器（如打开弹窗）容易抢顺序。
  //
  // 注意判断顺序：
  //   · 点面板内部 → 什么都不做
  //   · 点悬浮球 → 交给球自己的 handler（它是「展开」而非「收起」）
  //   · 点其它任何位置 → 收起
  document.addEventListener('mousedown', (event) => {
    if (!downloadPanelOpen()) return;
    const target = event.target;
    if (!target || typeof target.closest !== 'function') return;
    // 面板内部（含折叠开关、取消按钮）：不收起
    if (target.closest('#dlPanel')) return;
    // 悬浮球：由球的 click 处理，别在这里抢
    if (target.closest('#dlOrb')) return;
    collapse();
  });

  // Esc 收起面板（与弹窗的 Esc 语义一致）
  window.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    if (downloadPanelOpen()) {
      event.stopPropagation();
      collapse();
    }
  });

  if (cancelBtn) {
    cancelBtn.addEventListener('click', async () => {
      cancelBtn.setAttribute('aria-disabled', 'true');
      try {
        await window.mcdev.download.cancel();
        // 结果经进度事件（cancelled）回流，这里不重复改状态
      } catch (error) {
        toast(humanError(error), 'error');
      } finally {
        cancelBtn.removeAttribute('aria-disabled');
      }
    });
  }
}

/**
 * 安装完成：关弹窗、刷新游戏列表。
 *
 * @param {object} [progress] 本次 stage:'done' 的进度事件。
 *
 * 为什么要看 progress.registered：内核 download.commit 装完会顺带登记版本
 * （route.rs 的 register_installed_game），登记成功才是「用户无需手动导入就能
 * 在游戏列表里看到」。登记失败时文件已落盘但列表里没有，此时若还弹
 * 「已加入游戏列表」，就是对着没达成的事做承诺——用户去游戏页找不到版本，
 * 会以为界面在骗人。
 *
 * 字段约定（主进程 ipc-auth.js 的 emitProgress）：
 *   registered === false → 事件带 registered:false，message 是带版本号的自助文案
 *   registered === true 或旧内核无该字段 → 不带 registered 字段
 * 所以判断必须是 `=== false`（严格相等）。用 `!progress.registered` 会把
 * 「旧内核的 undefined」也算成失败，凭空吓用户一跳。
 */
async function finishDownload(progress) {
  // 措辞必须体现「已进入游戏列表」：用户不需要再手动导入一遍。
  // 若只说「安装完成」，用户仍会去点「导入游戏」，等于把已经完成的事再做一次。
  if (progress && progress.registered === false) {
    // 主进程已经写好了带版本号的自助文案（说明「装好了」+「列表里没有」+「怎么办」），
    // 直接用它，避免两处各写一版走样；取不到时退回一句同义兜底。
    //
    // 类型用 error 而不是 success/info：
    //   - success 显然错，登记没成功；
    //   - info 在当前 ui.js 里走 `glyph = '#i-check'`（对勾）且没有颜色类，
    //     视觉上与成功几乎一样，用户扫一眼会以为「加进列表了」。
    //   - error 是警告三角 + 橙红色，与「需要你手动补一步」的语义一致。
    toast(
      progress.message || '游戏已安装，但未能加入游戏列表，请到游戏页手动导入',
      'error'
    );
  } else {
    toast('游戏已安装并加入游戏列表', 'success');
  }

  // 注意：**不在这里退订**。订阅是全局唯一的，退订后下一次下载就收不到进度。
  // 终态清理只做「收起悬浮球与面板」。
  closeOverlay('modal-download');
  closeDownloadPanel();
  speedSamples = [];
  lastSpeedSample = null;
  renderDownloadOrb();

  try {
    const games = await api.listGames();
    state.games = ctx.call('game', 'mapGames', games);
    ctx.call('game', 'renderGames');
    ctx.call('home', 'renderHome');
    ctx.call('settings', 'syncSettings');
  } catch (error) {
    toast(humanError(error), 'error');
  }
}

/**
 * 拉取真实版本清单。
 * 未登录时直接不拉：主进程会拒绝，前端再请求一次只会得到一条错误 toast。
 */
async function loadDownloadCatalog({ force = false } = {}) {
  if (state.auth.state !== 'signed') {
    state.download.catalogState = 'idle';
    state.download.packages = [];
    state.download.stableVersion = null;
    state.download.version = '';
    ctx.call('download', 'renderDownloadVersions');
    return;
  }

  if (state.download.catalogState === 'loading') return;

  state.download.catalogState = 'loading';
  ctx.call('download', 'renderDownloadNotice');
  ctx.call('download', 'renderDownloadAction');

  try {
    const result = await window.mcdev.download.list({ force });
    state.download.packages = Array.isArray(result.packages) ? result.packages : [];
    state.download.stableVersion = result.stableVersion || null;
    state.download.skipped = Number(result.skipped) || 0;
    state.download.catalogError = '';
    state.download.catalogState = state.download.packages.length > 0 ? 'ready' : 'empty';
  } catch (error) {
    state.download.packages = [];
    state.download.stableVersion = null;
    state.download.version = '';
    state.download.catalogError = humanError(error);
    state.download.catalogState = 'error';
  }

  ctx.call('download', 'renderDownloadVersions');
}

/** 打开下载弹窗：先渲染已知状态，已登录再拉清单 */
function openDownloadModal() {
  ctx.call('download', 'renderDownloadVersions');
  // 安装目录跟随全局配置回填。
  // 之前只在启动和手动选目录时写这个输入框，弹窗重开时是空的，
  // 导致按钮被判为「未选目录」而禁用，看起来像点不动。
  const rootInput = $('#mdRoot');
  if (rootInput && !rootInput.value) rootInput.value = state.config.gameInstallRoot || '';

  openOverlay('modal-download');

  if (state.download.running) {
    // 订阅是全局的，这里只负责把已有进度重绘进弹窗
    ctx.call('download', 'renderDownloadProgress', state.download.progress);
    ctx.call('download', 'renderDownloadAction');
    return;
  }

  // 空闲态打开时清掉上次遗留的进度/终态提示，否则会显示一条过期的
  // 「正在下载游戏包」或上一次的失败信息
  state.download.progress = null;
  ctx.call('download', 'renderDownloadProgress', null);
  ctx.call('download', 'renderDownloadAction');
  loadDownloadCatalog();
}

/**
 * 弹窗关闭时的收尾。
 *
 * **只收起弹窗自身，不取消下载、不退订进度**：
 * 下载继续在后台跑，由左下角悬浮球继续显示进度。
 */
function closeDownloadModal() {
  // 没有任何要清理的订阅（订阅是全局的）；
  // 保留这个函数是因为多处关闭路径都调它，将来若需要收尾有地方可挂。
}

async function startDownload() {
  const button = $('#btnStartDownload');

  if (state.download.running) {
    button.setAttribute('aria-disabled', 'true');
    try {
      await window.mcdev.download.cancel();
      // 不能在这里恢复按钮：此刻仍是「下载中」，恢复可点会让用户重复点取消。
      // 按钮的最终状态由 cancelled 终态事件驱动的 renderDownloadAction() 决定。
      // 加一个兜底定时器：若 3 秒内没收到终态（例如主进程正准备阶段就卡住），
      // 主动把界面放开，避免按钮永久变灰——这正是用户遇到的「变灰但不取消」。
      window.setTimeout(() => {
        if (!state.download.running) {
          ctx.call('download', 'renderDownloadAction');
        }
      }, 3000);
    } catch (error) {
      toast(humanError(error), 'error');
      button.removeAttribute('aria-disabled');
    }
    return;
  }

  if (state.auth.state !== 'signed') {
    closeOverlay('modal-download');
    openOverlay('modal-login');
    toast('下载游戏需要先登录开发者账号', 'error');
    return;
  }

  if (!state.download.version) {
    toast('清单里没有可下载的版本', 'error');
    return;
  }

  if (!state.config.gameInstallRoot) {
    toast('请先选择下载目录', 'error');
    return;
  }

  button.setAttribute('aria-disabled', 'true');

  try {
    const result = await window.mcdev.download.start({
      version: state.download.version,
      root: state.config.gameInstallRoot
    });

    // accepted: false 表示准备阶段就失败（拉清单失败 / 用户取消）。
    // 此时主进程已经推过终态事件，界面不要再自作主张设成 running，
    // 否则按钮会卡在「取消下载」退不出来。
    if (result && result.accepted === false) {
      ctx.call('download', 'renderDownloadAction');
      renderDownloadOrb();
      return;
    }

    state.download.running = true;
    state.download.progress = {
      stage: 'catalog',
      version: state.download.version,
      received: 0,
      total: 0,
      fraction: null,
      message: ''
    };
    ctx.call('download', 'renderDownloadProgress', state.download.progress);
    ctx.call('download', 'renderDownloadAction');
    renderDownloadOrb();

    // 启动成功后交接给右下角面板：
    // 关掉居中弹窗，直接展开详情面板，让用户马上看到进度与速度。
    // 这样「确认参数」和「盯进度」是两个阶段，不需要用户再点一次悬浮球。
    closeOverlay('modal-download');
    openDownloadPanel();
  } catch (error) {
    state.download.running = false;
    ctx.call('download', 'renderDownloadAction');
    renderDownloadOrb();
    toast(humanError(error), 'error');
  }
}

function initDownloadModal() {
  $('#mdVersion').addEventListener('change', (event) => {
    state.download.version = event.target.value;
    ctx.call('download', 'updateDownloadHint');
    ctx.call('download', 'renderDownloadAction');
  });

  $('#btnPickDownloadRoot').addEventListener('click', async () => {
    const picked = await window.mcdev?.dialog.selectDirectory({ title: '选择游戏安装根目录' });
    if (!picked) return;
    state.config.gameInstallRoot = picked;
    $('#mdRoot').value = picked;
    $('#setGameRoot').value = picked;
    ctx.call('download', 'renderDownloadAction');
  });

  $('#btnStartDownload').addEventListener('click', startDownload);
}

export { initDownloadModal };
export { initDownloadOrb };
export { openDownloadModal };
export { closeDownloadModal };
export { renderDownloadOrb };
export { renderDownloadPanel };
export { loadDownloadCatalog };
export { trackSpeedSample };
export { finishDownload };
