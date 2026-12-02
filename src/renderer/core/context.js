/**
 * 渲染层共享上下文。
 *
 * 拆分背景：主窗口原本是一个 6500 行的全局脚本，所有页面共享同一份
 * `state` 与彼此的内部函数。拆成多文件后，如果每个模块各自 import
 * `state`，就会形成模块间的循环依赖（页面 A 调用页面 B 的 render，
 * 页面 B 又要调用页面 A 的 render）。
 *
 * 解法：**单一上下文对象**。模块之间不互相 import，只依赖本模块，
 * 通过 `ctx` 拿到共享状态与跨模块能力。装配顺序由 `app.js` 决定，
 * 运行时再把已装配的模块方法回填进上下文——这样就没有循环依赖，
 * 依赖方向是单向的：模块 → context ← app。
 */

/**
 * 全局状态。
 *
 * 与拆分前保持一致：单一可变对象，由各页面按需读取与更新。
 * 刻意不引入不可变更新 / reducer——那是 React 生态的做法，
 * 与本项目「无框架、原生 ES Module」的定位不符。
 */
export const state = {
  page: 'home',
  devFilter: 'all',
  devQuery: '',
  gameFilter: 'all',
  projects: [],
  games: [],
  worlds: [],
  // 上次导出选过的目录：同一次会话里反复导出很常见，重开弹窗预填能少点两次。
  // 只存内存不落盘——它不是用户配置，重启后跟着默认值走。
  lastExportDir: '',
  // 登录态：唯一来源是主进程 auth.status / auth:changed，前端不保存示例值
  auth: { state: 'anonymous', user: null },
  config: {},

  // 开发者数据：来自开发者平台「数据概览」的只读快照。
  // state 取主进程返回的 ok / expired / error，idle 表示还没拉过。
  // 数据只用于首页展示，不参与任何业务判断。
  devstats: {
    state: 'idle',
    message: '',
    fetchedAt: 0,
    overview: null,
    loading: false
  },

  // 开发测试表单
  test: {
    projectId: null,
    gameId: null,
    worldId: null,
    playerName: 'Steve',
    skin: 'steve',
    engine: 'opengl',
    // 额外勾选的模组项目 id（不含当前项目）
    extraProjectIds: [],
    // 新建世界时收集的 world_info 参数；为 null 表示沿用所选存档的原有参数
    worldOptions: null
  },

  // 下载：版本清单来自主进程 download.list，进度来自 download.onProgress
  download: {
    // 当前选中（提交给 download.start 的）版本号
    version: '',
    // download.list 返回的原始清单，空数组表示还没拉或拉失败
    packages: [],
    // 稳定指针（清单里 stable 渠道指向的版本号），与「最新数值版本」是两个概念
    stableVersion: null,
    // 因清单格式不合法被跳过的条目数，用于如实告知用户
    skipped: 0,
    // 清单状态：idle | loading | ready | empty | error
    catalogState: 'idle',
    catalogError: '',
    // 下载运行态：idle | running | done | error | cancelled
    running: false,
    progress: null
  },

  // 当前正在运行的测试会话；null 表示没有测试在跑。
  // 由内核 test.status 回填，是「同一时间只允许一个测试」的界面依据。
  testSession: null,

  // 模板列表：来自主进程 template:list（内核扫描内置目录 + 注册表）。
  // 与 projects / games 一样是「读取 → 重渲染」的纯投影，不做本地缓存副本。
  // templatesError 只表示这一次列表读取失败，与「模板本身损坏」是两件事：
  // 后者表现为单条记录 packs 为空数组（契约 4.1 的正常返回形态）。
  // templatesLoaded 区分「还没拉过」与「拉过确实为空」：boot() 会先同步渲染一次，
  // 那一次若把空列表当结论，弹窗会短暂显示「请先导入模板」这种与事实不符的提示。
  templates: [],
  templatesError: '',
  templatesLoaded: false,

  // 最近测试记录（真实事件到达后由 sidecar 推送）
  recentTests: []
};

/**
 * 截图/探针的桩数据标志。
 *
 * 非 null 表示当前处于「确定性界面态」——探针已注入示例数据，
 * 各渲染路径应直接使用桩数据、跳过真实内核拉取。正常运行时为 null。
 *
 * 之所以放在共享上下文而不是 probeState 模块内：多个页面（首页、模板页、
 * 登录、内核加载）都要读它来判断是否跳过真实请求，若放在单模块里，
 * 其它模块就得反向依赖 probeState，形成循环。
 *
 * @type {object|null}
 */
export const probe = {
  shotStubData: null
};

/**
 * 跨模块能力表。
 *
 * 由 `app.js` 在装配阶段回填各模块的方法，模块内部通过
 * `ctx.renderProjects()` 之类调用**其它模块**的方法，从而不产生
 * 模块间的 import 依赖。
 *
 * 命名约定：回填的方法一律是「动词 + 名词」，与原 `app.js` 里的
 * 函数名保持一致，便于对照查找。
 */
export const ctx = {
  /** 各模块回填的方法表（模块名 → 方法表） */
  modules: {},

  /**
   * 注册一个模块的方法表。
   * @param {string} name 模块名
   * @param {object} methods 该模块导出的方法
   */
  register(name, methods) {
    this.modules[name] = methods;
  },

  /**
   * 调用另一个模块的方法。
   * @param {string} name 模块名
   * @param {string} method 方法名
   * @param {...any} args 参数
   */
  call(name, method, ...args) {
    const target = this.modules[name];
    if (!target || typeof target[method] !== 'function') {
      throw new Error(`模块 ${name} 未提供方法 ${method}`);
    }
    return target[method](...args);
  }
};
