'use strict';

/**
 * 开发期自动化：截图、阴影审计、DOM 探针、菜单检查、日志窗验收。
 *
 * 这些能力只在命令行显式传参时启用（`--shot=` `--audit=` `--eval=` 等），
 * 正常运行路径完全不经过本模块。拆出来是为了让 `main.js` 只保留
 * 应用生命周期本身——生产逻辑与开发工具混在一起时，两者会互相拖累。
 *
 * 依赖全部由调用方注入（`app`、`resolveToolFile`、参数），
 * 本模块不直接读 `process.argv`，便于测试与复用。
 */

const fs = require('node:fs');
const path = require('node:path');

/**
 * @param {object} deps
 * @param {object} deps.app Electron 的 app
 * @param {Function} deps.resolveToolFile 解析 tools/ 下的脚本路径
 * @param {Function} deps.shotDir 截图输出目录
 * @param {Function} deps.getMainWindow 取主窗口
 * @param {Function} deps.createLogWindow 创建日志窗
 */
function createAutomation(deps) {
  const { app, resolveToolFile, shotDir, getMainWindow, createLogWindow } = deps;

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /** 等渲染进程完成模块初始化 */
  async function waitRendererReady(win) {
    for (let attempt = 0; attempt < 60; attempt += 1) {
      const ready = await win.webContents.executeJavaScript(
        `typeof window.MC_TEST === 'function'`,
        true
      );
      if (ready) break;
      await sleep(100);
    }
  }

  /**
   * 截图。
   * @param {import('electron').BrowserWindow} win
   * @param {string} target 界面状态名
   * @param {string|null} prepFile 前置脚本（把界面推进到某状态）
   */
  async function captureShot(win, target, prepFile) {
    const dir = shotDir();
    fs.mkdirSync(dir, { recursive: true });
    const name = String(target).replace(/[^\w-]/g, '');
    const out = path.join(dir, `${name}.png`);

    try {
      await waitRendererReady(win);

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

  /**
   * 把渲染进程的 console 输出转发到主进程 stdout，
   * 便于截图/探针运行时看清渲染层发生了什么。
   * @param {import('electron').BrowserWindow} win
   */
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

  /**
   * 阴影裁切审计。
   * @param {import('electron').BrowserWindow} win
   * @param {string} target 界面状态名
   */
  async function runAudit(win, target) {
    const scriptPath = resolveToolFile('clip-audit.js');
    if (!fs.existsSync(scriptPath)) {
      console.error('AUDIT_MISSING', scriptPath);
      app.exit(1);
      return;
    }

    const auditSource = fs.readFileSync(scriptPath, 'utf8');

    try {
      await waitRendererReady(win);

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

  /**
   * 在日志窗里跑一个 DOM 探针。
   * @param {import('electron').BrowserWindow} win
   * @param {string} file tools/ 下的探针脚本名
   */
  async function captureLogProbe(win, file) {
    try {
      await sleep(1200);
      const probe = fs.readFileSync(resolveToolFile(file), 'utf8');
      const result = await win.webContents.executeJavaScript(probe, true);
      console.log('EVAL_RESULT ' + JSON.stringify(result, null, 2));
    } catch (error) {
      console.error('EVAL_FAIL', error && error.message ? error.message : String(error));
    }
    await sleep(120);
    app.exit(0);
  }

  /**
   * 日志窗截图：可选先执行一个预处理脚本（如设置字号）。
   */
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

  /**
   * 在主窗口跑一个 DOM 探针。
   * @param {import('electron').BrowserWindow} win
   * @param {string} target 界面状态名
   * @param {string|null} evalFile `--eval-file=` 的值（探针脚本名）
   */
  async function runEval(win, target, evalFile) {
    try {
      await waitRendererReady(win);

      await win.webContents.executeJavaScript(
        `window.MC_TEST ? window.MC_TEST(${JSON.stringify(target)}) : null; true;`,
        true
      );
      await sleep(400);

      const probe = evalFile
        ? fs.readFileSync(resolveToolFile(evalFile), 'utf8')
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
      console.error('EVAL_FAIL', error && error.message ? error.message : String(error));
    }

    await sleep(120);
    app.exit(0);
  }

  return {
    captureShot,
    traceConsole,
    runAudit,
    captureLogProbe,
    captureLogShot,
    runEval,
    sleep
  };
}

module.exports = { createAutomation };
