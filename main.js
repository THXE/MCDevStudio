'use strict';

const { app, BrowserWindow, ipcMain, dialog, shell, Menu } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { spawn, execFileSync } = require('node:child_process');
const { CoreClient } = require('./src/main/core/core-client');
const { registerAuthAndDownloadIpc } = require('./src/main/auth/ipc-auth');
const { registerTemplateIpc, resolveBuiltinRoot } = require('./src/main/template/template-ipc');

const ROOT = __dirname;
const RENDERER = path.join(ROOT, 'src', 'renderer');

// 截图输出目录。
// 打包态的 ROOT 在 app.asar 里，asar 内部不可写，截图必须落到别处；
// 因此打包态改用系统临时目录，开发态仍写仓库下的 build/shots。
//
// 延迟到真正截图时再算：app.getPath('temp') 要求 ready 之后才能调用，
// 而模块顶层是在 ready 之前执行的。
function shotDir() {
  return app.isPackaged
    ? path.join(app.getPath('temp'), 'mcdevstudio-shots')
    : path.join(ROOT, 'build', 'shots');
}

// 应用图标。多尺度 ICO 由 tools/build/build-icons.py 生成，
// 任务栏、Alt+Tab 与窗口标题栏各自取合适尺度，不由系统从单张位图缩放。
const APP_ICON = path.join(ROOT, 'assets', 'icon.ico');

const core = new CoreClient();

/**
 * 随包资源的根目录。
 *
 * 打包态：应用代码在 `resources/app.asar` 里，而 Rust 内核要**直接读磁盘**上的
 * 内置模板目录（asar 内部读不了）。所以内置模板随包放在 `resources/templates`，
 * 路径按资源根拼而不是按 app.asar 拼。
 * 开发态：仓库根，templates/ 就在根下。
 * @returns {string}
 */
function resourceRoot() {
  return app.isPackaged ? process.resourcesPath : ROOT;
}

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

/**
 * 解析 tools/ 下的脚本文件路径。
 *
 * tools/ 下的脚本按功能分入子目录（test/ probe/ prep/ build/ audit/），
 * 命令行参数既可以写相对 tools/ 的完整相对路径（含子目录），
 * 也可以只写文件名——此时在 tools/ 及其子目录里递归查找。
 * 这样既支持新目录结构，也不破坏既有命令行写法。
 * @param {string} name 文件名或相对 tools/ 的路径
 * @returns {string} 绝对路径；找不到时抛错
 */
