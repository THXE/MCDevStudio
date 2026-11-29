'use strict';

const { app, BrowserWindow, ipcMain, dialog, shell, Menu } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { CoreClient } = require('./src/main/core-client');
const { registerAuthAndDownloadIpc } = require('./src/main/ipc-auth');
const { registerTemplateIpc, resolveBuiltinRoot } = require('./src/main/template-ipc');

const ROOT = __dirname;
const RENDERER = path.join(ROOT, 'src', 'renderer');
const SHOT_DIR = path.join(ROOT, 'build', 'shots');

// 应用图标。多尺度 ICO 由 tools/build-icons.py 生成，
// 任务栏、Alt+Tab 与窗口标题栏各自取合适尺度，不由系统从单张位图缩放。
const APP_ICON = path.join(ROOT, 'assets', 'icon.ico');

const core = new CoreClient();

const shotArg = process.argv.find((value) => value.startsWith('--shot'));
const SHOT_TARGET = shotArg ? (shotArg.includes('=') ? shotArg.split('=')[1] : 'home') : null;

const auditArg = process.argv.find((value) => value.startsWith('--audit'));
const AUDIT_TARGET = auditArg ? (auditArg.includes('=') ? auditArg.split('=')[1] : 'home') : null;

const evalArg = process.argv.find(
  (value) => value === '--eval' || (value.startsWith('--eval=') && !value.startsWith('--eval-file'))
);
const EVAL_TARGET = evalArg ? (evalArg.includes('=') ? evalArg.split('=')[1] : 'home') : null;
const EVAL_FILE = process.argv.find((value) => value.startsWith('--eval-file='));

// --menu-check：打印应用菜单的加速键与菜单栏可见性，用于确认快捷方式
const MENU_CHECK = process.argv.includes('--menu-check');

// --prep=<脚本名>：截图前先执行 tools/ 下的预处理脚本，
// 把界面推进到需要真实数据支撑的状态（例如已有测试在跑）
const PREP_FILE = process.argv.find((value) => value.startsWith('--prep='));

// --log-window-check：验证日志窗是独立顶层窗口，且随测试会话存亡
const LOG_WINDOW_CHECK = process.argv.includes('--log-window-check');

let mainWindow = null;
let logWindow = null;

/** 登录/下载接线层的清理句柄（退出时取消进行中的验证与下载） */
let authDisposer = null;

/** 模板接线层的清理句柄（退出时摘除通道注册） */
let templateDisposer = null;

/**
 * 跨窗口外观状态。
 * 主题与动效偏好以主进程为准：新建窗口在加载前注入，
 * 切换时广播给所有已存在的窗口，避免子窗口各说各话。
 */
const appearance = {
  theme: 'light',
  reduceMotion: false
};

function appearancePayload() {
  return { theme: appearance.theme, reduceMotion: appearance.reduceMotion };
}

function broadcastAppearance() {
  const payload = appearancePayload();
  BrowserWindow.getAllWindows().forEach((win) => {
    if (win.isDestroyed()) return;
    win.webContents.send('appearance:changed', payload);
  });
}

function applyNativeAppearance(win) {
  if (!win || win.isDestroyed()) return;
  const dark = appearance.theme === 'dark';
  // 原生层同步：标题栏/边框的暗色由系统决定，需显式告知
  win.setBackgroundColor(dark ? '#1a1917' : '#f0eeea');
}

/**
 * 单实例约束。
 *
 * 拿不到锁通常有两种原因，必须区分开告诉用户，否则表现为「双击没反应」：
 *   1. 已有一个实例在运行 —— 正常情况，聚焦已有窗口即可
 *   2. 数据目录不可写，锁文件创建不出来 —— 环境问题，需要用户知情
 *
 * 判断依据：拿不到锁之后，检查锁文件所在目录是否可写。
 * 不可写时用错误框明确告知路径，而不是静默 quit。
 */
function acquireSingleInstance() {
  if (app.requestSingleInstanceLock()) return true;

  // 拿不到锁：先确认是不是「数据目录不可写」这种需要用户处理的情况
  const userData = app.getPath('userData');
  let writable = true;
  try {
    fs.mkdirSync(userData, { recursive: true });
    const probe = path.join(userData, '.mcdev-write-probe');
    fs.writeFileSync(probe, 'ok');
    fs.unlinkSync(probe);
  } catch {
    writable = false;
  }

  const title = writable ? 'MCDevStudio 已在运行' : 'MCDevStudio 无法启动';
  const body = writable
    ? '已经有一个 MCDevStudio 实例正在运行。\n\n' +
      '如果看不到它的窗口，请在任务管理器中结束残留的 electron 进程后重试。'
    : '数据目录不可写，因此无法创建单实例锁文件。\n\n' +
      `数据目录：${userData}\n\n` +
      '请检查该目录的访问权限，或以有权限的账户运行本软件。';

  // 自动化模式（截图/审计/eval）不能弹模态框，否则脚本会一直等在那里。
  // 这些模式本来就该独占运行，直接打日志后退出即可。
  if (isAutomationMode()) {
    console.error(`[startup] ${title}：${body.replace(/\n+/g, ' ')}`);
  } else {
    dialog.showErrorBox(title, body);
  }

  app.quit();
  return false;
}

