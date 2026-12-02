/**
 * 首页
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
import { ILLEGAL_FOLDER, NS_RULE } from '../core/validation.js';

function renderHome() {
  const projectCount = state.projects.length;
  const gameCount = state.games.length;
  const worldCount = state.worlds.length;
  const defaultGame = state.games.find((item) => item.default);

  $('#statProjects').innerHTML = `${projectCount}<span class="stat-unit">个</span>`;
  $('#statGames').innerHTML = `${gameCount}<span class="stat-unit">个</span>`;
  $('#statWorlds').innerHTML = `${worldCount}<span class="stat-unit">个</span>`;
  $('#statDefault').textContent = defaultGame ? defaultGame.version : '未设置';

  $('#navDevCount').textContent = String(projectCount);
  $('#navGameCount').textContent = String(gameCount);

  // 问候语按时间变化，不使用"欢迎回来"这类空话
  const hour = new Date().getHours();
  const greeting = hour < 6 ? '凌晨好' : hour < 12 ? '上午好' : hour < 18 ? '下午好' : '晚上好';
  $('#heroGreeting').textContent = state.auth.user ? `${greeting} ${state.auth.user.nickname}` : greeting;

  const pluginLine = state.auth.state === 'signed'
    ? '已连接开发者账号，可下载版本与导出作品。'
    : '未登录开发者账号，下载功能需先登录。';
  $('#heroDesc').textContent = `${worldCount} 个可用存档，${gameCount} 个游戏环境。${pluginLine}`;

  // 提示条
  const notice = $('#homeNotice');
  notice.innerHTML = '';
  const brokenGame = state.games.find((item) => item.status !== 'ok');
  if (brokenGame) {
    notice.append(
      el('div', { class: 'notice', style: 'margin-top:20px' }, [
        el('span', { class: 'notice-icon' }, [icon('#i-alert')]),
        el('span', { class: 'notice-body' }, [
          el('span', { class: 'notice-title', text: `${brokenGame.version} 文件不完整` }),
          el('span', {
            class: 'notice-desc',
            text: '该环境缺少 Minecraft.Windows.exe，无法用于开发测试。'
          })
        ]),
        el('button', { class: 'btn sm', onclick: () => ctx.call('navigation', 'goPage', 'game') }, ['前往处理'])
      ])
    );
  }

  // 最近编辑
  const recents = $('#homeRecents');
  recents.innerHTML = '';
  [...state.projects]
    .sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt))
    .slice(0, 4)
    .forEach((project) => {
      recents.append(
        el('button', { class: 'recent', onclick: () => ctx.call('testModal', 'openTest', project.id) }, [
          el('span', { class: 'recent-glyph' }, [icon('#i-box')]),
          el('span', { class: 'recent-name', text: project.displayName }),
          el('span', { class: 'vsep' }),
          el('span', { class: 'recent-kind', text: project.type === 'mod' ? '模组' : '地图' }),
          el('span', { class: 'recent-time', text: timeAgo(project.updatedAt) }),
          el('span', { class: 'recent-go' }, [icon('#i-chevron-right')])
        ])
      );
    });

  // 最近测试
  const tests = $('#homeTests');
  tests.innerHTML = '';
  const testRows = [...state.worlds]
    .sort((a, b) => new Date(b.lastPlayedAt) - new Date(a.lastPlayedAt))
    .slice(0, 3);

  if (testRows.length === 0) {
    tests.append(el('div', { class: 'empty', style: 'padding:26px 0' }, [
      el('div', { class: 'empty-desc', text: '还没有测试记录' })
    ]));
  }

  testRows.forEach((world) => {
    const project = state.projects.find((item) => item.id === world.projectId);
    tests.append(
      el('button', { class: 'recent', onclick: () => project && ctx.call('testModal', 'openTest', project.id) }, [
        el('span', { class: 'recent-glyph' }, [icon('#i-play')]),
        el('span', { class: 'recent-name', text: world.displayName }),
        el('span', { class: 'recent-time', text: timeAgo(world.lastPlayedAt) }),
        el('span', { class: 'recent-go' }, [icon('#i-chevron-right')])
      ])
    );
  });

  // 游戏环境
  const games = $('#homeGames');
  games.innerHTML = '';
  state.games.slice(0, 3).forEach((game) => {
    games.append(
      el('button', { class: 'recent', onclick: () => ctx.call('navigation', 'goPage', 'game') }, [
        el('span', { class: 'recent-glyph' }, [icon('#i-game')]),
        el('span', { class: 'recent-name', text: game.version }),
        game.default ? el('span', { class: 'badge accent', text: '默认' }) : null,
        el('span', {
          class: 'recent-time',
          text: game.status === 'ok' ? '可用' : '文件缺失'
        })
      ])
    );
  });

  // 开发者数据：独立于上面的内核数据，走自己的通道，渲染逻辑内聚在 renderDevStats
  renderDevStats();
}

/* ---------- 开发者数据 ---------- */