function resolveToolFile(name) {
  if (!name) throw new Error('缺少 tools 脚本名');
  const direct = path.join(ROOT, 'tools', name);
  if (fs.existsSync(direct)) return direct;

  // 只给文件名时，在 tools/ 的一级子目录里找
  const subdirs = fs
    .readdirSync(path.join(ROOT, 'tools'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
  for (const dir of subdirs) {
    const candidate = path.join(ROOT, 'tools', dir, name);
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error(`找不到 tools 脚本：${name}`);
}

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

  /**
   * 用 VS Code 打开项目目录。
   *
   * 为什么需要专门一条通道，而不是复用 shell:open-path：
   *   shell.openPath 走的是系统默认关联，项目目录只会打开资源管理器；
   *   这里要的是「用 VS Code 打开这个文件夹」，必须自己去起 code CLI。
   *
   * 失败链按用户诉求实现：先试 PATH 里的 code → 再查注册表找安装位置 →
   * 都没有才提示用户加环境变量或更新 VS Code。
   *
   * @param {{ projectDir: string }} payload
   * @returns {Promise<{ ok: true }>} 全部尝试失败时 reject（message 可直接展示）
   */
  ipcMain.handle('shell:open-code', async (_event, payload = {}) => {
    const projectDir = typeof payload.projectDir === 'string' ? payload.projectDir : '';
    // 目录来自渲染进程，是不可信边界；同时它会被交给子进程当参数，
    // 校验绝对路径能挡掉相对路径被按主进程 cwd 解析的意外。
    if (!projectDir || !path.isAbsolute(projectDir)) {
      throw new Error('项目目录无效：需要一个绝对路径');
    }

    // 尝试 1：PATH 里的 code（规格要求的首选方式）。
    try {
      await runCodeFromPath(projectDir);
      return { ok: true };
    } catch (error) {
      // 预期内失败（没装 / 没进 PATH），继续走注册表回退，不向上抛
      console.error('[shell] 通过 PATH 的 code 打开失败：', error.message);
    }

    // 尝试 2：去注册表找安装位置，再在安装位置执行一次
    const installed = findCodeInstallation();
    if (installed) {
      try {
        await runCodeExecutable(installed, projectDir);
        return { ok: true };
      } catch (error) {
        console.error('[shell] 通过注册表安装位置打开失败：', error.message);
      }
    } else {
      console.error('[shell] 注册表中未找到 VS Code 安装位置');
    }

    // 全失败：按用户给的要点提示，别让用户看到 ENOENT 这类内部字眼
    throw new Error(
      '未能启动 VS Code。请尝试将 VS Code 加入环境变量（PATH），或更新 / 重装 VS Code 后重试'
    );
  });

  /**
   * 尝试 1：用 PATH 里的 code 打开目录。
   *
   * 为什么不是直接 `execFile('code', [dir])`（规格的原写法）：
   *   Windows 上的 `code` 实际是 `bin\code.cmd`（批处理），而
   *   Node 从 20.12 起禁止无 shell spawn .cmd（CVE-2024-27980），
   *   裸 execFile('code') 在装了 VSCode 的机器上照样报 ENOENT/EINVAL。
   *   实测本机：execFile('code') → ENOENT，execFile('code.cmd') → EINVAL。
   *
   * 为什么也不走 `cmd /c code "dir"`：
   *   cmd 会把参数里的 & ^ ( ) 当控制符。实测项目路径含 `&` 时
   *   `cmd /c code "C:\a & b"` 只把 `C:\a` 传进去，剩下的被当命令执行——
   *   既是功能错误，也构成命令注入面（路径是渲染进程给的外部输入）。
   *   自己拼引号/转义（含 cross-spawn 的算法）实测仍会被单次/双次转义差异坑到。
   *
   * 做法：先在 PATH 里找到 code 的真实位置，再从它推出 Code.exe 直接 spawn
   * （code.cmd 本身就是转发到 `%~dp0..\Code.exe`）。不走 shell 就没有二次解析，
   * 任意路径都安全。
   *
   * @param {string} projectDir
   * @returns {Promise<void>}
   */
  async function runCodeFromPath(projectDir) {
    // 非 Windows：`code` 是普通可执行脚本，直接 spawn 即可
    if (process.platform !== 'win32') {
      await launchDetached('code', [projectDir]);
      return;
    }

    // Windows：按 PATHEXT 顺序在 PATH 里找 code.cmd / code.exe
    const found = locateCodeOnPath();
    if (!found) {
      throw new Error('PATH 中未找到 code 命令');
    }

    if (found.endsWith('.exe')) {
      await launchDetached(found, [projectDir]);
      return;
    }

    // 找到的是 code.cmd：它所在的 bin 目录上一级就是安装根，那里有 Code.exe。
    // 直接起 Code.exe 而不是跑批处理，既避开 .cmd 的 spawn 限制，也避开转义问题。
    const binDir = path.dirname(found);
    const codeExe = path.join(binDir, '..', 'Code.exe');
    if (!fs.existsSync(codeExe)) {
      throw new Error(`code 命令存在但找不到 Code.exe：${codeExe}`);
    }
    await launchDetached(codeExe, [projectDir]);
  }

  /**
   * 在 PATH 里定位 code 命令。
   *
   * 不调 `where`（多一次进程、还要解析输出）：PATH 是现成的字符串，
   * 直接按 PATHEXT 顺序探测文件是否存在即可，纯同步、无副作用。
   * @returns {string|null} 命中的 code.cmd / code.exe 绝对路径
   */
  function locateCodeOnPath() {
    const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
    // PATHEXT 决定 cmd 认为哪些后缀可直接执行；取它能让探测顺序与系统一致
    const exts = (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD')
      .split(';')
      .map((ext) => ext.trim().toLowerCase())
      .filter(Boolean);

    for (const dir of dirs) {
      for (const ext of exts) {
        // code 只可能是 .exe 或 .cmd，其余后缀没有意义，跳过省事
        if (ext !== '.exe' && ext !== '.cmd') continue;
        const candidate = path.join(dir, `code${ext}`);
        if (fs.existsSync(candidate)) return candidate;
      }
    }
    return null;
  }

  /**
   * 以「脱离主进程」的方式启动一个 GUI 程序。
   *
   * 为什么 spawn 而不 execFile、为什么等 'spawn' 而不等 'exit'：
   *   VS Code 是常驻 GUI，cli 只把请求转发给它。等退出会把 IPC 挂到
   *   用户关掉窗口为止；detached + unref 让子进程不随主进程退出而结束。
   *   'spawn' 事件代表进程确实起来了，这是「能拉起」的最小充分判据。
   *
   * @param {string} file 可执行文件绝对路径
   * @param {string[]} args
   * @returns {Promise<void>}
   */
  function launchDetached(file, args) {
    return new Promise((resolve, reject) => {
      let settled = false;
      // stdio: 'ignore' —— VS Code 的 stdout 没有意义，收着反而要占内存
      const child = spawn(file, args, {
        windowsHide: true,
        detached: true,
        stdio: 'ignore'
      });
      child.on('error', (error) => {
        if (settled) return;
        settled = true;
        reject(error);
      });
      child.on('spawn', () => {
        if (settled) return;
        settled = true;
        child.unref();
        resolve();
      });
    });
  }

  /**
   * 尝试 2：按注册表找到的安装位置启动 Code.exe。
   *
   * 用 spawn(exe, [dir]) 且不经 shell：参数不会被二次解析，
   * 带空格、含 & ^ ( ) 中文的路径都安全。
   *
   * @param {string} executable Code.exe 绝对路径
   * @param {string} projectDir
   * @returns {Promise<void>}
   */
  function runCodeExecutable(executable, projectDir) {
    return launchDetached(executable, [projectDir]);
  }

  /**
   * 在注册表里找 VS Code 安装位置，返回可执行的 Code.exe 路径或 null。
   *
   * 为什么查这么多处：VSCode 的卸载键命名取决于安装方式——
   * 官方 system/user 安装器历史上用 `Visual Studio Code` 作键名，
   * 但较新版本（以及本机实测）用的是 GUID 键名，DisplayName 才是
   * `Microsoft Visual Studio Code (User)`。只查固定键名会漏装。
   *
   * 优先级：InstallLocation → DisplayIcon 所在目录 → App Paths 直给的 exe。
   *
   * 全同步执行（spawnSync 语义）：这一步只在 PATH 尝试失败后才走，
   * 是少见路径，没有必要为它引入异步编排复杂度。
   * @returns {string|null}
   */
  function findCodeInstallation() {
    if (process.platform !== 'win32') return null;

    // ① 固定键名（规格给出的三处）
    const fixedKeys = [
      'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Visual Studio Code',
      'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Visual Studio Code',
      'HKLM\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Visual Studio Code'
    ];

    // ③ 卸载根键：递归按「数据」匹配 DisplayName，覆盖 GUID 命名的键
    const uninstallRoots = [
      'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
      'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
      'HKLM\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall'
    ];

    // ④ App Paths：官方给 Code.exe 登记的标准位置
    const appPathKeys = [
      'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\Code.exe',
      'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\Code.exe'
    ];

    for (const key of fixedKeys) {
      const found = codeFromUninstallKey(key);
      if (found) return found;
    }

    for (const key of appPathKeys) {
      const found = codeFromAppPath(key);
      if (found) return found;
    }

    for (const root of uninstallRoots) {
      for (const entry of findUninstallKeysByDisplayName(root)) {
        const found = codeFromUninstallKey(entry);
        if (found) return found;
      }
    }

    return null;
  }

  /**
   * 在卸载根键下递归找出「DisplayName 含 Visual Studio Code」的键。
   *
   * 为什么不能按子键名过滤：本机实测 VSCode（user 安装版）的键名是
   * `{771FD6B0-FA20-440A-A002-3B3BAC16DC50}_is1`，一个 GUID，
   * 名字里根本没有 "code"。只按名字猜会漏掉最常见的安装形态。
   *
   * 用 `reg query <root> /s /f "Visual Studio Code" /d`：/s 递归、
   * /f 指定搜索串、/d 表示只匹配**数据**（即值内容，DisplayName 正是值）。
   * 实测三处根键合计约 60ms，只在 PATH 尝试失败后才走，代价可接受。
   *
   * @param {string} root
   * @returns {string[]} 命中的完整键路径
   */
  function findUninstallKeysByDisplayName(root) {
    const output = regQueryRaw([root, '/s', '/f', 'Visual Studio Code', '/d']);
    if (!output) return [];
    // 输出里只有「命中键路径」和「End of search: N match(es) found.」两类行，
    // 键路径以 HKEY_ 开头，据此取出来即可
    return output
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.startsWith('HKEY_'));
  }

  /**
   * 从一个卸载键读出 Code.exe 路径。
   * @param {string} key
   * @returns {string|null}
   */
  function codeFromUninstallKey(key) {
    // 优先 InstallLocation：它直接就是安装目录，少一次路径推导
    const installLocation = regQueryValue(key, 'InstallLocation');
    if (installLocation) {
      const candidate = path.join(installLocation.replace(/[\\/]+$/, ''), 'Code.exe');
      if (fs.existsSync(candidate)) return candidate;
    }

    // 其次 DisplayIcon：形如 `D:\...\Code.exe` 或 `D:\...\Code.exe,0`，
    // 尾部可能带图标索引，要剥掉再取所在目录
    const displayIcon = regQueryValue(key, 'DisplayIcon');
    if (displayIcon) {
      const exePath = displayIcon.replace(/,\s*-?\d+\s*$/, '').replace(/^"|"$/g, '');
      if (/Code\.exe$/i.test(exePath) && fs.existsSync(exePath)) return exePath;
      const candidate = path.join(path.dirname(exePath), 'Code.exe');
      if (fs.existsSync(candidate)) return candidate;
    }

    return null;
  }

  /**
   * 从 App Paths 键读默认值（就是 Code.exe 的完整路径）。
   * @param {string} key
   * @returns {string|null}
   */
  function codeFromAppPath(key) {
    const value = regQueryDefault(key);
    if (!value) return null;
    const exePath = value.replace(/^"|"$/g, '').trim();
    return fs.existsSync(exePath) ? exePath : null;
  }

  /**
   * 查询注册表某个值的字符串内容。
   *
   * 用 execFileSync 而不是手搓 Win32 API：项目零依赖，reg.exe 是系统自带，
   * 输出格式稳定（`    Name    REG_SZ    Value`），够用且不引入原生模块。
   * @param {string} key
   * @param {string} name
   * @returns {string}
   */
  function regQueryValue(key, name) {
    const output = regQueryRaw([key, '/v', name]);
    if (!output) return '';
    // 输出行形如：`    InstallLocation    REG_SZ    D:\Program Files\MicrosoftVSCode\`
    // 必须**按值名定位**再取值：递归搜索结果里一个键可能有多个 REG_SZ
    // （本机实测 `Inno Setup: Icon Group` 也是 REG_SZ 且排在 DisplayName 前面），
    // 直接取第一个 REG_SZ 会拿到错误的那个值。
    const line = findRegValueLine(output, name);
    if (!line) return '';
    const match = line.match(/REG_[A-Z_]+\s+(.*)/);
    return match ? match[1].trim() : '';
  }

  /**
   * 在 reg query 输出里找出「值名等于 name」的那一行。
   * @param {string} output
   * @param {string} name
   * @returns {string}
   */
  function findRegValueLine(output, name) {
    const target = name.toLowerCase();
    return (
      output
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => {
          const match = line.match(/^(.+?)\s+REG_[A-Z_]+\s+/);
          return match && match[1].trim().toLowerCase() === target;
        }) || ''
    );
  }

  /**
   * 查询注册表键的默认值（(Default) / 无名值）。
   * @param {string} key
   * @returns {string}
   */
  function regQueryDefault(key) {
    const output = regQueryRaw([key, '/ve']);
    if (!output) return '';
    const match = output.match(/REG_[A-Z_]+\s+(.*)/);
    return match ? match[1].trim() : '';
  }

  /**
   * 执行 reg query 并返回 stdout；失败（键/值不存在）返回空串。
   *
   * 键不存在是这条链路的正常分支（「没装 VSCode」），不是程序错误，
   * 所以这里不抛错，让调用方按「查不到」继续往下走。
   * @param {string[]} args
   * @returns {string}
   */
  function regQueryRaw(args) {
    try {
      // 用 reg.exe 的**绝对路径**，不能依赖 PATH。
      //
      // 这条回退链的触发条件恰恰是「PATH 里找不到 code」，而 PATH 被改坏时
      // 裸名 `reg` 同样会 ENOENT（实测：PATH 清空后 reg query 直接失败）——
      // 那样最需要注册表兜底的场景反而用不了兜底。
      const regExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe');
      // stdio 必须收起来：reg 找不到键时会把错误写 stderr 并返回非 0，
      // 默认的 'inherit' 会让这些噪音直接打到主进程控制台。
      //
      // 编码用 buffer 再按 'latin1' 解码，而不是 encoding:'utf8'：
      // reg.exe 的中文输出是系统 ANSI（本机 GBK），按 utf8 解会把
      // 「(默认)」这类标签变成乱码。我们要取的值全是 ASCII 路径，
      // latin1 逐字节映射不会破坏它们，同时避免依赖系统代码页。
      const buffer = execFileSync(regExe, ['query', ...args], {
        windowsHide: true,
        timeout: 5000,
        stdio: ['ignore', 'pipe', 'ignore']
      });
      return buffer.toString('latin1');
    } catch {
      return '';
    }
  }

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
      // 打包态必须按资源根拼路径：内置模板在 resources/templates，
      // 不在 app.asar 里（Rust 内核读不了 asar 内部）。
      const builtinRoot = resolveBuiltinRoot(ROOT, resourceRoot());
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

  // ── 导出（契约：docs/导出功能.md） ──
  //
  // 三条通道都是**薄转发**：参数原样交给内核 export.*，主进程不校验、不改写、
  // 不缓存。为什么不在主进程校验 targetZip：契约把「是否绝对路径、
  // 是否以 .zip 结尾、文件名是否含保留字符/保留名」全部定义在内核侧
  // （见该文档 §5.5 与 §6.1 的验收边界），内核是唯一裁判。
  // 主进程再校验一遍等于维护两套规则，一旦口径漂移就会出现
  // 「主进程放行、内核拒绝」或反过来的割裂。
  //
  // 内核的返回值 { started: true } 原样回给渲染层；真正的结果（进度/完成/失败/
  // 取消）走 export.* 通知，由下面的 forwardExportEvent 转成 export:event 推送。
  ipcMain.handle('export:project', (_event, payload = {}) =>
    core.invoke('export.project', payload || {})
  );

  ipcMain.handle('export:world', (_event, payload = {}) =>
    core.invoke('export.world', payload || {})
  );

  ipcMain.handle('export:cancel', () => core.invoke('export.cancel', {}));

  // 登录与下载：网络与密码学全部在主进程完成（见 docs/登录与下载.md）。
  // 本文件只做装配，通道注册与状态机在 src/main/auth/ipc-auth.js。
  authDisposer = registerAuthAndDownloadIpc({
    getMainWindow: () => mainWindow,
    getCoreClient: () => core
  });

  // 模板：解压与文件对话框在主进程，校验与转正走内核（见 docs/模板系统.md 第五节）。
  // appRoot 决定内置模板目录 templates/ 的位置，打包态与开发态都要能定位。
  // 打包态额外给 resourceRoot：内置模板在 resources/templates，不在 app.asar 里。
  templateDisposer = registerTemplateIpc({
    getMainWindow: () => mainWindow,
    getCoreClient: () => core,
    appRoot: ROOT,
    resourceRoot: resourceRoot()
  });
}

/**
 * 内核导出通知 → 渲染进程的唯一转发点。
 *
 * 内核在独立线程里跑导出，进度/完成/失败/取消都以 JSON-RPC notification
 * （无 id）写回 stdout；core-client 把这些消息 emit 成 'notification' 事件，
 * 这里按 method 前缀分流，转成渲染层统一消费的 'export:event'。
 *
 * 事件名与字段**严格照契约**（见 docs/导出功能.md §3.2「四种通知」）：
 *   core `export.progress` → `{ type: 'progress', kind, percent, currentFile, done, total }`
 *   core `export.done`     → `{ type: 'done', path, entries, bytes }`
 *   core `export.failed`   → `{ type: 'failed', message }`
 *   core `export.cancelled`→ `{ type: 'cancelled' }`
 * 即 type 取 method 去掉 `export.` 前缀，其余 params 原样展开——不增字段、
 * 不改名字，避免主进程和内核各说一套。
 *
 * @param {string} method 通知方法名
 * @param {object} params 通知参数
 */
function forwardExportEvent(method, params) {
  if (typeof method !== 'string' || !method.startsWith('export.')) return;

  const type = method.slice('export.'.length);
  // 契约只定义了四种；将来内核若加新通知，不该悄悄塞给渲染层一个
  // 渲染层不认识、也不知道怎么处理的 type，先记录下来由人决定怎么接。
  if (type !== 'progress' && type !== 'done' && type !== 'failed' && type !== 'cancelled') {
    console.warn(`[export] 未知的导出通知：${method}`);
    return;
  }

  // 只发给主窗口，且必须判存活：导出要跑几分钟，用户完全可能在导出中途
  // 关窗退出。窗口没了还 send 会抛「Object has been destroyed」，
  // 那是把用户正常关窗变成主进程崩溃。
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const contents = mainWindow.webContents;
  if (!contents || contents.isDestroyed()) return;

  contents.send('export:event', { type, ...(params || {}) });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function captureShot(win, target, prepFile) {
  const SHOT_DIR = shotDir();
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
      const prep = fs.readFileSync(resolveToolFile(prepFile), 'utf8');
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
  const scriptPath = resolveToolFile('clip-audit.js');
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
    const probe = fs.readFileSync(resolveToolFile(file), 'utf8');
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
      const prep = fs.readFileSync(resolveToolFile(prepFile), 'utf8');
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
      ? fs.readFileSync(resolveToolFile(EVAL_FILE.split('=')[1]), 'utf8')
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

  // 内核通知的统一入口：core-client 把所有无 id 消息 emit 成 'notification'。
  //
  // 挂在这里而不是 registerIpc 里，是因为 core 是模块级单例、生命周期长于
  // 任何窗口；注册一次即可，窗口重开不需要重新订阅。目前只有导出用到它，
  // 后续若有别的长任务通知，也在这个函数里按前缀分流。
  core.on('notification', forwardExportEvent);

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
