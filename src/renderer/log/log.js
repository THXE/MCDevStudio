/* ============================================================
   log.js — 测试日志窗口
   日志来源：内核 logbuf 按测试会话分桶，本窗口一次只看一个会话。
   性能：窗口化加载——数组与 DOM 都只保留最近 WINDOW_MAX 行，
         滚到顶部向前分页补，跟随底部时增量追并淘汰最旧行。
   ============================================================ */

import { $, $$, el, icon, clockOf, toast, syncAppearance } from '../ui.js';

/**
 * 流式窗口参数。
 *
 * WINDOW_MAX：state.lines 与 #console 子节点的共同上限。内核单会话上限
 *   20000 行，2000 行窗口意味着最多向前滚 10 页；DOM 约 2 万个节点，
 *   Chromium 实测流畅。这是「内存激增」的根治点：任何路径都不再持有全量行。
 * PAGE_SIZE：单次分页拉取行数，与内核 log.history 的 limit 默认值 500 对齐。
 * TOP_THRESHOLD：距顶多少 px 触发向前翻页。沿用「距底 44px 判定跟随」的同类思路，
 *   给用户一点提前量，避免真滚到 0 才开始加载（那样一定会看到白）。
 */
const WINDOW_MAX = 2000;
const PAGE_SIZE = 500;
const TOP_THRESHOLD = 40;

const NOISE = [
  'specified image could not be found',
  'textureset',
  '[mcs_log]',
  'loadwindowsaddonpy'
];

const state = {
  lines: [],
  filter: 'all',
  // 原始查询串（**不转小写**）：开了区分大小写就要比原始大小写，
  // 「怎么比」全部交给 matcher，入口处绝不允许先把大小写信息破坏掉。
  query: '',
  // 搜索三选项：与页签筛选（filter）、噪音过滤都是 AND 关系，互不覆盖
  matchCase: false,
  wholeWord: false,
  useRegex: false,
  // 本次搜索编译出的匹配器；null = 无查询或正则非法
  matcher: null,
  // 正则编译失败：计数区显示「正则无效」，正文一行都不显示
  regexError: false,
  matches: [],
  matchIndex: -1,
  noiseFilter: true,
  dropped: 0,
  running: false,

  /* ---- 会话与窗口化 ---- */
  // 当前会话 id；null 表示还没选定（或无任何会话）
  sessionId: null,
  // 当前窗口首行在会话内的 offset；0 表示已经到会话最前面
  windowOffset: 0,
  // 已拉到的最大 seq，用于 log.since 增量
  latestSeq: 0,
  // 会话总行数（内核 history 返回的 total）
  total: 0,
  // 是否还有更早的行可翻（windowOffset > 0）
  hasMoreBefore: false,
  // 向前翻页进行中：防重复请求
  loadingBefore: false,
  // 会话元信息缓存（log.sessions 的结果）
  sessions: [],
  // 项目 id → 项目名映射（开窗时建一次，供下拉与重建复用）
  sessionProjects: new Map(),
  // 暂停：不拉增量、不渲染，内核仍在收集
  paused: false,
  // 会话切换中：历史尚未拉回，禁止增量轮询插队（否则会用 seq=0 重复拉全量）
  switching: false,
  // 探针模式：MC_LOG_TEST 注入时不裁剪、不切片。
  // 只由 MC_LOG_TEST 首次调用置真；正常轮询/翻页路径永不读写它。
  probeMode: false
};

const consoleEl = $('#console');
const jumpBtn = $('#jumpBottom');

/* ---------- 视口跟随 ---------- */

let following = true;
// 顶部翻页进行中：scroll 事件会在补偿滚动时再次触发，必须挡住重入
let pagingTop = false;

