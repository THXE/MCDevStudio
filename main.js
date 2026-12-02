'use strict';

/**
 * MCDevStudio 主进程入口。
 *
 * 本文件只做**装配**：把窗口、外观、IPC、内核、开发期自动化这些模块
 * 接到一起，并管理应用的启动与退出。
 *
 * 各模块的职责：
 *   src/main/app/windows.js      窗口创建与生命周期
 *   src/main/app/appearance.js   跨窗口外观状态（主题、动效）
 *   src/main/app/menu.js         应用菜单（隐藏但保留加速键）
 *   src/main/app/session-watch.js 日志窗跟随测试会话
 *   src/main/ipc/*.js            IPC 通道注册（按前缀分文件）
 *   src/main/automation/         开发期自动化（截图 / 审计 / 探针）
 *   src/main/core/core-client.js 业务内核 sidecar 客户端
 *   src/main/auth/ipc-auth.js     登录 / 下载 / 开发者数据的接线与状态机
 *   src/main/template/            模板接线
 */

const path = require('node:path');
const fs = require('node:fs');
const { app, BrowserWindow, dialog } = require('electron');

const { CoreClient } = require('./src/main/core/core-client');
const { registerAuthAndDownloadIpc } = require('./src/main/auth/ipc-auth');
const { registerTemplateIpc, resolveBuiltinRoot } = require('./src/main/template/template-ipc');

const {
  ROOT,
  createMainWindow,
  createLogWindow,
  getMainWindow,
  getLogWindow,
  setMainWindow,
  setLogWindow,
  isLogWindowAlive
} = require('./src/main/app/windows');
const { applyNativeAppearance, broadcastAppearance } = require('./src/main/app/appearance');
const { installHiddenMenu } = require('./src/main/app/menu');
const { createSessionWatch } = require('./src/main/app/session-watch');
const { createAutomation } = require('./src/main/automation/devtools');

const { registerAppIpc } = require('./src/main/ipc/app-ipc');
const { registerAppearanceIpc } = require('./src/main/ipc/appearance-ipc');
const { registerWindowIpc } = require('./src/main/ipc/window-ipc');
const { registerDialogIpc } = require('./src/main/ipc/dialog-ipc');
const { registerShellIpc } = require('./src/main/ipc/shell-ipc');
const { registerCoreIpc } = require('./src/main/ipc/core-ipc');
const { registerLogIpc } = require('./src/main/ipc/log-ipc');
const { registerExportIpc, forwardExportEvent } = require('./src/main/ipc/export-ipc');
const { registerThemeIpc } = require('./src/main/ipc/theme-ipc');
const { registerIconsIpc } = require('./src/main/ipc/icons-ipc');

const core = new CoreClient();

/* ============================================================
   随包资源与路径
   ============================================================ */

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

/**
 * 截图输出目录。
 *
 * 打包态的 ROOT 在 app.asar 里，asar 内部不可写，截图必须落到别处；
 * 因此打包态改用系统临时目录，开发态仍写仓库下的 build/shots。
 *
 * 延迟到真正截图时再算：app.getPath('temp') 要求 ready 之后才能调用，
 * 而模块顶层是在 ready 之前执行的。
 */
function shotDir() {
  return app.isPackaged
    ? path.join(app.getPath('temp'), 'mcdevstudio-shots')
    : path.join(ROOT, 'build', 'shots');
}

/* ============================================================
   命令行参数（开发期自动化）
   ============================================================ */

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

/** 是否为自动化运行模式（截图 / 审计 / DOM 探针 / 菜单检查 / 日志窗检查） */
function isAutomationMode() {
  return Boolean(
    SHOT_TARGET || AUDIT_TARGET || EVAL_TARGET || MENU_CHECK || PREP_FILE || LOG_WINDOW_CHECK
  );
}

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

/* ============================================================
   单实例约束
   ============================================================ */

/**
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

acquireSingleInstance();

app.on('second-instance', () => {
  const win = getMainWindow();
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.focus();
});

/* ============================================================
   会话跟随（日志窗随测试会话存亡）
   ============================================================ */

