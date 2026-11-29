/* ============================================================
   log.js — 测试日志窗口
   日志来源：接入 sidecar 后由 log.subscribe 推送；当前为演示数据。
   性能：内容上限 10000 行，超出丢弃最早的；视口跟随带回溯冻结。
   ============================================================ */

import { $, $$, el, icon, clockOf, toast, syncAppearance } from '../ui.js';

const MAX_LINES = 10000;
const NOISE = [
  'specified image could not be found',
  'textureset',
  '[mcs_log]',
  'loadwindowsaddonpy'
];

const state = {
  lines: [],
  filter: 'all',
  query: '',
  matches: [],
  matchIndex: -1,
  noiseFilter: true,
  dropped: 0,
  running: false
};

const consoleEl = $('#console');
const jumpBtn = $('#jumpBottom');

/* ---------- 视口跟随 ---------- */

let following = true;

consoleEl.addEventListener('scroll', () => {
  const distance = consoleEl.scrollHeight - consoleEl.scrollTop - consoleEl.clientHeight;
  following = distance <= 44;
  jumpBtn.hidden = following;
});

jumpBtn.addEventListener('click', () => {
  following = true;
  consoleEl.scrollTo({ top: consoleEl.scrollHeight, behavior: 'smooth' });
  jumpBtn.hidden = true;
});

/* ---------- 行模型 ---------- */

/**
 * 严重级别判定。
 *
 * **只看正文，不看来源**：模组 TCP 日志里同样会打出 `[error]`，
 * 早期版本在函数开头对模组行直接 `return 'mod'`，导致模组报错
 * 永远进不了「错误」页——这是本次要修的核心缺陷。
 *
 * 只认 `[error]`：游戏与 MODSDK 的日志级别统一是「小写方括号」格式，
 * 实测本机 177 个日志文件、数万行里，错误行全部形如
 * `20:15:15[Json][error]- ...`。曾尝试额外匹配 `Traceback` / `Exception`，
 * 但全量日志中这两个词零命中，属于没有证据的臆测规则，
 * 反而会把正文里恰好提到 exception 的普通行误判成错误，故不采用。
 */
function classify(text) {
  const lower = text.toLowerCase();
  if (lower.includes('[error]')) return 'error';
  if (lower.includes('[warn]')) return 'warn';
  return 'info';
}

function isNoise(text) {
  const lower = text.toLowerCase();
  return NOISE.some((token) => lower.includes(token));
}

function pushLine(raw) {
  const text = String(raw.text ?? raw).replace(/\s+$/, '');
  if (state.noiseFilter && text.trim() === '') return;
  if (state.noiseFilter && isNoise(text)) return;

  const line = {
    time: raw.time || clockOf(),
    source: raw.source || 'game',
    channel: raw.channel || 'game',
    pipe: raw.pipe || '',
    text,
    kind: classify(text)
  };

  state.lines.push(line);
  if (state.lines.length > MAX_LINES) {
    const excess = state.lines.length - MAX_LINES;
    state.lines.splice(0, excess);
    state.dropped += excess;
    $('#footDropped').textContent = `已丢弃 ${state.dropped} 行`;
    renderAll();
    return;
  }

  if (matchesFilter(line)) {
    consoleEl.append(buildRow(line));
  }

  updateCounts();

  if (following) {
    consoleEl.scrollTop = consoleEl.scrollHeight;
  } else {
    jumpBtn.hidden = false;
  }
}

/**
 * 页签语义：
 *   all   —— 全部
 *   game  —— 游戏进程管道（stdout / stderr）
 *   mod   —— 模组 TCP 通道
 *   error —— 带 [error] 的日志（跨通道，任何来源都算）
 *
 * 「错误」是**级别**筛选，与前三个**通道**筛选不是同一维度，
 * 因此不能合并成一个 kind 比较，必须分开判断。
 */
function matchesFilter(line) {
  if (state.filter === 'game' && line.channel !== 'game') return false;
  if (state.filter === 'mod' && line.channel !== 'mod') return false;
  if (state.filter === 'error' && line.kind !== 'error') return false;
  if (state.query && !line.text.toLowerCase().includes(state.query)) return false;
  return true;
}