/**
 * 指标卡定义。
 *
 * 口径全部取自开发者平台「数据概览」，单位是钻石与下载次数，与人民币无关。
 * `day*Diff` 在接口里是日增字段，界面按需求写「今日新增」，但不断言其统计口径，
 * 也不使用需要额外解释的统计术语。
 *
 * `prevKey` 指明涨跌百分比的比较基准：
 *   - 有 `prevKey` 的卡显示百分比徽标；基数为 0 时不显示（无基准不谈涨跌）
 *   - 无 `prevKey` 的卡片不显示徽标，因为接口没有可比的同口径字段，
 *     硬造一个（比如拿本月和上月总量的日均比）只会做出误导性结论。
 *
 * 注意：主数值字段（`day*Diff`）本身就是「相对上一日的增量」，天然可能为负。
 * 因此徽标只给**百分比**，绝不重复绝对差额——否则负数时界面上会出现两个负号，
 * 且两个数字看起来像两回事，实际是同一个量。
 */
const DEVSTATS_METRICS = [
  {
    label: '今日新增收益',
    unit: '钻石',
    key: 'dayDiamondDiff',
    icon: 'i-diamond',
    // 增量字段：接口值可正可负，展示绝对值，方向交给徽标
    signed: true,
    subs: [
      { key: 'yesterdayDiamond', label: '昨日' },
      { key: 'days14AverageDiamond', label: '14 日均' }
    ]
  },
  {
    label: '今日新增下载',
    unit: '次',
    key: 'dayDownloadDiff',
    icon: 'i-download',
    signed: true,
    subs: [
      { key: 'yesterdayDownload', label: '昨日' },
      { key: 'days14AverageDownload', label: '14 日均' }
    ]
  },
  {
    label: '本月收益',
    unit: '钻石',
    key: 'thisMonthDiamond',
    icon: 'i-diamond',
    subs: [{ key: 'lastMonthDiamond', label: '上月' }]
  },
  {
    label: '本月下载',
    unit: '次',
    key: 'thisMonthDownload',
    icon: 'i-download',
    subs: [{ key: 'lastMonthDownload', label: '上月' }]
  },
  {
    label: '上月收益',
    unit: '钻石',
    key: 'lastMonthDiamond',
    icon: 'i-diamond',
    // 上月没有同口径的「上上月」字段，这里给一个近期参考量并标清口径
    subs: [{ key: 'days14TotalDiamond', label: '近 14 日合计' }]
  },
  {
    label: '上月下载',
    unit: '次',
    key: 'lastMonthDownload',
    icon: 'i-download',
    subs: [{ key: 'days14TotalDownload', label: '近 14 日合计' }]
  }
];

/**
 * 数值展示：千分位分组。
 *
 * 单位是钻石与下载次数，都是整数，接口契约保证 14 个字段均为有限数字，
 * 因此这里不再做类型判断，只负责分组显示，方便一眼读出量级。
 */
function formatMetricValue(value) {
  return value.toLocaleString('en-US');
}

/**
 * 增量类指标的展示值：取绝对值，方向交给徽标。
 *
 * `day*Diff` 是「相对上一日的增量」，本身可正可负。直接显示 -479 有两个问题：
 *   1. 用户会以为是「负的收益」，而它实际是「收益减少了 479」；
 *   2. 与右侧方向徽标并排时，同一件事被表达了两遍，还叠出两个负号
 *      （实测截图里就是 `-479 钻石   ↘ -479`）。
 *
 * 所以主数值只负责「变动了多少」，方向由箭头 + 颜色 + 百分比徽标承担。
 * 非增量类指标（本月/上月总量）恒为非负，直接原样显示。
 *
 * @param {number} value 接口原值
 * @param {object} metric 指标定义
 * @returns {number} 用于展示的非负值
 */
function displayMetricValue(value, metric) {
  return metric.signed ? Math.abs(value) : value;
}

/**
 * 增量字段的方向徽标。
 *
 * 只表达方向，**不给百分比**。原因：`day*Diff` 是「相对上一日的增量」，
 * 它没有可靠的百分比基准——
 *   - 分母用昨日总量：昨日为 0 时除不了，非 0 时算出的比例与「变动幅度」无关；
 *   - 分母用 14 日均增量：两者常是同一个数（实测 479 / 479 → 「100.0%」），
 *     这个百分比是巧合，毫无意义。
 *
 * 所以增量卡只给箭头 + 颜色，把「增加 / 减少」说清楚即可，不编造比例。
 */