/**
 * 询问内核当前是否仍有测试在跑；内核不可用时返回 null（无结论）。
 */
async function querySessionRunning() {
  try {
    const status = await core.invoke('test.status', {});
    return Boolean(status && status.running);
  } catch {
    // 内核未就绪 / 正在重启：拿不到结论，不能据此关窗
    return null;
  }
}

const sessionWatch = createSessionWatch({
  querySessionRunning,
  getWindow: () => getLogWindow(),
  onFollowStateChange: (following) => {
    const win = getLogWindow();
    if (win && !win.isDestroyed()) {
      win.webContents.send('log:follows-session', { following });
    }
  }
});

/* ============================================================
   开发期自动化
   ============================================================ */

const automation = createAutomation({
  app,
  resolveToolFile,
  shotDir,
  getMainWindow,
  createLogWindow: (options) =>
    createLogWindow(options, {
      onFollowSession: () => sessionWatch.start(),
      onLogWindowClosed: () => sessionWatch.stop()
    })
});

/* ============================================================
   IPC 注册
   ============================================================ */

/** 登录/下载接线层的清理句柄（退出时取消进行中的验证与下载） */
let authDisposer = null;

/** 模板接线层的清理句柄（退出时摘除通道注册） */
let templateDisposer = null;

function registerIpc() {
  registerAppIpc({
    getVersion: () => app.getVersion(),
    getPlatform: () => process.platform,
    isPackaged: () => app.isPackaged
  });

  registerAppearanceIpc();
  registerWindowIpc();
  registerDialogIpc();
  registerShellIpc();

  registerCoreIpc({
    core,
    ROOT,
    isPackaged: app.isPackaged,
    resourceRoot,
    resolveBuiltinRoot
  });

  registerLogIpc({
    createLogWindow: (options) =>
      createLogWindow(options, {
        onFollowSession: () => sessionWatch.start(),
        onLogWindowClosed: () => sessionWatch.stop()
      }),
    getLogWindow,
    isFollowingSession: () => sessionWatch.isFollowing()
  });

  registerExportIpc({ core });

  registerThemeIpc({ core });

  registerIconsIpc({ root: ROOT });

  // 登录与下载：网络与密码学全部在主进程完成（见 docs/登录与下载.md）。
  // 本文件只做装配，通道注册与状态机在 src/main/auth/ipc-auth.js。
  authDisposer = registerAuthAndDownloadIpc({
    getMainWindow,
    getCoreClient: () => core
  });

  // 模板：解压与文件对话框在主进程，校验与转正走内核（见 docs/模板系统.md 第五节）。
  // appRoot 决定内置模板目录 templates/ 的位置，打包态与开发态都要能定位。
  // 打包态额外给 resourceRoot：内置模板在 resources/templates，不在 app.asar 里。
  templateDisposer = registerTemplateIpc({
    getMainWindow,
    getCoreClient: () => core,
    appRoot: ROOT,
    resourceRoot: resourceRoot()
  });
}

/* ============================================================
   日志窗独立性与会话跟随的自动化验收
   ============================================================ */

/**
 * 三件事必须同时成立，缺一都算回归：
 *   ① 无父窗口 —— 有 parent 就会在父窗口最小化时被一起隐藏
 *   ② 父窗口最小化后仍然可见 —— 这是用户提出的原始诉求
 *   ③ 测试会话结束后自动关窗 —— 游戏退出后不留一个死窗口
 */