/** 来源标记的展示文案：区分进程的 stdout / stderr 与模组 TCP */
const SOURCE_LABEL = {
  stdout: 'STDOUT',
  stderr: 'STDERR',
  tcp: 'MOD',
  system: 'SYS'
};

function buildRow(line) {
  const row = el('div', {
    class: `log-line ${line.kind} ${line.channel}${line.pipe ? ` ${line.pipe}` : ''}`
  }, [
    el('span', { class: 'log-time', text: line.time }),
    el('span', { class: 'log-src', text: SOURCE_LABEL[line.source] || line.source }),
    el('span', { class: 'log-text', text: line.text })
  ]);

  if (state.query && line.text.toLowerCase().includes(state.query)) {
    row.classList.add('mark');
  }

  return row;
}

function renderAll() {
  const fragment = document.createDocumentFragment();
  const visible = state.lines.filter(matchesFilter);

  visible.forEach((line) => fragment.append(buildRow(line)));
  consoleEl.replaceChildren(fragment);

  if (consoleEl.firstChild === null) {
    consoleEl.append(emptyState());
  }

  updateCounts();
  if (following) consoleEl.scrollTop = consoleEl.scrollHeight;
}

/**
 * 空状态文案随筛选条件变化。
 *
 * 只有「全部」页没有内容才真的是在等游戏输出；切到「游戏」「模组」
 * 「错误」页时缓冲里其实有日志，只是当前通道/级别没有匹配项。
 * 一律显示「等待游戏输出」会让用户以为日志没进来。
 */
const EMPTY_HINT = {
  all: ['等待游戏输出…', '游戏启动后通常需要几秒才开始产生日志'],
  game: ['还没有游戏进程输出', '游戏启动后 stdout / stderr 会显示在这里'],
  mod: ['还没有模组日志', '模组通过 TCP 通道连上后才会出现输出'],
  error: ['没有错误日志', '带 [error] 的日志会汇总到这里']
};

function emptyState() {
  const [text, hint] = EMPTY_HINT[state.filter] || EMPTY_HINT.all;
  return el('div', { class: 'log-empty' }, [
    icon('#i-terminal'),
    el('span', { text }),
    el('span', { class: 'log-empty-hint', text: hint })
  ]);
}

function updateCounts() {
  const visible = state.lines.filter(matchesFilter).length;
  $('#footCount').textContent = `${visible.toLocaleString('zh-CN')} 行`;
}

/* ---------- 搜索 ---------- */

function runSearch(query) {
  state.query = query.trim().toLowerCase();
  state.matchIndex = -1;
  state.matches = [];

  if (state.query) {
    state.lines.forEach((line, index) => {
      if (line.text.toLowerCase().includes(state.query)) state.matches.push(index);
    });
  }

  $('#searchCount').textContent = state.query
    ? state.matches.length > 0
      ? `${state.matches.length} 处`
      : '无结果'
    : '';

  renderAll();
}

function jumpMatch(direction) {
  if (state.matches.length === 0) return;

  state.matchIndex =
    (state.matchIndex + direction + state.matches.length) % state.matches.length;

  $('#searchCount').textContent = `${state.matchIndex + 1} / ${state.matches.length}`;

  const lineIndex = state.matches[state.matchIndex];
  const visible = state.lines.filter(matchesFilter);
  const target = visible.findIndex((line) => line === state.lines[lineIndex]);
  if (target < 0) return;

  const node = consoleEl.children[target];
  if (node) {
    following = false;
    node.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }
}

/* ============================================================
   控制台字号缩放（Ctrl + / Ctrl - / Ctrl 0）
   ============================================================ */

const ZOOM = {
  min: 12,
  max: 28,
  step: 1,
  default: 12,
  storageKey: 'mcdev.logFontSize'
};

const zoomState = {
  size: ZOOM.default
};