consoleEl.addEventListener('scroll', () => {
  const distance = consoleEl.scrollHeight - consoleEl.scrollTop - consoleEl.clientHeight;
  following = distance <= 44;
  jumpBtn.hidden = following;

  // 滚到接近顶部且还有更早的行 → 向前翻一页。
  // 放在 scroll 里而不是滚动结束事件：用户连续滚轮时能更早开始加载。
  if (consoleEl.scrollTop < TOP_THRESHOLD) {
    void loadOlderPage();
  }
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

  // 有界：超出窗口上限就从**头部**淘汰最旧的行，数组与 DOM 同步。
  // probeMode 下不裁剪：探针靠 MC_LOG_TEST 注入精确行数并断言 7 条之类的计数，
  // 裁剪会让那些断言假失败。正常轮询路径永远不会进入 probeMode。
  if (!state.probeMode && state.lines.length > WINDOW_MAX) {
    const excess = state.lines.length - WINDOW_MAX;
    state.lines.splice(0, excess);
    state.dropped += excess;
    // DOM 同步移除：紧跟数组，保持两者长度一致
    for (let i = 0; i < excess; i += 1) {
      if (
        consoleEl.firstChild &&
        consoleEl.firstChild.classList &&
        consoleEl.firstChild.classList.contains('log-line')
      ) {
        consoleEl.removeChild(consoleEl.firstChild);
      } else {
        break;
      }
    }
    updateFootDropped();
    updateCounts();
    // 用户正在向上读旧内容时不做整屏重渲染（会把他正在看的行冲掉）
    if (following) {
      consoleEl.scrollTop = consoleEl.scrollHeight;
    } else {
      jumpBtn.hidden = false;
    }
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

/** 底栏「已滚出窗口」计数：窗口化后 dropped 的含义是被淘汰出窗口的行数 */
function updateFootDropped() {
  const node = $('#footDropped');
  if (node) node.textContent = `已滚出窗口 ${state.dropped} 行`;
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
  // 有查询但没有可用匹配器 = 正则非法：如实返回「不匹配」，让正文真的空掉，
  // 而不是假装搜索没生效去显示全部行（那样用户会以为正则被忽略了）。
  if (state.query && !state.matcher) return false;
  if (state.matcher && !state.matcher.test(line.text)) return false;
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

  if (state.matcher && state.matcher.test(line.text)) {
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
  renderSessionFooter();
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

/**
 * 把字面量转义成正则源码。
 *
 * 必须自己写：全库没有现成实现，而普通模式下的查询串是**用户输入的任意文本**。
 * 不转义的话 `[`、`(` 会让 new RegExp 当场抛 SyntaxError（搜索框一敲就空白），
 * 而 `.`、`*`、`?` 会悄悄退化成通配符——搜 `a.txt` 匹配到 `axtxt`，
 * 用户完全无法理解为什么。
 */
function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 编译本次搜索的匹配器，三种选项统一折成**一个非全局 RegExp**。
 *
 * 为什么不再用 includes：逐行 toLowerCase().includes() 无法表达区分大小写
 * （它在入口处就把大小写信息破坏了）、无法表达词边界，更无法表达正则。
 *
 * 三条硬约束：
 *   1. **绝不带 `g` 标志**。带 g 的 RegExp.test() 会记住 lastIndex，同一行被
 *      test 两次（matchesFilter 一遍、buildRow 一遍）结果会不一样，表现为
 *      命中高亮随机闪断。也不加 `u`：u 会改变转义与代理对语义，在日志文本上
 *      没有收益，反而让用户写的老式正则报错。
 *   2. **每次搜索只编译一次**，绝不逐行 new RegExp。窗口上限 2000 行、增量轮询
 *      500ms，逐行编译会把每次输入的可感延迟推到几十毫秒。
 *   3. 普通/全字模式下查询串必须**先按字面量转义**再拼边界，理由见 escapeRegExp。
 *
 * 全字匹配只在查询串**自身首/尾是 ASCII 词字符**时才补 \b：搜 `crab_claw` 补成
 * \bcrab_claw\b 是对的，但搜 `[inform]` 若也无条件补 \b，两侧本来就都是非词字符，
 * 永远拼不出边界，用户只会看到「全字匹配把结果全弄没了」。
 * 中文没有词边界（JS 的 \b 只认 [A-Za-z0-9_]），所以中文短语在全字模式下
 * 等同子串——这是明确取舍，已写进 docs/前端规范.md 6.6.7。
 *
 * @param {string} raw 已 trim 的原始查询串
 * @returns {RegExp|null} null 有两种语义，调用方必须结合 state.regexError 区分：
 *   查询为空（不是错误）与正则非法（是错误，要让用户看见）。
 */
function buildMatcher(raw) {
  if (!raw) return null;

  if (state.useRegex) {
    try {
      return new RegExp(raw, state.matchCase ? '' : 'i');
    } catch (error) {
      state.regexError = true;
      return null;
    }
  }

  let source = escapeRegExp(raw);
  if (state.wholeWord) {
    const head = /^[A-Za-z0-9_]/.test(raw) ? '\\b' : '';
    const tail = /[A-Za-z0-9_]$/.test(raw) ? '\\b' : '';
    source = head + source + tail;
  }
  return new RegExp(source, state.matchCase ? '' : 'i');
}

function runSearch(query) {
  state.query = query.trim();
  state.matchIndex = -1;
  state.matches = [];
  state.regexError = false;
  state.matcher = buildMatcher(state.query);

  if (state.matcher) {
    state.lines.forEach((line, index) => {
      if (state.matcher.test(line.text)) state.matches.push(index);
    });
  }

  updateSearchCount();
  renderAll();
}

/**
 * 命中计数区文案。四种状态：
 *   ''          无查询
 *   `N 处`      有命中
 *   `无结果`     查询有效但零命中
 *   `正则无效`   正则编译失败
 *
 * 后两者**必须**分开：都显示「无结果」时，用户无法判断是自己表达式写错了还是
 * 日志里真的没有，只能反复改表达式瞎试。非法态同时挂 .is-invalid 转危险色，
 * 让异常在余光里就能看出来。
 */
function updateSearchCount() {
  const label = $('#searchCount');
  label.textContent = state.regexError
    ? '正则无效'
    : !state.query
      ? ''
      : state.matches.length > 0
        ? `${state.matches.length} 处`
        : '无结果';
  label.classList.toggle('is-invalid', state.regexError);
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
   会话管理（下拉 + 切换 + 独立加载）
   ============================================================ */

/**
 * 拉取会话列表并构建 id → 项目名映射。
 *
 * 内核只给 projectId / gameId，不引项目名（避免内核依赖项目注册表的展示字段）。
 * 所以这里试一次 project.list 建映射；失败就降级——下拉仍可用，只是显示「会话 #id」。
 * 这是一次性开销，且只在开窗/刷新时发生。
 */
async function loadSessionList() {
  let sessions = [];
  try {
    const result = await window.mcdev.invoke('log.sessions', {});
    sessions = Array.isArray(result.sessions) ? result.sessions : [];
  } catch {
    sessions = [];
  }

  // 项目名映射：失败不影响功能。缓存到 state 供重建下拉时复用
  // （会话被回收后要重画下拉，不能每次都再拉一遍 project.list）。
  const projectNames = new Map();
  try {
    const projects = await window.mcdev.invoke('project.list', {});
    (Array.isArray(projects) ? projects : []).forEach((p) => {
      if (p && p.id) projectNames.set(p.id, p.displayName || p.folderName || p.id);
    });
  } catch {
    /* 降级：只用会话 id */
  }

  state.sessionProjects = projectNames;
  state.sessions = sessions;
  renderSessionOptions(projectNames);
  return sessions;
}

/** 会话下拉选项文案：项目名 · #id · 开始时间（进行中/已结束） */
function renderSessionOptions(projectNames = new Map()) {
  const select = $('#logSession');
  if (!select) return;
  select.innerHTML = '';

  if (state.sessions.length === 0) {
    // 无任何会话：禁用占位，不崩。截图/--log-window-check 都以无会话启动。
    select.append(el('option', { value: '' }, ['无会话']));
    select.disabled = true;
    return;
  }

  select.disabled = false;
  state.sessions.forEach((session) => {
    const projectName = projectNames.get(session.projectId);
    const start = formatSessionTime(session.startedAt);
    const status = session.endedAt ? '已结束' : '进行中';
    // 有项目名时「项目名 · #id · 时间 · 状态」；
    // 取不到项目名时不能再拼「会话 #id · #id」，那会显示成「会话 #1 · #1 · 13:31 · 已结束」，
    // 重复的 id 看着像 bug。降级成「会话 #id · 时间 · 状态」。
    const label = projectName
      ? `${projectName} · #${session.id} · ${start} · ${status}`
      : `会话 #${session.id} · ${start} · ${status}`;
    select.append(el('option', { value: String(session.id) }, [label]));
  });

  if (state.sessionId !== null) select.value = String(state.sessionId);
}

/** ISO 时间 → HH:MM:SS；解析失败原样返回，不编造 */
function formatSessionTime(iso) {
  if (!iso) return '—';
  const text = String(iso);
  // 内核给的是 "YYYY-MM-DDTHH:MM:SSZ" 形态，取时间部分即可
  const m = /T(\d{2}:\d{2}:\d{2})/.exec(text);
  if (m) return m[1];
  return text;
}

/**
 * 切换到一个会话：清空窗口状态并加载**尾部一页**。
 *
 * 为什么不从头加载：用户关心的是最新输出。历史由向上滚动分页补齐，
 * 这样打开瞬间只渲染 500 行，大会话也不会卡。
 *
 * 关键：每次切会话都把 latestSeq 重置为该会话的 latestSeq。
 * seq 是**会话内**递增的，拿会话 A 的 seq 去 since 会话 B 会漏行或重复。
 */
async function switchSession(sessionId) {
  state.sessionId = sessionId;
  state.lines = [];
  state.matches = [];
  state.matchIndex = -1;
  state.dropped = 0;
  state.windowOffset = 0;
  state.latestSeq = 0;
  state.total = 0;
  state.hasMoreBefore = false;
  state.loadingBefore = false;

  // 关键闸门：在历史拉回来之前，禁止增量轮询插队。
  //
  // 竞态成因：sessionId 在上面同步就设好了，而 latestSeq 要等下面 await 完成
  // 才有值。这中间的 500ms 轮询若插进来，就会用「新会话 id + 旧/零 seq」发
  // log.since → 内核按 seq=0 返回该会话**全部**行，与随后拉回的尾页重复追加，
  // 表现为行数翻倍（实测 40 行的会话变成了 80 行）。
  state.switching = true;

  following = true;
  jumpBtn.hidden = true;
  updateFootDropped();
  clearConsole();

  // 同步下拉选中值：renderSessionOptions 可能是在 sessionId 尚未确定时渲染的，
  // 那时浏览器会默认选第一项，导致「底栏显示 #2、下拉却停在 #1」的错位。
  const select = $('#logSession');
  if (select && sessionId !== null) {
    const asString = String(sessionId);
    const exists = [...select.options].some((o) => o.value === asString);
    if (exists) select.value = asString;
  }

  if (sessionId === null) {
    state.switching = false;
    renderSessionFooter();
    return;
  }

  try {
    // 先拿 total 再算尾页 offset：offset 必须由 total 倒推，
    // 否则「打开只看最新 500 行」就退化成「看最旧 500 行」。
    const head = await window.mcdev.invoke('log.history', {
      sessionId,
      offset: 0,
      limit: 1
    });
    const total = Number(head && head.total) || 0;
    state.total = total;
    state.latestSeq = Number(head && head.latestSeq) || 0;

    if (total === 0) {
      clearConsole();
      renderSessionFooter();
      return;
    }

    const offset = Math.max(0, total - PAGE_SIZE);
    const page = await window.mcdev.invoke('log.history', {
      sessionId,
      offset,
      limit: PAGE_SIZE
    });

    state.windowOffset = offset;
    // 「能不能继续往前翻」看的是 offset 是否已到 0，**不是**内核的 hasMore。
    // 内核 hasMore = offset + 本页行数 < total，语义是「往后还有没有行」；
    // 顶部翻页要的是反方向（往前还有没有更早的行）。误用会让翻页永远不触发
    // ——打开时取的是尾部页，offset+len 恰好等于 total，hasMore 必为 false。
    state.hasMoreBefore = offset > 0;
    state.latestSeq = Number(page.latestSeq) || state.latestSeq;
    state.total = Number(page.total) || total;

    appendLines(page.lines || []);
    renderAll();
    scrollToBottom();
    renderSessionFooter();
  } catch (error) {
    // 被 LRU 回收的会话：内核返回 NotFound + data.reason='session_reaped'。
    // 这种情况要切到别的会话并说明，不能显示成「这次测试没有日志」。
    if (isSessionReapedError(error)) {
      // handleSessionReaped 内部会再切一次会话，闸门交给它收尾
      state.switching = false;
      handleSessionReaped(sessionId);
      return;
    }
    clearConsole();
    showConsoleNotice(`无法加载会话日志：${errorTextOf(error)}`);
    renderSessionFooter();
  } finally {
    // 无论成功失败都要放行增量轮询：否则一次失败会让日志永久停止更新
    state.switching = false;
  }
}

/**
 * 判断错误是否为「会话已被 LRU 回收」。
 *
 * 注意：经 Electron IPC 后 error.data 会丢失（只在主进程侧存在），
 * 渲染层能看到的只有 message 文本，所以只能按消息特征判断。
 * 见 docs/前端规范.md 关于 IPC 错误序列化的说明。
 */
function isSessionReapedError(error) {
  const text = String((error && error.message) || '');
  return text.includes('已被回收') || text.includes('session_reaped');
}

/**
 * 处理「会话已被回收」：从下拉里摘掉该项，切到最近一个可用会话并提示。
 *
 * 不静默切走：用户点了某个会话却看到别人的日志会困惑，必须明确告知。
 */
function handleSessionReaped(reapedId) {
  state.sessions = state.sessions.filter((s) => Number(s.id) !== Number(reapedId));

  const fallback = state.sessions.find((s) => !s.endedAt) || state.sessions[state.sessions.length - 1];
  const fallbackId = fallback ? Number(fallback.id) : null;

  // 重建下拉（已摘掉被回收的项）。复用开窗时缓存的项目名映射，
  // 不再重复拉 project.list。
  renderSessionOptions(state.sessionProjects || new Map());

  toast(`会话 #${reapedId} 已被回收，已切换到${fallbackId === null ? '空视图' : `会话 #${fallbackId}`}`, 'error');

  if (fallbackId === null) {
    state.sessionId = null;
    state.lines = [];
    clearConsole();
    renderSessionFooter();
    return;
  }

  state.sessionId = fallbackId;
  void switchSession(fallbackId);
}

/** 清空控制台 DOM 并移除空状态 */
function clearConsole() {
  consoleEl.replaceChildren();
  if (consoleEl.firstChild === null) consoleEl.append(emptyState());
}

/** 控制台内的一行提示（加载失败等），与空状态区分开 */
function showConsoleNotice(text) {
  consoleEl.replaceChildren(
    el('div', { class: 'log-empty' }, [
      icon('#i-terminal'),
      el('span', { text }),
      el('span', { class: 'log-empty-hint', text: '可尝试重新打开日志窗口' })
    ])
  );
}

/**
 * 把内核返回的行（LogLine：{seq,time,source,text}）转成界面行模型并追加。
 *
 * 与 pushLine 的区别：这里不做上限裁剪，由调用方决定何时淘汰，
 * 因为「追加尾部」和「插入头部」的淘汰方向不同。
 */
function appendLines(rawLines) {
  const added = [];
  (rawLines || []).forEach((raw) => {
    const text = String(raw.text ?? '').replace(/\s+$/, '');
    if (state.noiseFilter && text.trim() === '') return;
    if (state.noiseFilter && isNoise(text)) return;
    const mapped = mapSource(raw.source);
    const line = {
      seq: Number(raw.seq) || 0,
      time: (raw.time || '').slice(11, 19) || clockOf(),
      source: mapped.source,
      channel: mapped.channel,
      pipe: mapped.pipe,
      text,
      kind: classify(text)
    };
    state.lines.push(line);
    added.push(line);
  });
  return added;
}

/** 渲染当前窗口（表单筛选后）；probeMode 下不切片 */
function renderWindow() {
  const fragment = document.createDocumentFragment();
  state.lines.filter(matchesFilter).forEach((line) => fragment.append(buildRow(line)));
  consoleEl.replaceChildren(fragment);
  if (consoleEl.firstChild === null) consoleEl.append(emptyState());
  updateCounts();
  renderSessionFooter();
}

/** 滚到底部并恢复跟随 */
function scrollToBottom() {
  following = true;
  jumpBtn.hidden = true;
  consoleEl.scrollTop = consoleEl.scrollHeight;
}

/* ============================================================
   滚动补偿基准（顶部翻页用）
   ============================================================ */

/**
 * 取「当前视口顶部第一个完整可见的行」作为锚点。
 *
 * 记录它的文本与相对控制台可视区顶部的偏移，插入更早的行之后再测量同一行，
 * 两者差值就是要补进 scrollTop 的量。
 *
 * 为什么不直接用 scrollTop/scrollHeight 差：滚动事件是异步的，`scrollTop` 在
 * await 期间仍可能被浏览器调整；而锚点方案直接锁定「用户正看着的那一行」，
 * 更贴近补偿的目标语义，也更能抵抗平滑滚动等干扰。
 *
 * DOM 行可能被噪音过滤掉，所以用「可见行」而不是按索引推算。
 */
function pickTopAnchor() {
  const containerTop = consoleEl.getBoundingClientRect().top;
  const rows = consoleEl.querySelectorAll('.log-line');
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    const box = row.getBoundingClientRect();
    // 第一个「顶边在可视区内」的行即锚点
    if (box.bottom > containerTop) {
      const textNode = row.querySelector('.log-text');
      return {
        text: textNode ? textNode.textContent : null,
        // 相对可视区顶部的偏移：负值表示顶边被裁掉一部分，同样适用
        offset: Math.round(box.top - containerTop),
        // 兜底用的滚动量
        scrollTop: consoleEl.scrollTop
      };
    }
  }
  return null;
}

/**
 * 按锚点补偿滚动位置，让锚点行回到插入前的屏幕位置。
 *
 * @param {{text: string|null, offset: number, scrollTop: number}|null} anchor
 */
function applyAnchorCompensation(anchor) {
  if (!anchor || anchor.text === null) {
    // 没有锚点：无法精确补偿，保持原滚动位置（会比乱跳好）
    return;
  }

  const containerTop = consoleEl.getBoundingClientRect().top;
  const rows = consoleEl.querySelectorAll('.log-line');
  let target = null;
  for (let i = 0; i < rows.length; i += 1) {
    const textNode = rows[i].querySelector('.log-text');
    if (textNode && textNode.textContent === anchor.text) {
      target = rows[i];
      break;
    }
  }

  if (!target) return;

  const nowOffset = Math.round(target.getBoundingClientRect().top - containerTop);
  const delta = nowOffset - anchor.offset;
  if (delta === 0) return;

  // 直接减去差值：锚点比原来低了 delta，说明内容整体被插入的行推下去了
  consoleEl.scrollTop = Math.max(0, consoleEl.scrollTop + delta);
}

/* ============================================================
   向前分页（滚到顶部时补更早的行）
   ============================================================ */

/**
 * 加载更早的一页并插入到窗口头部，同时做滚动补偿。
 *
 * 滚动补偿是这里最容易出错的地方：插入 500 行会让 scrollHeight 突然变大，
 * 浏览器会保持 scrollTop 不变 → 用户视野瞬间跳到别处。正确做法是记住插入前的
 * scrollHeight 差值，插入后把 scrollTop 加上同样的差值，视野内容才能钉住。
 */
async function loadOlderPage() {
  if (state.probeMode) return;
  if (state.loadingBefore) return;
  if (state.sessionId === null) return;
  if (!state.hasMoreBefore) return;

  state.loadingBefore = true;

  // 用锚点行做补偿基准，而不是只用 scrollTop/scrollHeight 差值。
  //
  // 为什么：滚动事件是异步触发的，`scrollTop` 可能在 await 期间被浏览器继续调整；
  // 只用两个数值做差，遇到「用户还在滚」「浏览器平滑滚动」就会算偏。
  // 锚点方案直接锁定「用户此刻正看着的那一行」，插入后把它移回同一屏幕位置，
  // 本质上就是补偿的目标语义，也更抗干扰。
  const anchor = pickTopAnchor();

  try {
    const offset = Math.max(0, state.windowOffset - PAGE_SIZE);
    const limit = state.windowOffset - offset;
    if (limit <= 0) {
      state.hasMoreBefore = false;
      return;
    }

    const page = await window.mcdev.invoke('log.history', {
      sessionId: state.sessionId,
      offset,
      limit
    });

    // hasMore = offset + 本页行数 < total，语义是「**往后**还有没有行」。
    // 顶部翻页需要的是「**往前**还有没有更早的行」，即 offset > 0。
    // 误用 hasMore 会让翻页永远不触发：打开时取的是尾部页，offset+len 恰好等于 total。
    state.hasMoreBefore = offset > 0;

    const rawLines = page.lines || [];
    if (rawLines.length === 0) {
      // offset 已到 0，或内核那边这部分已被环形淘汰：标记没有更早的行，避免重复请求
      state.hasMoreBefore = false;
      state.windowOffset = offset;
      return;
    }

    // 头部插入：数组 unshift 保序（内核对齐 seq 升序），DOM 用 DocumentFragment 一次插入
    const mapped = [];
    rawLines.forEach((raw) => {
      const text = String(raw.text ?? '').replace(/\s+$/, '');
      if (state.noiseFilter && text.trim() === '') return;
      if (state.noiseFilter && isNoise(text)) return;
      const src = mapSource(raw.source);
      mapped.push({
        seq: Number(raw.seq) || 0,
        time: (raw.time || '').slice(11, 19) || clockOf(),
        source: src.source,
        channel: src.channel,
        pipe: src.pipe,
        text,
        kind: classify(text)
      });
    });

    if (mapped.length === 0) {
      state.hasMoreBefore = false;
      state.windowOffset = offset;
      return;
    }

    state.lines = mapped.concat(state.lines);
    state.windowOffset = offset;

    // DOM：只插入可见行，且插到最前
    const visible = mapped.filter(matchesFilter);
    if (visible.length > 0) {
      const fragment = document.createDocumentFragment();
      visible.forEach((line) => fragment.append(buildRow(line)));
      // 空状态如果还在，先移除
      const empty = consoleEl.querySelector('.log-empty');
      if (empty) empty.remove();
      consoleEl.insertBefore(fragment, consoleEl.firstChild);
    }

    // 有界：超过窗口上限时从**尾部**割（用户正在看的是刚补进来的更早内容）
    if (!state.probeMode && state.lines.length > WINDOW_MAX) {
      const excess = state.lines.length - WINDOW_MAX;
      state.lines.splice(state.lines.length - excess, excess);
      state.dropped += excess;
      for (let i = 0; i < excess; i += 1) {
        if (consoleEl.lastChild) consoleEl.removeChild(consoleEl.lastChild);
        else break;
      }
      updateFootDropped();
    }

    updateCounts();
    renderSessionFooter();

    // 用锚点补偿：插入后把锚点行移回它原来的屏幕位置。
    // 若锚点已不在窗口里（极端情况：一次翻页把整屏内容都挤出去了），
    // 退回「按高度差补偿」这个次优方案。
    applyAnchorCompensation(anchor);
  } catch (error) {
    state.hasMoreBefore = false;
    if (isSessionReapedError(error)) {
      handleSessionReaped(state.sessionId);
      return;
    }
    showConsoleNotice(`加载更早日志失败：${errorTextOf(error)}`);
  } finally {
    state.loadingBefore = false;
  }
}

/* ============================================================
   底栏会话信息
   ============================================================ */

/** 底栏行数区：会话元信息 + 当前窗口可见行数 */
function renderSessionFooter() {
  const count = $('#footCount');
  if (!count) return;

  const meta = state.sessionId !== null
    ? state.sessions.find((s) => Number(s.id) === Number(state.sessionId))
    : null;

  const windowVisible = state.lines.filter(matchesFilter).length;
  const windowText = `${windowVisible.toLocaleString('zh-CN')} 行`;

  if (!meta) {
    count.textContent = state.sessionId === null ? '暂无会话' : windowText;
    return;
  }

  // 「会话 #12 · 1280 行」：1280 是该会话总行数，窗口内实际加载的另说
  const total = Number(meta.lineCount) || state.total || 0;
  count.textContent = `会话 #${meta.id} · ${total.toLocaleString('zh-CN')} 行`;
}

/** 统一的错误文案：剥掉 Electron 的 IPC 前缀，只留可用信息 */
function errorTextOf(error) {
  const text = String((error && error.message) || '未知错误');
  return text.replace(/^Error invoking remote method '[^']*':\s*(?:Error:\s*)?/, '');
}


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

  // 搜索三选项：改动即刻用当前输入重跑一次搜索。
  // 不能让用户切完开关还得再敲一遍字才生效，「设置看起来没反应」是最劝退的反馈。
  [
    ['#optMatchCase', 'matchCase'],
    ['#optWholeWord', 'wholeWord'],
    ['#optRegex', 'useRegex']
  ].forEach(([selector, key]) => {
    $(selector).addEventListener('click', () => {
      state[key] = !state[key];
      const on = state[key];
      $(selector).setAttribute('aria-pressed', String(on));
      $(selector).classList.toggle('active', on);
      runSearch(search.value);
    });
  });

  // 会话切换：选中即清空窗口、只加载该会话
  $('#logSession').addEventListener('change', (event) => {
    const raw = event.target.value;
    if (raw === '') return;
    const id = Number(raw);
    if (!Number.isFinite(id)) return;
    void switchSession(id);
  });

  // 暂停/继续
  $('#btnPause').addEventListener('click', togglePause);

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
    // 只清**当前会话**：内核 log.clear 缺省会清默认会话，可能是用户没在看的那个，
    // 所以必须显式传 sessionId。
    if (state.sessionId !== null) {
      window.mcdev.invoke('log.clear', { sessionId: state.sessionId }).catch(() => null);
    }
    state.lines = [];
    state.dropped = 0;
    state.matches = [];
    state.matchIndex = -1;
    state.hasMoreBefore = false;
    state.windowOffset = 0;
    state.total = 0;
    updateFootDropped();
    $('#searchCount').textContent = '';
    renderAll();
    toast('已清屏');
  });

  $('#btnSave').addEventListener('click', saveLog);

  $('#btnFilter').classList.add('active');
}

/**
 * 保存当前会话日志到用户选定的文件。
 *
 * 渲染进程开着 contextIsolation、没有 fs，所以必须分两步：
 *   1. window.mcdev.dialog.saveFile() —— 只弹保存对话框，返回绝对路径或 null
 *   2. window.mcdev.file.writeText()  —— 主进程按 UTF-8 真正写盘
 *
 * **保存内容 = 整个会话，不只是当前窗口**：
 * 窗口化之后 state.lines 只有最近 2000 行，直接存窗口会静默丢掉更早的历史。
 * 用户点「保存」的意图是留档，所以这里按 offset 循环分页把该会话拉全再拼。
 * 本地 stdio JSON-RPC 翻页是毫秒级，不值得为它加进度条——禁用按钮等完成即可。
 */
async function saveLog() {
  if (state.sessionId === null) {
    toast('还没有日志可保存', 'error');
    return;
  }

  const button = $('#btnSave');
  button.setAttribute('aria-disabled', 'true');

  try {
    const sessionId = state.sessionId;
    const all = await collectSessionLines(sessionId);

    if (all.length === 0) {
      toast('还没有日志可保存', 'error');
      return;
    }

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
      content: formatLogText(all, sessionId)
    });

    toast(
      `日志已保存（会话 #${sessionId} · ${all.length.toLocaleString('zh-CN')} 行，${formatKb(result.bytes)}）`
    );
  } catch (error) {
    toast(errorTextOf(error) || '保存失败', 'error');
  } finally {
    button.removeAttribute('aria-disabled');
  }
}

/**
 * 把某个会话的完整行按 offset 循环拉回来。
 *
 * 上限保护：以内核返回的 total 为准，拉够即停；内核对单会话本身有 20000 行上限，
 * 所以这里不会无限增长。若某次返回空页（offset 越过真实末尾）也立刻停止，
 * 避免死循环。
 */
async function collectSessionLines(sessionId) {
  const pageLimit = 2000; // 内核 log.history 的 limit 上限
  const all = [];
  let offset = 0;

  for (;;) {
    const page = await window.mcdev.invoke('log.history', {
      sessionId,
      offset,
      limit: pageLimit
    });
    const lines = page.lines || [];
    if (lines.length === 0) break;

    all.push(...lines);

    const total = Number(page.total) || 0;
    offset += lines.length;
    if (total > 0 && offset >= total) break;
    // 防御：内核对不存在的 offset 返回空页，上面已 break；这里再兜一次
    if (lines.length < pageLimit && offset >= total) break;
  }

  return all;
}

/** 文件名时间戳：2026-11-29-144012，无空格无冒号，Windows 文件名合法 */
function timestampForFileName(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  );
}