function buildSignedTrend(current) {
  if (!Number.isFinite(current) || current === 0) return null;
  return { dir: current > 0 ? 'up' : 'down', pct: null };
}

/**
 * 涨跌指示数据。
 *
 * 徽标只表达**方向**，绝对值由左侧主数值承担，两者分工不重叠。
 *
 * 两种来源：
 *   - `signed` 指标（今日新增）：方向来自主数值自身的正负，不需要基准，
 *     也不给百分比（理由见 buildSignedTrend 注释）。
 *   - 其余指标：拿主数值与 `prevKey` 比；基数为 0（或无 prevKey）时不显示，
 *     没有基准就谈不上涨跌。
 *
 * @param {object} overview 概览数据
 * @param {object} metric 指标定义
 * @returns {{dir: 'up'|'down', pct: number|null}|null}
 */
function buildTrend(overview, metric) {
  const current = overview[metric.key];
  if (metric.signed) return buildSignedTrend(current);

  if (!metric.prevKey) return null;
  const previous = overview[metric.prevKey];
  if (!(previous > 0)) return null;
  const diff = current - previous;
  if (!Number.isFinite(diff) || diff === 0) return null;
  return { dir: diff > 0 ? 'up' : 'down', pct: (diff / previous) * 100 };
}

/**
 * 涨跌徽标：箭头 + 百分比（有基准时）。
 *
 * 箭头方向与颜色同时编码，不只靠颜色：色觉障碍用户仍能从箭头读出方向。
 * 徽标带 title 与 aria-label，悬停与读屏都能拿到完整说明。
 */
function renderTrendBadge(trend) {
  const up = trend.dir === 'up';
  const pctText = trend.pct === null ? '' : `${trend.pct.toFixed(1)}%`;
  const spoken = pctText
    ? `较对比基准${up ? '上涨' : '下降'}约 ${pctText}`
    : `${up ? '上涨' : '下降'}`;

  return el(
    'span',
    {
      class: `ds-trend ${up ? 'up' : 'down'}`,
      title: spoken,
      'aria-label': spoken
    },
    [
      icon(up ? '#i-trend-up' : '#i-trend-down'),
      pctText ? el('span', { class: 'ds-trend-text', text: pctText }) : null
    ]
  );
}

/**
 * 开发者数据快照 → 首页区块。
 *
 * 三种状态各有确定 UI，且互斥：
 *   ok      → 6 张指标卡
 *   加载中  → 同样的卡片骨架，数值位显示 --，尺寸不变（不闪布局）
 *   expired → 一行说明 +「去登录」
 *   error   → 一行错误说明 +「重试」，文案用主进程返回的 message
 */