function applyLogFontSize(size, { persist = true } = {}) {
  const next = Math.min(ZOOM.max, Math.max(ZOOM.min, Math.round(size)));

  // 在缩放前记录视口跟随状态与底部距离，缩放后补偿滚动
  const distanceFromBottom = consoleEl.scrollHeight - consoleEl.scrollTop - consoleEl.clientHeight;
  const wasFollowing = following;

  zoomState.size = next;
  document.documentElement.style.setProperty('--log-font-size', `${next}px`);

  // 缩放会改变内容总高，需要重新结算一次滚动位置
  if (wasFollowing) {
    consoleEl.scrollTop = consoleEl.scrollHeight;
  } else {
    // 冻结视口：保持原本贴近底部的相对位置，避免内容跳动
    const nextDistance = consoleEl.scrollHeight - consoleEl.clientHeight;
    consoleEl.scrollTop = Math.max(0, nextDistance - distanceFromBottom);
  }

  updateZoomHint();

  if (persist) {
    try {
      window.localStorage.setItem(ZOOM.storageKey, String(next));
    } catch {
      /* 隐私模式下忽略 */
    }
  }

  return next;
}

function updateZoomHint() {
  const hint = $('#zoomLevel');
  if (hint) hint.textContent = `${zoomState.size}px`;
}

function readLogFontSize() {
  try {
    const raw = window.localStorage.getItem(ZOOM.storageKey);
    const parsed = Number.parseInt(raw ?? '', 10);
    if (Number.isFinite(parsed)) return parsed;
  } catch {
    /* 忽略 */
  }
  return ZOOM.default;
}

function resetZoom() {
  applyLogFontSize(ZOOM.default);
  toast(`字号已重置为 ${ZOOM.default}px`);
}

/**
 * Ctrl + / - / 0 缩放，并兼容：
 * · Ctrl+Shift+=（多数键盘上 + 需要 Shift）
 * · Ctrl + 数字键盘 +/-（event.key 为 'Add' / 'Subtract'）
 * · Ctrl + 滚轮
 */
function initZoom() {
  applyLogFontSize(readLogFontSize(), { persist: false });

  window.addEventListener(
    'keydown',
    (event) => {
      const ctrl = event.ctrlKey || event.metaKey;
      if (!ctrl || event.altKey) return;

      const key = event.key;

      if (key === '=' || key === '+' || key === 'Add') {
        event.preventDefault();
        applyLogFontSize(zoomState.size + ZOOM.step);
        return;
      }

      if (key === '-' || key === '_' || key === 'Subtract') {
        event.preventDefault();
        applyLogFontSize(zoomState.size - ZOOM.step);
        return;
      }

      if (key === '0') {
        event.preventDefault();
        resetZoom();
      }
    },
    true
  );

  // Ctrl + 滚轮：向上放大，向下缩小
  consoleEl.addEventListener(
    'wheel',
    (event) => {
      if (!(event.ctrlKey || event.metaKey)) return;
      event.preventDefault();
      applyLogFontSize(zoomState.size + (event.deltaY < 0 ? ZOOM.step : -ZOOM.step));
    },
    { passive: false }
  );

  const reset = $('#btnZoomReset');
  if (reset) reset.addEventListener('click', resetZoom);
}

/* ---------- 工具栏 ---------- */

function initToolbar() {
  const search = $('#logSearch');

  search.addEventListener('input', () => {
    runSearch(search.value);
  });

  search.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      jumpMatch(event.shiftKey ? -1 : 1);
    }
  });

  $('#searchNext').addEventListener('click', () => jumpMatch(1));
  $('#searchPrev').addEventListener('click', () => jumpMatch(-1));

  $('#logFilter').addEventListener('click', (event) => {
    const btn = event.target.closest('button[data-filter]');
    if (!btn) return;
    state.filter = btn.dataset.filter;
    $$('#logFilter button').forEach((node) => {
      node.setAttribute('aria-selected', String(node === btn));
    });
    renderAll();
  });

  $('#btnFilter').addEventListener('click', () => {
    state.noiseFilter = !state.noiseFilter;
    $('#btnFilter').classList.toggle('active', state.noiseFilter);
    toast(state.noiseFilter ? '已开启噪音过滤' : '已关闭噪音过滤');
    renderAll();
  });

  $('#btnClear').addEventListener('click', () => {
    state.lines = [];
    state.dropped = 0;
    $('#footDropped').textContent = '已丢弃 0 行';
    renderAll();
    toast('已清屏');
  });

  $('#btnSave').addEventListener('click', saveLog);

  $('#btnFilter').classList.add('active');
}