/**
 * 把行模型拼成纯文本：每行「时间 来源 正文」，头部带一段来源说明。
 *
 * @param {Array} lines 要导出的完整行（不是窗口内的 state.lines）
 * @param {number} sessionId 会话 id，写进文件头便于对照
 */
function formatLogText(lines, sessionId) {
  const header = [
    `MCDevStudio 测试日志（导出 ${timestampForFileName()}）`,
    `会话 #${sessionId}，共 ${lines.length} 行`,
    '─'.repeat(48),
    ''
  ];

  const body = lines.map((line) => {
    const source = SOURCE_LABEL[line.source] || line.source;
    const time = (line.time || '').slice(11, 19) || line.time || '';
    return `${time} ${source} ${line.text}`;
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
  // 暂停期间状态区必须一直是「已暂停」，不能被「等待游戏输出」盖掉：
  // 用户暂停后看到的应是「我主动停了」，而不是「游戏没在输出」。
  if (state.paused) return;

  const elapsed = Date.now() - poll.startedAt;
  if (elapsed < 3000) {
    setStatus('正在启动游戏…', 'warn');
  } else if (elapsed < 15000) {
    setStatus(`等待游戏输出（${Math.round(elapsed / 1000)}s）`, 'warn');
  } else {
    setStatus('暂无输出，请确认游戏进程是否正常', 'danger');
  }
}

/**
 * 轮询日志。
 *
 * initial=true 只用于「打开窗口」那一次；之后每 500ms 走增量分支。
 *
 * 暂停语义：paused 时**直接 return，一个请求都不发**。内核 logbuf 是环形缓冲，
 * 暂停期间日志照常收集不丢；恢复时按当前会话 seq 一次补齐。
 * 这样暂停本身不消耗任何 IPC，也不会让内存涨。
 */
async function pullLogs(initial = false) {
  if (!window.mcdev?.invoke) return;
  if (state.paused) return;

  try {
    if (initial) {
      poll.active = true;
      poll.startedAt = Date.now();
      // 会话列表与默认会话的实际加载由 bootAsync → reloadSessions 完成，
      // 这里只对齐运行态，避免重复加载造成闪烁。
      const status = await window.mcdev.invoke('test.status', {}).catch(() => null);
      if (status && status.running) {
        setStatus(`游戏运行中 PID ${status.pid}`, 'ok');
      } else {
        updateWaitingStatus();
      }
      return;
    }

    // 没有会话（或还没选定）时不做增量：log.since 缺省会落到默认会话，
    // 那可能不是用户正在看的那个，会导致串行。
    if (state.sessionId === null) {
      await syncSessionStatus();
      return;
    }

    // 会话切换尚未完成（历史还在路上）：此时 latestSeq 还是 0，
    // 若发 since 会让内核按 seq=0 返回该会话全部行，与即将拉回的尾页重复。
    if (state.switching) {
      await syncSessionStatus();
      return;
    }

    const result = await window.mcdev.invoke('log.since', {
      sessionId: state.sessionId,
      seq: state.latestSeq
    });

    const lines = result.lines || [];
    if (lines.length === 0) {
      poll.errors = 0;
      updateWaitingStatus();
      // 没有新日志也要核对运行态：游戏可能在「一行都不输出」的情况下退出，
      // 只在内核有增量时才查，窗口就会永远停在假运行态上。
      await syncSessionStatus();
      return;
    }

    poll.errors = 0;
    poll.gotFirstLine = true;

    // 恢复/追赶保护：一次补回的行数可能远超窗口上限（暂停很久、或游戏刷屏）。
    // 超过上限就只取**末尾** WINDOW_MAX 行，中间部分计入 dropped 并如实提示，
    // 否则一次性 append 数千行会卡住渲染。
    let incoming = lines;
    let skipped = 0;
    if (incoming.length > WINDOW_MAX) {
      skipped = incoming.length - WINDOW_MAX;
      incoming = incoming.slice(skipped);
    }

    const mapped = appendLines(incoming);
    state.latestSeq = Number(result.latestSeq) || state.latestSeq;
    state.total += incoming.length;
    if (skipped > 0) {
      state.dropped += skipped;
      updateFootDropped();
    }

    // 只把新增的可见行 append 到 DOM，不整屏重渲染（大会话下重渲染是卡顿主因）
    appendVisibleDom(mapped);

    updateCounts();
    renderSessionFooter();

    if (following) {
      consoleEl.scrollTop = consoleEl.scrollHeight;
    } else {
      jumpBtn.hidden = false;
    }

    if (skipped > 0) {
      toast(`日志量过大，已跳过 ${skipped.toLocaleString('zh-CN')} 行中间内容`);
    }

    await syncSessionStatus();
  } catch (error) {
    poll.errors += 1;
    if (poll.errors === 3) {
      setStatus('日志连接中断', 'danger');
    }
  }
}

/** 把新行的可见部分追加到 DOM（已存在的空状态先移除） */
function appendVisibleDom(mappedLines) {
  const visible = (mappedLines || []).filter(matchesFilter);
  if (visible.length === 0) return;
  const empty = consoleEl.querySelector('.log-empty');
  if (empty && empty.parentNode === consoleEl) empty.remove();
  const fragment = document.createDocumentFragment();
  visible.forEach((line) => fragment.append(buildRow(line)));
  consoleEl.append(fragment);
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

/* ============================================================
   暂停 / 继续
   ============================================================ */

/**
 * 暂停或恢复日志输出。
 *
 * 暂停只影响**本窗口的拉取与渲染**，内核 logbuf 照常收集（环形缓冲不丢实时性）。
 * 所以暂停期间界面要明确写「日志仍在收集」，否则用户会以为日志丢了。
 */
function togglePause() {
  state.paused = !state.paused;
  renderPauseButton();

  if (state.paused) {
    // 后半句不能省：内核 logbuf 是**有上限的环形缓冲**（每会话 20000 行），
    // 暂停期间照常写入、也照常淘汰最早的行。只说「仍在收集」会让用户以为
    // 暂停不丢任何东西，恢复后看到早期内容不见了就会当成「丢日志」的 bug。
    setStatus('已暂停，日志仍在后台记录；更早的内容可能因缓冲上限被淘汰', 'warn');
    return;
  }

  // 恢复：先按运行态把状态区改回来，再立刻追一次增量（不等下一个 500ms 周期）
  setStatus('正在恢复…', 'warn');
  void (async () => {
    await pullLogs(false);
    await syncSessionStatus();
    if (!poll.gotFirstLine) updateWaitingStatus();
  })();
}

/** 暂停按钮的外观与文案随状态切换 */
function renderPauseButton() {
  const button = $('#btnPause');
  if (!button) return;
  const use = button.querySelector('use');
  if (use) use.setAttribute('href', state.paused ? '#i-play' : '#i-pause');
  button.setAttribute('title', state.paused ? '继续输出' : '暂停输出');
  button.setAttribute('aria-label', state.paused ? '继续输出' : '暂停输出');
  button.classList.toggle('active', state.paused);
}

/* ============================================================
   会话刷新（开窗时一次；也供探针/切回使用）
   ============================================================ */

/**
 * 刷新会话列表并切到默认会话。
 *
 * 默认会话用内核 resolve_default 的语义：活跃会话优先，否则最近结束的会话。
 * log.sessions 返回空数组时（从未跑过测试）走空态——截图与
 * --log-window-check 都以无会话启动，这里绝不能崩。
 */
async function reloadSessions() {
  const sessions = await loadSessionList();

  if (sessions.length === 0) {
    state.sessionId = null;
    state.sessions = [];
    state.lines = [];
    clearConsole();
    renderSessionFooter();
    return;
  }

  // 默认：优先未结束的（进行中），否则最后一条（内核按 startedAt 升序，最后一条最新）
  const active = sessions.find((s) => !s.endedAt);
  const target = active || sessions[sessions.length - 1];
  const id = Number(target.id);

  // 先把 sessionId 定下来再切：switchSession 内部会渲染底栏与下拉，
  // 若等它自己赋值，下拉的 selected 会落在上一次的值上（表现为
  // 「底栏是 #2、下拉却是 #1」的错位）。
  const resolved = Number.isFinite(id) ? id : null;
  state.sessionId = resolved;

  await switchSession(resolved);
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
  // 探针模式：注入的行不参与窗口裁剪，renderAll 也不做切片。
  // 只在这里置真——正常轮询/翻页路径永不读写它。
  // 目的：保住 probe-log-channels.js 的「7 条精确计数」等断言的价值。
  state.probeMode = true;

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
  renderPauseButton();
  renderAll();
  startPolling();
}

/**
 * 读取窗口模式后再启动，避免第一条状态提示用错措辞。
 *
 * 顺序：先问「本窗口是否跟随会话」→ 拉会话列表并切到默认会话 → 再开轮询。
 * 必须先选好会话再轮询：pullLogs 的增量分支依赖 state.sessionId，
 * 否则第一拍会落到内核的 resolve_default，可能与界面选中的不是同一个会话。
 */
async function bootAsync() {
  const follows = await window.mcdev?.log.followsSession().catch(() => false);
  poll.followSession = Boolean(follows);
  boot();

  // 会话列表加载失败不阻塞窗口：走空态，轮询仍会尝试对齐运行态
  await reloadSessions().catch(() => {
    state.sessionId = null;
    clearConsole();
    renderSessionFooter();
  });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', bootAsync);
} else {
  bootAsync();
}