function renderDevStats() {
  const grid = $('#devStatsGrid');
  const status = $('#devStatsStatus');
  const updated = $('#devStatsUpdated');
  const note = $('#devStatsNote');
  const refresh = $('#devStatsRefresh');
  if (!grid || !status) return;

  const ds = state.devstats;
  const signed = state.auth.state === 'signed';
  const pending = ds.loading || (signed && ds.state === 'idle');

  // 刷新按钮：请求期间转圈，且不接受重复点击
  if (refresh) {
    refresh.classList.toggle('loading', ds.loading);
    refresh.toggleAttribute('aria-disabled', ds.loading);
  }

  // 时间说明：只在真有数据时给出，避免「上次更新」变成假信息
  if (updated) {
    if (ds.state === 'ok' && ds.fetchedAt) {
      updated.textContent = `上次更新 ${timeAgo(new Date(ds.fetchedAt).toISOString())}`;
    } else {
      updated.textContent = ds.loading ? '更新中' : '--';
    }
  }

  const showGrid = ds.state === 'ok' || pending;

  grid.hidden = !showGrid;
  status.hidden = showGrid;
  grid.setAttribute('aria-busy', String(pending));

  if (showGrid) {
    grid.innerHTML = '';
    DEVSTATS_METRICS.forEach((metric) => {
      const hasData = Boolean(ds.overview);
      // 增量字段取绝对值展示，方向由徽标表达，避免「-479 钻石」被读成负收益
      const value = hasData
        ? formatMetricValue(displayMetricValue(ds.overview[metric.key], metric))
        : '--';
      // 没有数据时副行也保留同样的「标签 占位符」，否则卡片高度会塌，
      // 数据到达的瞬间整块内容向上跳一下。
      const subs = metric.subs.map((sub) =>
        el('span', {
          text: `${sub.label} ${hasData ? formatMetricValue(ds.overview[sub.key]) : '--'}`
        })
      );

      const trend = hasData ? buildTrend(ds.overview, metric) : null;

      grid.append(
        el('div', { class: `ds-cell${hasData ? '' : ' pending'}` }, [
          // 卡头：图标 + 口径名，图标只做识别不做装饰，同一指标的收益/下载始终同形
          el('div', { class: 'ds-head' }, [
            el('span', { class: 'ds-glyph' }, [icon(`#${metric.icon}`)]),
            el('span', { class: 'ds-label', text: metric.label })
          ]),
          // 主数值行：数值 + 单位，涨跌徽标贴在数值右侧
          el('div', { class: 'ds-value-row' }, [
            el('div', { class: 'ds-value' }, [
              value,
              hasData ? el('span', { class: 'ds-unit', text: metric.unit }) : null
            ]),
            trend ? renderTrendBadge(trend) : null
          ]),
          el('div', { class: 'ds-sub' }, subs)
        ])
      );
    });
  } else {
    grid.innerHTML = '';

    const isError = ds.state === 'error';
    // 登录态与数据通道的凭据可以各自过期：账号还是 signed，但开发者平台的
    // Cookie 失效时通道会单独回 expired。此时不能笼统说「登录后查看」，
    // 那会让人以为没登录过，而实际要做的动作是重新登录。
    const needRelogin = !isError && signed;
    const text = isError
      ? ds.message || '开发者数据拉取失败'
      : needRelogin
        ? ds.message || '开发者数据登录已失效，请重新登录'
        : ds.message || '登录后查看开发者数据';

    status.className = `ds-status${isError ? ' error' : ''}`;
    status.innerHTML = '';
    status.append(
      el('span', { class: 'ds-status-icon' }, [icon(isError ? '#i-alert' : '#i-info')]),
      el('span', { class: 'ds-status-body', text })
    );

    if (isError) {
      status.append(
        el('button', { class: 'btn sm', onclick: () => loadDevStats({ force: true }) }, ['重试'])
      );
    } else {
      status.append(
        el('button', { class: 'btn sm', onclick: () => openOverlay('modal-login') }, [
          needRelogin ? '重新登录' : '去登录'
        ])
      );
    }
  }

  // 数据来源说明只在真有数据（或正在取）时出现，没有数据时说明来源没有意义
  if (note) {
    note.textContent = showGrid ? '数据来自开发者平台数据概览，单位为钻石与下载次数。' : '';
  }
}

/**
 * 拉取开发者数据概览。
 *
 * 主进程/preload 尚未接上该通道时静默降级为未登录视图：不报错、不白屏。
 * 契约规定该通道永不 reject，因此这里不再对返回结构做二次校验。
 */
async function loadDevStats({ force = false } = {}) {
  const devstatsApi = window.mcdev?.devstats;

  // 截图覆盖生效时不再拉真实数据：本机若已登录开发者账号，
  // 真实收益数字会盖掉覆盖数据，公开截图里就会露出真实经营数据。
  if (probe.shotStubData) return;

  if (!devstatsApi || typeof devstatsApi.overview !== 'function') {
    state.devstats = {
      state: 'expired',
      message: '',
      fetchedAt: 0,
      overview: null,
      loading: false
    };
    renderDevStats();
    return;
  }

  if (state.devstats.loading) return;
  if (!force && state.devstats.state === 'ok') return;

  state.devstats.loading = true;
  renderDevStats();

  try {
    const payload = await devstatsApi.overview();
    // 请求是在覆盖生效**之前**发出去的，响应回来时可能已经有覆盖数据了；
    // 这时不能再把真实数字写回去。
    if (probe.shotStubData) return;
    state.devstats = {
      state: payload.state,
      message: payload.message || '',
      fetchedAt: payload.fetchedAt || 0,
      overview: payload.overview || null,
      loading: false
    };
  } catch (error) {
    // 通道未注册或主进程异常时 invoke 会 reject，兜住以免首页一直停在加载态
    state.devstats = {
      state: 'error',
      message: humanError(error),
      fetchedAt: 0,
      overview: null,
      loading: false
    };
  }

  renderDevStats();
}

function initDevStats() {
  const refresh = $('#devStatsRefresh');
  if (!refresh) return;
  refresh.addEventListener('click', () => {
    if (state.devstats.loading) return;
    loadDevStats({ force: true });
  });
}

export { initDevStats };
export { renderHome };
export { renderDevStats };
export { loadDevStats };