/**
 * 保存当前日志到用户选定的文件。
 *
 * 渲染进程开着 contextIsolation、没有 fs，所以必须分两步：
 *   1. window.mcdev.dialog.saveFile() —— 只弹保存对话框，返回绝对路径或 null
 *   2. window.mcdev.file.writeText()  —— 主进程按 UTF-8 真正写盘
 * 两步缺一不可：只做第一步会「选完路径什么都没写」，正是本轮要消灭的假实现。
 *
 * 保存内容取 state.lines（完整缓冲，上限 10000 行），而不是当前筛选后的可见行：
 * 用户点「保存」的意图是留档，把「错误」页签下保存成只剩错误行，会静默丢数据。
 * 行格式与界面上看到的一致（时间 来源 正文），来源用 STDOUT / STDERR / MOD / SYS。
 */
async function saveLog() {
  if (state.lines.length === 0) {
    toast('还没有日志可保存', 'error');
    return;
  }

  const button = $('#btnSave');
  button.setAttribute('aria-disabled', 'true');

  try {
    const stamp = timestampForFileName();
    const target = await window.mcdev.dialog.saveFile({
      title: '保存日志',
      defaultName: `mcdev-log-${stamp}.txt`,
      filters: [
        { name: '文本文件', extensions: ['txt'] },
        { name: '所有文件', extensions: ['*'] }
      ]
    });
    // 用户取消：不写盘、不提示。取消不是错误，弹提示只会打扰。
    if (!target) return;

    const result = await window.mcdev.file.writeText({
      path: target,
      content: formatLogText()
    });

    toast(`日志已保存（${state.lines.length.toLocaleString('zh-CN')} 行，${formatKb(result.bytes)}）`);
  } catch (error) {
    toast(error && error.message ? error.message : '保存失败', 'error');
  } finally {
    button.removeAttribute('aria-disabled');
  }
}

/** 文件名时间戳：2026-11-29-144012，无空格无冒号，Windows 文件名合法 */
function timestampForFileName(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  );
}

/** 把行模型拼成纯文本：每行「时间 来源 正文」，头部带一段来源说明 */
function formatLogText() {
  const header = [
    `MCDevStudio 测试日志（导出 ${timestampForFileName()}）`,
    `共 ${state.lines.length} 行${state.dropped > 0 ? `，此前已丢弃 ${state.dropped} 行` : ''}`,
    '─'.repeat(48),
    ''
  ];

  const body = state.lines.map((line) => {
    const source = SOURCE_LABEL[line.source] || line.source;
    return `${line.time} ${source} ${line.text}`;
  });

  return header.concat(body).join('\r\n') + '\r\n';
}

/** 主进程回的是字节数，落到界面用 KB 更直观（日志文件不会到 MB 级） */
function formatKb(bytes) {
  const kb = Number(bytes) / 1024;
  if (!Number.isFinite(kb) || kb < 1) return '小于 1 KB';
  return `${kb.toFixed(1)} KB`;
}

/* ---------- 窗口控制 ---------- */

function initWindow() {
  $('#winMin').addEventListener('click', () => window.mcdev?.window.minimize());
  $('#winMax').addEventListener('click', () => window.mcdev?.window.toggleMaximize());
  $('#winClose').addEventListener('click', () => window.mcdev?.window.close());

  const applyMaxIcon = (maximized) => {
    const use = $('#winMaxIcon use');
    if (use) use.setAttribute('href', maximized ? '#i-restore' : '#i-square');
  };
  window.mcdev?.window.isMaximized().then(applyMaxIcon);
  window.mcdev?.window.onState((payload) => applyMaxIcon(payload.maximized));
}