/** 是否为自动化运行模式（截图 / 审计 / DOM 探针 / 菜单检查 / 日志窗检查） */
function isAutomationMode() {
  return Boolean(
    SHOT_TARGET || AUDIT_TARGET || EVAL_TARGET || MENU_CHECK || PREP_FILE || LOG_WINDOW_CHECK
  );
}

acquireSingleInstance();

app.on('second-instance', () => {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.focus();
});

function harden(contents) {
  contents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  contents.on('will-navigate', (event, url) => {
    if (!url.startsWith('file://')) event.preventDefault();
  });
}

function attachWindowState(win) {
  const relay = () => {
    if (win.isDestroyed()) return;
    win.webContents.send('win:state', { maximized: win.isMaximized() });
  };
  win.on('maximize', relay);
  win.on('unmaximize', relay);
}

function createMainWindow() {
  const win = new BrowserWindow({
    width: 1320,
    height: 860,
    minWidth: 1040,
    minHeight: 680,
    show: false,
    frame: false,
    backgroundColor: '#f0eeea',
    title: 'MCDevStudio',
    icon: APP_ICON,
    webPreferences: {
      preload: path.join(ROOT, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false
    }
  });

  harden(win.webContents);
  attachWindowState(win);
  applyNativeAppearance(win);
  // 菜单栏保持隐藏，但加速键仍由应用菜单提供
  if (process.platform !== 'darwin') win.setMenuBarVisibility(false);
  win.loadFile(path.join(RENDERER, 'index.html'));
  win.once('ready-to-show', () => win.show());
  win.on('closed', () => {
    mainWindow = null;
    // 日志窗是独立顶层窗口，不再随主窗口最小化而隐藏；
    // 但主窗口关闭即意味着应用要退出，日志窗单独留着没有意义，
    // 显式关掉它，让 window-all-closed 正常触发。
    if (logWindow && !logWindow.isDestroyed()) logWindow.close();
  });

  return win;
}

/**
 * 创建（或聚焦）测试日志窗口。
 *
 * @param {{ followSession?: boolean }} [options]
 *   followSession —— 该窗口是否跟随测试会话存活：由「启动测试」自动打开时为
 *   true，游戏退出后自动关闭；截图自动化等场景为 false，窗口保持不动。
 */
function createLogWindow({ followSession = false } = {}) {
  if (logWindow && !logWindow.isDestroyed()) {
    if (logWindow.isMinimized()) logWindow.restore();
    logWindow.focus();
    if (followSession) startLogSessionWatch();
    return logWindow;
  }

  const win = new BrowserWindow({
    width: 980,
    height: 640,
    minWidth: 640,
    minHeight: 380,
    show: false,
    frame: false,
    backgroundColor: '#f0eeea',
    title: '测试日志',
    icon: APP_ICON,
    webPreferences: {
      preload: path.join(ROOT, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
      // 日志窗是独立顶层窗口，必须能脱离主窗口单独存活：
      // 主窗口最小化时它仍在跑 500ms 日志轮询，被遮挡或最小化后
      // Chromium 默认把定时器降到约 1 分钟一次，日志会直接断流。
      backgroundThrottling: false
    }
  });

  harden(win.webContents);
  attachWindowState(win);
  applyNativeAppearance(win);
  if (process.platform !== 'darwin') win.setMenuBarVisibility(false);
  win.loadFile(path.join(RENDERER, 'log', 'index.html'));
  win.once('ready-to-show', () => win.show());
  win.on('closed', () => {
    logWindow = null;
    stopLogSessionWatch();
  });

  logWindow = win;
  if (followSession) startLogSessionWatch();
  return win;
}

/**
 * 日志窗跟随测试会话存活。
 *
 * 语义：由「启动测试」自动打开的日志窗，是本次测试的输出窗口，
 * 游戏进程一退出它就没有继续存在的理由，自动关掉即可。
 *
 * 为什么判断放在主进程：
 *   1. 窗口生命周期本来就归主进程管，判断和执行放在一处，不跨进程协商；
 *   2. 日志窗自己发现不了「静默退出」——它只在内核有增量日志时顺带查一次
 *      `test.status`，游戏一行新日志都没输出就退出时，它永远停在那里。
 *
 * 只对 followSession 打开的窗口生效：手动打开（或截图自动化）的日志窗
 * 是用来翻历史输出的，不该因为它打开时没有测试在跑就自己关掉。
 */
const LOG_SESSION_POLL_MS = 1000;

/**
 * 判定会话已结束到真正关窗之间的等待。
 *
 * 游戏退出瞬间内核还有最后几行输出要进缓冲，日志窗按 500ms 拉取，
 * 留出这一拍让尾部日志先渲染出来，不要让窗口在「还没显示最后一行」时消失。
 */
const LOG_CLOSE_DELAY_MS = 1200;

let logSessionTimer = null;
let logSessionPolling = false;
let logCloseTimer = null;
/** 当前日志窗是否跟随测试会话（渲染进程据此决定是否提示「即将关闭」） */
let logFollowsSession = false;

function stopLogSessionWatch() {
  if (logSessionTimer !== null) {
    clearInterval(logSessionTimer);
    logSessionTimer = null;
  }
  if (logCloseTimer !== null) {
    clearTimeout(logCloseTimer);
    logCloseTimer = null;
  }
  logSessionPolling = false;
  logFollowsSession = false;
}

function isLogWindowAlive() {
  return Boolean(logWindow && !logWindow.isDestroyed());
}

/** 询问内核当前是否仍有测试在跑；内核不可用时返回 null（无结论） */
async function querySessionRunning() {
  try {
    const status = await core.invoke('test.status', {});
    return Boolean(status && status.running);
  } catch {
    // 内核未就绪 / 正在重启：拿不到结论，不能据此关窗
    return null;
  }
}

async function pollLogSession() {
  // 上一次请求还没回来就跳过这一拍，避免内核慢时请求堆积
  if (logSessionPolling) return;

  if (!isLogWindowAlive()) {
    stopLogSessionWatch();
    return;
  }

  // 已经在倒计时关窗，不必重复判定
  if (logCloseTimer !== null) return;

  logSessionPolling = true;
  let running = null;
  try {
    running = await querySessionRunning();
  } finally {
    logSessionPolling = false;
  }

  if (running !== false) return;
  if (!isLogWindowAlive()) return;

  // 先停掉轮询，再挂一个延时关闭：期间若用户又开了新测试就取消关闭
  if (logSessionTimer !== null) {
    clearInterval(logSessionTimer);
    logSessionTimer = null;
  }

  logCloseTimer = setTimeout(async () => {
    logCloseTimer = null;
    if (!isLogWindowAlive()) return;

    // 复检：倒计时期间可能已经开了新会话，不能把新测试的日志窗关掉
    const stillRunning = await querySessionRunning();
    if (stillRunning !== false) {
      if (isLogWindowAlive()) startLogSessionWatch();
      return;
    }

    if (isLogWindowAlive()) logWindow.close();
  }, LOG_CLOSE_DELAY_MS);
}

function startLogSessionWatch() {
  if (logSessionTimer !== null || logCloseTimer !== null) return;
  if (!isLogWindowAlive()) return;
  logFollowsSession = true;
  logSessionTimer = setInterval(pollLogSession, LOG_SESSION_POLL_MS);
}

function registerIpc() {
  ipcMain.handle('app:info', () => ({
    version: app.getVersion(),
    electron: process.versions.electron,
    platform: process.platform,
    packaged: app.isPackaged
  }));

  // 外观：新建窗口加载后主动拉取一次，保证与主窗口一致
  ipcMain.handle('appearance:get', () => appearancePayload());

  // 外观：任一窗口切换后，以它为准并向全部窗口广播
  ipcMain.handle('appearance:set', (_event, payload) => {
    if (payload && typeof payload.theme === 'string') {
      appearance.theme = payload.theme === 'dark' ? 'dark' : 'light';
    }
    if (payload && typeof payload.reduceMotion === 'boolean') {
      appearance.reduceMotion = payload.reduceMotion;
    }

    BrowserWindow.getAllWindows().forEach((win) => {
      if (!win.isDestroyed()) applyNativeAppearance(win);
    });
    broadcastAppearance();

    return appearancePayload();
  });

  ipcMain.on('win:minimize', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win) win.minimize();
  });

  ipcMain.on('win:toggle-maximize', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win) return;
    if (win.isMaximized()) win.unmaximize();
    else win.maximize();
  });

  ipcMain.on('win:close', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win) win.close();
  });

  ipcMain.handle('win:is-maximized', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    return win ? win.isMaximized() : false;
  });

  ipcMain.handle('dialog:select-directory', async (event, options) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const result = await dialog.showOpenDialog(win, {
      title: (options && options.title) || '选择目录',
      defaultPath: (options && options.defaultPath) || undefined,
      buttonLabel: '选择',
      properties: ['openDirectory', 'createDirectory']
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    return result.filePaths[0];
  });

  /**
   * 「保存对话框 → 写盘」的落点白名单。
   *
   * 为什么需要它：file:write-text 只校验绝对路径的话，渲染进程（或注入到
   * 渲染进程的脚本）可以让主进程往任意路径写文本——用户的 .bat、别处的配置
   * 都行。IPC 入参是明确的不可信边界，光靠「路径是绝对的」不构成限制。
   *
   * 键是 webContents.id：日志窗与主窗口各自一套，互不串用。
   * 值是**一次性**的路径：用掉即删（见 file:write-text），
   * 这样一次对话框授权只能换一次写入，不能反复往同一路径写。
   *
   * 不做过期时间：对话框后紧接着写是唯一正常路径，靠「用后即失效」
   * 已经足够收口，再加定时器只会引入清理负担而无实际收益。
   * @type {Map<number, string>}
   */
  const saveTargetAllowlist = new Map();

  /**
   * 保存文件对话框：只负责「让用户选一个落点」，返回绝对路径或 null。
   *
   * 为什么只返回路径、不在这里写内容：
   *   主进程不知道要写什么（日志文本由日志窗自己拼、世界导出由内核产出），
   *   把「选路径」与「写内容」分开，通道不必为每种产物各定义一个方法。
   *   日志窗是独立窗口，用的是同一个 preload.js，因此这条通道对它同样可用。
   *   写盘能力见紧随其后的 file:write-text。
   *
   * 参数来自渲染进程（外部输入），只取需要的字段：
   *   defaultName —— 预填的文件名
   *   filters     —— Electron 的 filters 格式 [{ name, extensions }]
   *   title       —— 对话框标题
   */
  ipcMain.handle('dialog:save-file', async (event, options) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const opts = options || {};
    const result = await dialog.showSaveDialog(win, {
      title: opts.title || '保存文件',
      defaultPath: opts.defaultName || undefined,
      filters: Array.isArray(opts.filters) && opts.filters.length > 0 ? opts.filters : undefined,
      buttonLabel: '保存'
    });
    if (result.canceled || !result.filePath) return null;

    // 记住这次用户亲手选定的落点，供紧接着的 file:write-text 使用。
    // 用 resolve 归一化：后续比较按同一形式进行，避免 `C:\a\b` 与 `C:\a\.\b`
    // 这类写法差异被当成不同路径。
    saveTargetAllowlist.set(event.sender.id, path.resolve(result.filePath));
    return result.filePath;
  });

  /**
   * 把文本写到用户已选定的路径。
   *
   * 为什么必须有这条通道：渲染进程开着 contextIsolation、没有 fs，
   * 只给它一个「保存对话框返回的路径」是写不出文件的——留着那个缺口，
   * 「保存日志」就只能继续弹 toast，等于没做。
   *
   * 安全边界（I5）：只接受**本窗口最近一次 save-file 选定的那个路径**，
   * 且用掉即失效。这不是多余的防御——IPC 入参来自渲染进程，属不可信数据，
   * 只校验「绝对路径」等于允许往用户任意文件写内容。
   */
  ipcMain.handle('file:write-text', async (event, payload = {}) => {
    const target = typeof payload.path === 'string' ? payload.path : '';
    const content = typeof payload.content === 'string' ? payload.content : null;
    if (!target || !path.isAbsolute(target)) throw new Error('保存路径必须是绝对路径');
    if (content === null) throw new Error('缺少要写入的内容');

    const senderId = event.sender.id;
    const allowed = saveTargetAllowlist.get(senderId);
    const resolved = path.resolve(target);
    if (!allowed || allowed !== resolved) {
      throw new Error('保存路径未经保存对话框确认，请重新选择保存位置');
    }
    // 一次性：取用后立刻失效，避免同一次授权被反复用来覆盖该文件
    saveTargetAllowlist.delete(senderId);

    await fs.promises.writeFile(resolved, content, 'utf8');
    return { ok: true, path: resolved, bytes: Buffer.byteLength(content, 'utf8') };
  });

  ipcMain.handle('shell:open-path', async (_event, target) => {
    if (typeof target !== 'string' || !target) return false;
    const error = await shell.openPath(target);
    return error === '';
  });

  // ── 业务内核调用 ──
  //
  // builtinRoot 只能由主进程注入（docs/模板系统.md 5.0.1）：内置模板目录是
  // 软件安装位置，渲染进程拿不到、也不该拿绝对路径，内核自己也不知道装在哪。
  // 前端只传 templateId，路径在这里补。project.create 走的就是这条透传通道，
  // 不在这里补，用内置模板新建项目就会被内核判为「内置模板路径缺失」——
  // 而模板页却能正常列出内置模板，形成割裂。
  //
  // template.list 也一并处理：模板页走的是 template:list 通道（那边自行注入），
  // 这条是给将来直连 core:invoke 留的保险，两条路径共用同一个 resolveBuiltinRoot。
  ipcMain.handle('core:invoke', async (_event, method, params) => {
    const payload = params || {};
    if (method === 'project.create' || method === 'template.list') {
      const builtinRoot = resolveBuiltinRoot(ROOT);
      // 前端显式传了就不覆盖：留出让上层（如自测脚本）指定自定义模板目录的余地。
      // 不存在 templates/ 时不注入，由内核按「内置模板不存在」处理。
      if (builtinRoot && payload.builtinRoot === undefined) {
        payload.builtinRoot = builtinRoot;
      }
    }
    return core.invoke(method, payload);
  });

  ipcMain.handle('core:status', () => ({
    running: core.ready,
    binary: core.resolveBinary(ROOT, app.isPackaged)
  }));

  ipcMain.handle('shell:open-external', async (_event, url) => {
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return false;
    // 测试模式下只记录不真的拉起浏览器，避免自动化时弹出一堆窗口
    if (process.env.MCDEV_DRY_RUN === '1') {
      console.log('EXTERNAL_URL ' + url);
      return true;
    }
    await shell.openExternal(url);
    return true;
  });

  ipcMain.on('log:open', (_event, options) => {
    createLogWindow({ followSession: Boolean(options && options.followSession) });
  });

  // 日志窗据此判断「自己会不会被自动关掉」，决定退出提示的措辞
  ipcMain.handle('log:follows-session', () => logFollowsSession);

  ipcMain.on('log:close', () => {
    if (logWindow && !logWindow.isDestroyed()) logWindow.close();
  });

  // 登录与下载：网络与密码学全部在主进程完成（见 docs/登录与下载.md）。
  // 本文件只做装配，通道注册与状态机在 src/main/ipc-auth.js。
  authDisposer = registerAuthAndDownloadIpc({
    getMainWindow: () => mainWindow,
    getCoreClient: () => core
  });

  // 模板：解压与文件对话框在主进程，校验与转正走内核（见 docs/模板系统.md 第五节）。
  // appRoot 决定内置模板目录 templates/ 的位置，打包态与开发态都要能定位。
  templateDisposer = registerTemplateIpc({
    getMainWindow: () => mainWindow,
    getCoreClient: () => core,
    appRoot: ROOT
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function captureShot(win, target, prepFile) {
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  const name = String(target).replace(/[^\w-]/g, '');
  const out = path.join(SHOT_DIR, `${name}.png`);

  try {
    // 等待渲染进程完成模块初始化
    for (let attempt = 0; attempt < 60; attempt += 1) {
      const ready = await win.webContents.executeJavaScript(
        `typeof window.MC_TEST === 'function'`,
        true
      );
      if (ready) break;
      await sleep(100);
    }

    await win.webContents.executeJavaScript(
      `window.MC_TEST ? window.MC_TEST(${JSON.stringify(target)}) : null; true;`,
      true
    );

    // 预处理脚本：用于先把界面推进到某个真实状态（如已有测试在跑）
    if (prepFile) {
      const prep = fs.readFileSync(path.join(ROOT, 'tools', prepFile), 'utf8');
      try {
        const result = await win.webContents.executeJavaScript(prep, true);
        console.log('PREP_RESULT ' + JSON.stringify(result, null, 2));
      } catch (error) {
        console.error('PREP_FAIL ' + (error && error.message ? error.message : String(error)));
      }
    }

    await sleep(800);
    const image = await win.capturePage();
    fs.writeFileSync(out, image.toPNG());
    console.log(`SHOT_SAVED ${out}`);
  } catch (error) {
    console.error('SHOT_FAIL', error && error.stack ? error.stack : String(error));
  }

  await sleep(150);
  app.exit(0);
}

function traceConsole(win) {
  win.webContents.on('console-message', (...args) => {
    const first = args[0];
    const isEvent = first && typeof first === 'object' && 'level' in first;
    const level = isEvent ? first.level : args[1];
    const message = isEvent ? first.message : args[2];
    console.log(`[renderer:${level}] ${message}`);
  });
  win.webContents.on('did-fail-load', (_event, code, description, url) => {
    console.error(`[load-fail] ${code} ${description} ${url}`);
  });
  win.webContents.on('render-process-gone', (_event, details) => {
    console.error('[renderer-gone]', details.reason);
  });
}

async function runAudit(win, target) {
  const scriptPath = path.join(ROOT, 'tools', 'clip-audit.js');
  if (!fs.existsSync(scriptPath)) {
    console.error('AUDIT_MISSING', scriptPath);
    app.exit(1);
    return;
  }

  const auditSource = fs.readFileSync(scriptPath, 'utf8');

  try {
    for (let attempt = 0; attempt < 60; attempt += 1) {
      const ready = await win.webContents.executeJavaScript(
        `typeof window.MC_TEST === 'function'`,
        true
      );
      if (ready) break;
      await sleep(100);
    }

    await win.webContents.executeJavaScript(
      `window.MC_TEST ? window.MC_TEST(${JSON.stringify(target)}) : null; true;`,
      true
    );
    await sleep(500);

    const result = await win.webContents.executeJavaScript(
      `(${auditSource})({ viewport: true, hover: true })`,
      true
    );

    console.log('AUDIT_RESULT ' + JSON.stringify(result, null, 2));
  } catch (error) {
    console.error('AUDIT_FAIL', error && error.stack ? error.stack : String(error));
  }

  await sleep(150);
  app.exit(0);
}

async function captureLogProbe(win, file) {
  try {
    await sleep(1200);
    const probe = fs.readFileSync(path.join(ROOT, 'tools', file), 'utf8');
    const result = await win.webContents.executeJavaScript(probe, true);
    console.log('EVAL_RESULT ' + JSON.stringify(result, null, 2));
  } catch (error) {
    console.error('EVAL_FAIL', error && error.stack ? error.stack : String(error));
  }
  await sleep(120);
  app.exit(0);
}

/** 日志窗截图：可选先执行一个预处理脚本（如设置字号） */
async function captureLogShot(win, target, prepFile, prepArg) {
  try {
    await sleep(1200);
    if (prepFile) {
      const prep = fs.readFileSync(path.join(ROOT, 'tools', prepFile), 'utf8');
      try {
        const applied = await win.webContents.executeJavaScript(
          `(async () => {
             ${prep}
             await window.MC_TEST_ZOOM(${JSON.stringify(prepArg)});
             return String(getComputedStyle(document.getElementById('console')).fontSize);
           })()`,
          true
        );
        console.log('PREP_APPLIED ' + applied);
      } catch (error) {
        console.error('PREP_FAIL ' + (error && error.message ? error.message : String(error)));
      }
      await sleep(400);
    }
  } catch (error) {
    console.error('PREP_FAIL', error && error.stack ? error.stack : String(error));
  }
  await captureShot(win, target);
}

async function runEval(win, target) {  try {
    for (let attempt = 0; attempt < 60; attempt += 1) {
      const ready = await win.webContents.executeJavaScript(
        `typeof window.MC_TEST === 'function'`,
        true
      );
      if (ready) break;
      await sleep(100);
    }

    await win.webContents.executeJavaScript(
      `window.MC_TEST ? window.MC_TEST(${JSON.stringify(target)}) : null; true;`,
      true
    );
    await sleep(400);

    const probe = EVAL_FILE
      ? fs.readFileSync(path.join(ROOT, 'tools', EVAL_FILE.split('=')[1]), 'utf8')
      : 'document.title';

    // 自动化探针需要真实凭据时，由主进程从环境变量注入页面上下文。
    // 只在探针场景注入，且不落盘、不写日志；应用正常路径完全不经过这条分支。
    if (process.env.MCDEV_PROBE_PWD) {
      await win.webContents.executeJavaScript(
        `window.MCDEV_PROBE_PWD = ${JSON.stringify(process.env.MCDEV_PROBE_PWD)};
         window.MCDEV_PROBE_EMAIL = ${JSON.stringify(process.env.MCDEV_PROBE_EMAIL || '')};
         true;`,
        true
      );
    }

    // 需要落盘但必须隔离的探针（例如「真建一个项目」）用这个目录，由调用方
    // 给一个临时路径。探针**不得**回落到用户设置里的默认项目目录，否则
    // 一次验收就会在用户真实工作区里留下项目目录。
    if (process.env.MCDEV_PROBE_PROJECT_ROOT) {
      await win.webContents.executeJavaScript(
        `window.MCDEV_PROBE_PROJECT_ROOT = ${JSON.stringify(process.env.MCDEV_PROBE_PROJECT_ROOT)};
         true;`,
        true
      );
    }

    const result = await win.webContents.executeJavaScript(probe, true);
    console.log('EVAL_RESULT ' + JSON.stringify(result, null, 2));
  } catch (error) {
    console.error('EVAL_FAIL', error && error.stack ? error.stack : String(error));
  }

  await sleep(120);
  app.exit(0);
}

/**
 * 隐藏菜单栏。
 * Menu.setApplicationMenu(null) 会连带移除菜单的默认加速键
 * （DevTools / 刷新 / 缩放 / 复制粘贴等），所以这里改为
 * 挂一个不可见的菜单：保留加速键，界面上看不到。
 */
function installHiddenMenu() {
  const template = [
    {
      label: '视图',
      submenu: [
        { role: 'reload' },
        { role: 'forceReload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' }
      ]
    },
    {
      label: '编辑',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' }
      ]
    }
  ];

  const menu = Menu.buildFromTemplate(template);
  Menu.setApplicationMenu(menu);

  // 关键：在 Windows/Linux 上把菜单栏本身藏起来，窗口外观保持不变，
  // 但菜单项的加速键依然生效。
  if (process.platform !== 'darwin') {
    BrowserWindow.getAllWindows().forEach((win) => {
      if (!win.isDestroyed()) win.setMenuBarVisibility(false);
    });
  }

  return menu;
}

/**
 * 日志窗独立性与会话跟随的自动化验收。
 *
 * 三件事必须同时成立，缺一都算回归：
 *   ① 无父窗口 —— 有 parent 就会在父窗口最小化时被一起隐藏
 *   ② 父窗口最小化后仍然可见 —— 这是用户提出的原始诉求
 *   ③ 测试会话结束后自动关窗 —— 游戏退出后不留一个死窗口
 */
async function runLogWindowCheck() {
  const report = {};

  try {
    await sleep(600);

    // ① 顶层窗口属性
    const manual = createLogWindow({ followSession: false });
    await new Promise((resolve) => manual.webContents.once('did-finish-load', resolve));
    await sleep(400);

    report.hasParent = Boolean(manual.getParentWindow());
    report.isModal = manual.isModal();
    report.visibleBeforeMinimize = manual.isVisible();

    // ② 主窗口最小化，日志窗必须还在
    mainWindow.minimize();
    await sleep(700);
    report.mainMinimized = mainWindow.isMinimized();
    report.logVisibleAfterMinimize = manual.isVisible();

    mainWindow.restore();
    await sleep(400);

    manual.close();
    await sleep(300);
    report.manualClosed = !isLogWindowAlive();

    // ③ 会话跟随：此刻没有测试在跑，followSession 窗口应自行关闭
    const following = createLogWindow({ followSession: true });
    await new Promise((resolve) => following.webContents.once('did-finish-load', resolve));
    report.followCreated = isLogWindowAlive();

    const closed = await new Promise((resolve) => {
      const deadline = setTimeout(() => resolve(false), 6000);
      following.once('closed', () => {
        clearTimeout(deadline);
        resolve(true);
      });
    });
    report.autoClosedOnSessionEnd = closed;
    report.timerCleared = logSessionTimer === null && logCloseTimer === null;

    // ④ 手动窗口不跟随：没有会话时也应保持打开
    const keep = createLogWindow({ followSession: false });
    await new Promise((resolve) => keep.webContents.once('did-finish-load', resolve));
    await sleep(2500);
    report.manualSurvivesNoSession = keep.isVisible();
    keep.close();
    await sleep(200);

    report.pass =
      report.hasParent === false &&
      report.isModal === false &&
      report.visibleBeforeMinimize === true &&
      report.logVisibleAfterMinimize === true &&
      report.manualClosed === true &&
      report.autoClosedOnSessionEnd === true &&
      report.timerCleared === true &&
      report.manualSurvivesNoSession === true;
  } catch (error) {
    report.error = error && error.stack ? error.stack : String(error);
    report.pass = false;
  }

  console.log('LOG_WINDOW_CHECK ' + JSON.stringify(report, null, 2));
  await sleep(200);
  app.exit(report.pass ? 0 : 1);
}

app.whenReady().then(() => {
  const menu = installHiddenMenu();
  registerIpc();

  // 启动业务内核；失败不阻塞界面，前端会显示降级状态
  const binary = core.resolveBinary(ROOT, app.isPackaged);
  core.start(binary).catch((error) => {
    console.error('[core] 启动失败:', error.message);
  });

  core.on('exit', ({ code }) => {
    console.error('[core] 已退出，code =', code);
    BrowserWindow.getAllWindows().forEach((win) => {
      if (!win.isDestroyed()) {
        win.webContents.send('core:event', { kind: 'CoreExited', code });
      }
    });
  });

  mainWindow = createMainWindow();
  traceConsole(mainWindow);

  if (LOG_WINDOW_CHECK) {
    runLogWindowCheck();
    return;
  }

  if (MENU_CHECK) {
    mainWindow.webContents.once('did-finish-load', async () => {
      await sleep(400);
      const items = [];
      const walk = (m) => {
        for (const item of m.items) {
          if (item.submenu) walk(item.submenu);
          else if (item.role) items.push({ role: item.role, accel: item.accelerator || '(来自角色)' });
        }
      };
      walk(menu);

      console.log(
        'MENU_CHECK ' +
          JSON.stringify(
            {
              roles: items,
              menuBarVisible: mainWindow.isMenuBarVisible(),
              autoHide: mainWindow.isMenuBarAutoHide(),
              devToolsKeyInMenu: items.some(
                (i) => i.role.toLowerCase() === 'toggledevtools'
              ),
              devToolsAccel: items
                .filter((i) => i.role.toLowerCase() === 'toggledevtools')
                .map((i) => i.accel),
              pasteAccel: items
                .filter((i) => i.role.toLowerCase() === 'paste')
                .map((i) => i.accel)
            },
            null,
            2
          )
      );

      // 实测：通过菜单角色真的触发一次 DevTools，确认可打开
      try {
        mainWindow.webContents.openDevTools({ mode: 'detach' });
        await sleep(700);
        const opened = mainWindow.webContents.isDevToolsOpened();
        console.log('DEVTOOLS_OPENED ' + opened);
        mainWindow.webContents.closeDevTools();

        // 再测快捷键：模拟 Ctrl+Shift+I 的 before-input-event
        await sleep(300);
        let intercepted = false;
        mainWindow.webContents.once('before-input-event', (_e, input) => {
          if (input.control && input.shift && input.key.toLowerCase() === 'i') {
            intercepted = true;
          }
        });
        mainWindow.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'I', modifiers: ['control', 'shift'] });
        mainWindow.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'I', modifiers: ['control', 'shift'] });
        await sleep(600);
        console.log('HOTKEY_INTERCEPTED ' + intercepted);
      } catch (error) {
        console.error('DEVTOOLS_FAIL ' + (error && error.message));
      }
      await sleep(120);
      app.exit(0);
    });
    return;
  }

  mainWindow.webContents.once('did-finish-load', () => {
    // --diag-zip64：在主进程内探测官方游戏包是否为 ZIP64。
    // 需要在主进程里跑是因为 ZIP64 判定要用到签名 URL 与登录会话，
    // 两者都只存在于主进程（渲染进程拿不到凭据，也算不了签名）。
    if (process.argv.includes('--diag-zip64')) {
      (async () => {
        try {
          const detect = require('./tools/probe-zip64-main');
          const sessionStore = require('./src/main/session-store');
          const mcs = require('./src/main/mcs');
          const result = await detect.detectZip64({ sessionStore, mcs });
          console.log('ZIP64_DIAG ' + JSON.stringify(result, null, 2));
        } catch (error) {
          console.error('ZIP64_DIAG_FAIL ' + (error && error.message ? error.message : error));
        }
        await sleep(150);
        app.exit(0);
      })();
      return;
    }

    // --diag-realzip：用真实官方包的中央目录验证 ZIP64 解析链路
    if (process.argv.includes('--diag-realzip')) {
      (async () => {
        try {
          const verify = require('./tools/probe-realzip-main');
          const sessionStore = require('./src/main/session-store');
          const mcs = require('./src/main/mcs');
          const result = await verify.verifyRealZip64({ sessionStore, mcs });
          console.log('REALZIP_DIAG ' + JSON.stringify(result, null, 2));
        } catch (error) {
          console.error('REALZIP_DIAG_FAIL ' + (error && error.stack ? error.stack : error));
        }
        await sleep(150);
        app.exit(0);
      })();
      return;
    }

    if (EVAL_TARGET) {
      runEval(mainWindow, EVAL_TARGET);
      return;
    }
    if (AUDIT_TARGET) {
      runAudit(mainWindow, AUDIT_TARGET);
      return;
    }
    if (!SHOT_TARGET) return;
    if (SHOT_TARGET === 'log' || /^log-\d+$/.test(SHOT_TARGET)) {
      const win = createLogWindow();
      traceConsole(win);
      const zoomMatch = SHOT_TARGET.match(/^log-(\d+)$/);
      win.webContents.once('did-finish-load', () => {
        if (EVAL_FILE) {
          captureLogProbe(win, EVAL_FILE.split('=')[1]);
          return;
        }
        if (zoomMatch) {
          captureLogShot(win, SHOT_TARGET, 'prep-log-zoom.js', Number(zoomMatch[1]));
          return;
        }
        // 日志窗也支持 --prep：把界面推进到「已有各通道日志」等真实状态再截图
        captureShot(win, SHOT_TARGET, PREP_FILE ? PREP_FILE.split('=')[1] : null);
      });
      return;
    }
    if (SHOT_TARGET === 'log-sync') {
      // 先开子窗口（亮色），再切主窗口主题，验证已打开的子窗口是否被广播同步
      const win = createLogWindow();
      traceConsole(win);
      win.webContents.once('did-finish-load', async () => {
        await sleep(900);
        const before = await win.webContents.executeJavaScript(
          `document.documentElement.dataset.theme + '|' + getComputedStyle(document.body).backgroundColor`,
          true
        );

        await mainWindow.webContents.executeJavaScript(
          `window.MC_TEST && window.MC_TEST('appearance-dark'); true;`,
          true
        );
        await sleep(900);

        const after = await win.webContents.executeJavaScript(
          `document.documentElement.dataset.theme + '|' + getComputedStyle(document.body).backgroundColor`,
          true
        );

        console.log(
          'SYNC_RESULT ' +
            JSON.stringify({ before, after, synced: after.startsWith('dark') }, null, 2)
        );
        await captureShot(win, 'log-sync');
      });
      return;
    }
    if (SHOT_TARGET === 'log-dark' || SHOT_TARGET === 'log-light') {
      // 先让主窗口切到目标主题，再开子窗口，验证主题是否被继承
      const theme = SHOT_TARGET === 'log-dark' ? 'dark' : 'light';
      mainWindow.webContents
        .executeJavaScript(
          `window.MC_TEST && window.MC_TEST('${theme === 'dark' ? 'appearance-dark' : 'appearance-light'}'); true;`,
          true
        )
        .then(() => {
          const win = createLogWindow();
          traceConsole(win);
          win.webContents.once('did-finish-load', () => {
            if (EVAL_FILE) {
              captureLogProbe(win, EVAL_FILE.split('=')[1]);
              return;
            }
            captureShot(win, SHOT_TARGET);
          });
        });
      return;
    }    captureShot(mainWindow, SHOT_TARGET, PREP_FILE ? PREP_FILE.split('=')[1] : null);
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      mainWindow = createMainWindow();
      traceConsole(mainWindow);
    }
  });
});

app.on('window-all-closed', () => {
  app.quit();
});

/**
 * 退出前先让内核收尾。
 *
 * 内核收到 stdin EOF 会停掉正在运行的测试；若直接 app.exit 或
 * 立刻退出，游戏进程会变成孤儿，下次启动时看不出还有测试在跑，
 * 单实例约束就形同虚设。
 */
let shuttingDown = false;

app.on('before-quit', (event) => {
  if (shuttingDown) return;

  shuttingDown = true;
  event.preventDefault();

  // 先取消进行中的 447 验证窗口与下载，避免它们卡住退出
  try {
    if (authDisposer) authDisposer.dispose();
  } catch (error) {
    console.error('[quit] 清理登录/下载失败:', error.message);
  }

  try {
    if (templateDisposer) templateDisposer.dispose();
  } catch (error) {
    console.error('[quit] 清理模板通道失败:', error.message);
  }

  core
    .stop()
    .catch(() => null)
    .then(() => app.exit(0));
});