async function runLogWindowCheck() {
  const report = {};
  const { sleep } = automation;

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
    const mainWindow = getMainWindow();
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
    report.timerCleared = !sessionWatch.isFollowing();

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

/* ============================================================
   启动
   ============================================================ */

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
  core.on('notification', (method, params) =>
    forwardExportEvent({ getMainWindow }, method, params)
  );

  const mainWindow = createMainWindow();
  setMainWindow(mainWindow);
  automation.traceConsole(mainWindow);

  if (LOG_WINDOW_CHECK) {
    runLogWindowCheck();
    return;
  }

  if (MENU_CHECK) {
    mainWindow.webContents.once('did-finish-load', async () => {
      await automation.sleep(400);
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
        await automation.sleep(700);
        const opened = mainWindow.webContents.isDevToolsOpened();
        console.log('DEVTOOLS_OPENED ' + opened);
        mainWindow.webContents.closeDevTools();

        // 再测快捷键：模拟 Ctrl+Shift+I 的 before-input-event
        await automation.sleep(300);
        let intercepted = false;
        mainWindow.webContents.once('before-input-event', (_e, input) => {
          if (input.control && input.shift && input.key.toLowerCase() === 'i') {
            intercepted = true;
          }
        });
        mainWindow.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'I', modifiers: ['control', 'shift'] });
        mainWindow.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'I', modifiers: ['control', 'shift'] });
        await automation.sleep(600);
        console.log('HOTKEY_INTERCEPTED ' + intercepted);
      } catch (error) {
        console.error('DEVTOOLS_FAIL ' + (error && error.message));
      }
      await automation.sleep(120);
      app.exit(0);
    });
    return;
  }

  mainWindow.webContents.once('did-finish-load', () => {
    if (EVAL_TARGET) {
      automation.runEval(mainWindow, EVAL_TARGET, EVAL_FILE ? EVAL_FILE.split('=')[1] : null);
      return;
    }
    if (AUDIT_TARGET) {
      automation.runAudit(mainWindow, AUDIT_TARGET);
      return;
    }
    if (!SHOT_TARGET) return;
    if (SHOT_TARGET === 'log' || /^log-\d+$/.test(SHOT_TARGET)) {
      const win = createLogWindow();
      automation.traceConsole(win);
      const zoomMatch = SHOT_TARGET.match(/^log-(\d+)$/);
      win.webContents.once('did-finish-load', () => {
        if (EVAL_FILE) {
          automation.captureLogProbe(win, EVAL_FILE.split('=')[1]);
          return;
        }
        if (zoomMatch) {
          automation.captureLogShot(win, SHOT_TARGET, 'prep-log-zoom.js', Number(zoomMatch[1]));
          return;
        }
        // 日志窗也支持 --prep：把界面推进到「已有各通道日志」等真实状态再截图
        automation.captureShot(win, SHOT_TARGET, PREP_FILE ? PREP_FILE.split('=')[1] : null);
      });
      return;
    }
    if (SHOT_TARGET === 'log-sync') {
      // 先开子窗口（亮色），再切主窗口主题，验证已打开的子窗口是否被广播同步
      const win = createLogWindow();
      automation.traceConsole(win);
      win.webContents.once('did-finish-load', async () => {
        await automation.sleep(900);
        const before = await win.webContents.executeJavaScript(
          `document.documentElement.dataset.theme + '|' + getComputedStyle(document.body).backgroundColor`,
          true
        );

        await mainWindow.webContents.executeJavaScript(
          `window.MC_TEST && window.MC_TEST('appearance-dark'); true;`,
          true
        );
        await automation.sleep(900);

        const after = await win.webContents.executeJavaScript(
          `document.documentElement.dataset.theme + '|' + getComputedStyle(document.body).backgroundColor`,
          true
        );

        console.log(
          'SYNC_RESULT ' +
            JSON.stringify({ before, after, synced: after.startsWith('dark') }, null, 2)
        );
        await automation.captureShot(win, 'log-sync');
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
          automation.traceConsole(win);
          win.webContents.once('did-finish-load', () => {
            if (EVAL_FILE) {
              automation.captureLogProbe(win, EVAL_FILE.split('=')[1]);
              return;
            }
            automation.captureShot(win, SHOT_TARGET);
          });
        });
      return;
    }
    automation.captureShot(mainWindow, SHOT_TARGET, PREP_FILE ? PREP_FILE.split('=')[1] : null);
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      const win = createMainWindow();
      setMainWindow(win);
      automation.traceConsole(win);
    }
  });
});

app.on('window-all-closed', () => {
  app.quit();
});

/* ============================================================
   退出
   ============================================================ */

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

  sessionWatch.stop();

  core
    .stop()
    .catch(() => null)
    .then(() => app.exit(0));
});