function setStatus(text, kind) {
  $('#statusText').textContent = text;
  $('#statusDot').className = `dot${kind ? ` ${kind}` : ''}`;
}

/* ---------- 真实日志源：轮询业务内核 ---------- */

const poll = {
  timer: null,
  seq: 0,
  active: false,
  errors: 0,
  startedAt: 0,
  gotFirstLine: false,
  // 会话结束只提示一次，避免每 500ms 重复追加「游戏已退出」
  ended: false,
  // 是否真的观察到过运行中：没有的话，「已退出」是误报
  seenRunning: false,
  // 本窗口是否跟随测试会话（游戏退出后会被主进程自动关闭）
  followSession: false
};

/**
 * 把内核返回的 source 映射成界面模型。
 *
 * 内核的 source 是具体的**物理通道**（stdout / stderr / tcp / system），
 * 界面需要的是两层信息：
 *   channel —— 大类（game / mod / system），决定「游戏」「模组」页签
 *   source  —— 具体通道，决定来源标记显示 STDOUT / STDERR / MOD / SYS
 *
 * 关键点：**stderr 归入 game 通道**。stderr 是游戏进程自己的错误流，
 * 不是模组 TCP 的内容，混进「模组」页会让用户以为模组报错。
 */
function mapSource(source) {
  if (source === 'tcp') return { channel: 'mod', source: 'tcp', pipe: '' };
  if (source === 'stderr') return { channel: 'game', source: 'stderr', pipe: 'stderr' };
  if (source === 'system') return { channel: 'system', source: 'system', pipe: '' };
  // stdout 与未知来源都按游戏进程处理：内核只会推这四种
  return { channel: 'game', source: 'stdout', pipe: 'stdout' };
}

/**
 * 启动初期游戏还在初始化（实测约 7~9 秒才开始输出），
 * 这段时间的状态要如实告知用户，不能让人以为卡死了。
 */
function updateWaitingStatus() {
  if (poll.gotFirstLine) return;
  // 会话已结束就不再反复写「等待游戏输出」——那会盖掉
  // syncSessionStatus 设好的「游戏已退出」，状态区与正文自相矛盾。
  if (poll.ended) return;

  const elapsed = Date.now() - poll.startedAt;
  if (elapsed < 3000) {
    setStatus('正在启动游戏…', 'warn');
  } else if (elapsed < 15000) {
    setStatus(`等待游戏输出（${Math.round(elapsed / 1000)}s）`, 'warn');
  } else {
    setStatus('暂无输出，请确认游戏进程是否正常', 'danger');
  }
}

async function pullLogs(initial = false) {
  if (!window.mcdev?.invoke) return;

  try {
    if (initial) {
      const result = await window.mcdev.invoke('log.history', {});
      poll.seq = result.latestSeq || 0;
      poll.active = true;
      poll.startedAt = Date.now();

      result.lines.forEach((line) => {
        pushLine({
          time: (line.time || '').slice(11, 19) || clockOf(),
          ...mapSource(line.source),
          text: line.text
        });
      });

      if (result.lines.length > 0) {
        poll.gotFirstLine = true;
      }

      const status = await window.mcdev.invoke('test.status', {}).catch(() => null);
      if (status && status.running) {
        setStatus(`游戏运行中 PID ${status.pid}`, 'ok');
      } else {
        updateWaitingStatus();
      }
      return;
    }

    const result = await window.mcdev.invoke('log.since', { seq: poll.seq });
    if (result.lines.length === 0) {
      poll.errors = 0;
      updateWaitingStatus();
      // 没有新日志也要核对运行态：游戏可能在「一行都不输出」的情况下退出，
      // 只在内核有增量时才查，窗口就会永远停在假运行态上。
      await syncSessionStatus();
      return;
    }

    poll.seq = result.latestSeq || poll.seq;
    poll.errors = 0;
    poll.gotFirstLine = true;

    result.lines.forEach((line) => {
      pushLine({
        time: (line.time || '').slice(11, 19) || clockOf(),
        ...mapSource(line.source),
        text: line.text
      });
    });

    await syncSessionStatus();
  } catch (error) {
    poll.errors += 1;
    if (poll.errors === 3) {
      setStatus('日志连接中断', 'danger');
    }
  }
}

/**
 * 同步运行态到标题栏状态区。
 *
 * 窗口本身由主进程负责在会话结束后关闭（见 main.js `pollLogSession`），
 * 这里只负责在关窗前的最后一段时间把状态改成「游戏已退出」，
 * 让用户明白窗口为什么会自己消失，而不是毫无征兆地丢掉。
 */
async function syncSessionStatus() {
  const status = await window.mcdev.invoke('test.status', {}).catch(() => null);
  if (!status) return;

  if (status.running) {
    poll.seenRunning = true;
    setStatus(`游戏运行中 PID ${status.pid}`, 'ok');
    return;
  }

  // 从未观察到运行中就报「已退出」是误报：手动打开日志窗翻历史输出时，
  // 本来就没有会话，不该冒出一句退出提示。
  if (!poll.seenRunning || poll.ended) return;

  poll.ended = true;
  // 跟随会话的窗口由主进程在稍后自动关闭，措辞要说明这一点；
  // 手动打开的窗口不会关，只报「已退出」。
  setStatus(poll.followSession ? '游戏已退出，窗口即将关闭' : '游戏已退出', 'warn');

  // 走正常的行模型而不是直接 append 节点：
  // 直接 append 会让底栏行数、筛选、空状态三者与实际内容脱节。
  state.lines.push({
    time: clockOf(),
    source: 'system',
    channel: 'system',
    pipe: '',
    text: '游戏进程已退出，本次测试结束',
    kind: 'info'
  });
  renderAll();
}

function startPolling() {
  if (poll.timer) return;

  pullLogs(true);

  // 500ms 轮询：足够实时，又不会把主进程压满
  poll.timer = window.setInterval(() => pullLogs(false), 500);

  // 窗口关闭时停止
  window.addEventListener('beforeunload', () => {
    if (poll.timer) window.clearInterval(poll.timer);
  });
}

/* ---------- 启动 ---------- */

/**
 * 供自动化探针使用的注入入口。
 *
 * 真实验收需要「三种通道各来一批样例，再切页签核对可见行」，
 * 直接造 DOM 节点会绕过 classify / matchesFilter / 空状态这三处真正的逻辑，
 * 测了等于没测。所以这里把**行模型入口**暴露出去，让探针走完整管线。
 *
 * 只在日志窗自身模块里挂载，主窗口没有这个对象，不构成额外的对外接口。
 */
window.MC_LOG_TEST = function apply(lines) {
  const list = Array.isArray(lines) ? lines : [];
  list.forEach((raw) => {
    pushLine({
      time: raw.time || clockOf(),
      ...mapSource(raw.source),
      text: String(raw.text ?? '')
    });
  });
  // 注入等同「已经收到过输出」，否则状态栏会一边显示「等待游戏输出」
  // 一边下面列着几行日志，自相矛盾
  if (list.length > 0) {
    poll.gotFirstLine = true;
    if (!poll.ended && $('#statusText').textContent.startsWith('等待')) {
      setStatus('日志已接入', 'ok');
    }
  }
  renderAll();
  return state.lines.length;
};

/** 切换筛选页签（探针用，等价于点一下按钮） */
window.MC_LOG_FILTER = function apply(filter) {
  state.filter = filter;
  $$('#logFilter button').forEach((node) => {
    node.setAttribute('aria-selected', String(node.dataset.filter === filter));
  });
  renderAll();
  return state.lines.filter(matchesFilter).length;
};

function boot() {
  // 主题与动效偏好由主窗口广播，子窗口不再自带硬编码主题
  syncAppearance();

  initWindow();
  initZoom();
  initToolbar();
  renderAll();
  startPolling();
}

/** 读取窗口模式后再启动轮询，避免第一条状态提示用错措辞 */
async function bootAsync() {
  const follows = await window.mcdev?.log.followsSession().catch(() => false);
  poll.followSession = Boolean(follows);
  boot();
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', bootAsync);
} else {
  bootAsync();
}
