'use strict';

/**
 * 模板系统的主进程接线层。
 *
 * 实现契约：docs/模板系统.md 第五节（通道表）与 5.1~5.3（解压与敏感约定）。
 *
 * 职责边界：
 *   解压 zip —— 主进程。内核零依赖没有 zip 库，复用 installer.extractZip；
 *   校验与转正 —— Rust 内核。项目根目录识别、包类型判定、注册表写入都在内核，
 *                 主进程不实现第二套口径；
 *   界面 —— 渲染进程，只经 IPC 拿结构化结果。
 *
 * 本文件在模块顶层不加载 Electron：纯 Node 探针（tools/probe/probe-main-wiring.js）
 * 要能直接 require 它做装配自检，Electron 依赖一律在函数内按需取。
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');

/** 暂存区根：%LOCALAPPDATA%\MCDevStudio\stage（见 docs/项目结构.md 三） */
const STAGE_DIR_NAME = path.join('MCDevStudio', 'stage');

/**
 * 模板暂存目录前缀，点开头。
 *
 * 前缀与 installer 的 `.game-install-` 保持一致的风格：点开头目录不会被
 * 目录扫描当成业务目录；`template-<uuid>` 一目了然地标出「这是模板解压残留」，
 * 崩溃留下时用户/清理逻辑能识别。
 */
const STAGE_PREFIX = '.template-';

/** 内置模板目录名，位于仓库根下（构建时随 extraResources 分发） */
const BUILTIN_DIR_NAME = 'templates';

/**
 * 未显式传入 appRoot 时的默认根目录。
 *
 * 本文件在 src/main 下，向上两级就是仓库根（打包态则是 resources 根）。
 * 有默认值，main.js 之外的调用点才能复用同一份实现而不必各自拼路径。
 */
const DEFAULT_APP_ROOT = path.resolve(__dirname, '..', '..');

/** 本层注册的全部通道，dispose 时按此列表摘除 */
const CHANNELS = [
  'template:list',
  'template:chooseZip',
  'template:probe',
  'template:import',
  'template:fromProject',
  'template:remove'
];

/** 内核方法名 → 面向用户的动作说明，用于拼装可读错误 */
const KERNEL_ACTIONS = {
  'template.list': '读取模板列表',
  'template.probe': '预检模板包',
  'template.import': '导入模板',
  'template.fromProject': '从项目生成模板',
  'template.remove': '删除模板'
};

/** 按需 require；模块缺失时返回 null 并记录原因，由调用方降级（同 ipc-auth 风格） */
function loadOptional(name) {
  try {
    return require(name);
  } catch (error) {
    console.error(`[template] 模块 ${name} 不可用：${error.message}`);
    return null;
  }
}

/**
 * 暂存区根目录。
 *
 * 用 LOCALAPPDATA 环境变量拼路径而不是 app.getPath('userData')：
 * 与 session-store.js 的取舍一致——路径常量可预测、可被纯 Node 脚本复算，
 * 也避免接线层为了一个路径去依赖 app 的生命周期。
 * @returns {string}
 */
function resolveStageRoot() {
  const localAppData = process.env.LOCALAPPDATA;
  if (!localAppData) {
    throw new Error('环境变量 LOCALAPPDATA 缺失，无法确定模板暂存目录');
  }
  return path.join(localAppData, STAGE_DIR_NAME);
}

/**
 * 内置模板根目录；目录不存在时返回 null。
 *
 * 契约 5.0.1 要求 `builtinRoot` 只能由主进程注入，且 `template:*` 通道与
 * `core:invoke` 转发必须共用**同一个实现**——两处各写一份，一旦口径分叉就会出现
 * 「模板页能看到内置模板、新建项目却说找不到」的割裂。所以这里是模块级纯函数并导出。
 *
 * 返回 null 而不是抛错，是给「精简分发不含内置模板」留出正常路径：
 * 契约 4.1 里 builtinRoot 是可选的，缺省时内核按「内置模板不存在」处理
 * （template.list 只返回注册表项，project.create 用内置 id 报 NotFound）。
 * 反过来若把不存在的路径塞给内核，内核读目录失败会让整个模板列表报错，
 * 连已导入的模板都看不到——那是不必要的连带伤害。
 *
 * @param {string} [appRoot] 仓库根/资源根，缺省按本文件位置向上两级推断
 * @param {string} [resourceRoot] 打包态的资源根（resources 目录）。
 *   打包后应用代码在 `resources/app.asar` 里，而 Rust 内核要**直接读磁盘**上的
 *   模板目录（asar 内部读不了），所以内置模板必须随包放在 `resources/templates`，
 *   路径要按资源根拼而不是按 app.asar 拼。
 * @returns {string|null}
 */
function resolveBuiltinRoot(appRoot, resourceRoot) {
  const base = resourceRoot || appRoot || DEFAULT_APP_ROOT;
  const dir = path.join(base, BUILTIN_DIR_NAME);
  return fs.existsSync(dir) ? dir : null;
}

/**
 * 把 installer 的「游戏包」错误翻译成模板语境。
 *
 * 解压必须复用 installer（Node 侧只有它实现了 zip），可它的文案全是给游戏包写的。
 * 模板预检的失败原因要直接显示在导入弹窗里，原样透出「游戏压缩包损坏，重试将重新下载」
 * 会让用户以为要重下游戏。这里只换文案，不改任何判定：路径穿越与符号链接检查
 * 仍然百分之百由 extractZip/safeArchivePath/preflightEntries 承担。
 * @param {Error} error
 * @returns {string}
 */
function describeArchiveError(error) {
  const code = error && error.code;
  if (code === 'GAME_ARCHIVE_UNSAFE') return '模板包包含越界路径或符号链接，已拒绝导入';
  if (code === 'GAME_ARCHIVE_UNSUPPORTED') {
    return '模板包使用了当前不支持的压缩方式（如加密条目或分卷压缩）';
  }
  if (code === 'GAME_ARCHIVE_CORRUPT') return '模板包不是有效的 zip，或内容已损坏';
  if (code === 'ENOENT') return '模板包文件不存在，可能已被移动或删除';
  if (code === 'EACCES' || code === 'EPERM') return '没有权限读取模板包文件';
  return (error && error.message) || '模板包解压失败';
}

/**
 * 把内核错误变成能直接展示的中文错误。
 *
 * 内核侧模板分支由另一位实现者并行交付，可能还没合入。此时 route.rs 会回
 * Unsupported「未实现的方法：template.list」，原样抛到界面就是一串英文方法名，
 * 用户无法理解也无法自助。这里归类成三类可读错误，并且**一定会 settle**——
 * core-client 的 invoke 自带 30s 超时，加上这里的映射，通道不会永久挂起。
 * @param {Error & { code?:number, kind?:string }} error
 * @param {string} method
 * @returns {Error}
 */
function describeKernelError(error, method) {
  const action = KERNEL_ACTIONS[method] || '模板操作';
  const message = (error && error.message) || '';

  if (/未实现的方法/.test(message) || (error && error.kind === 'Unsupported')) {
    const readable = new Error(`业务内核暂不支持${action}，请更新内核后再试`);
    readable.code = 'TEMPLATE_KERNEL_UNSUPPORTED';
    return readable;
  }

  // 内核没起来 / 中途退出 / 超时：都是「这次没做成，但界面不能卡着」的情况
  if (/业务内核未运行|业务内核已退出|调用超时/.test(message)) {
    const readable = new Error(`业务内核不可用，${action}未完成：${message}`);
    readable.code = 'TEMPLATE_KERNEL_UNAVAILABLE';
    return readable;
  }

  const readable = new Error(message || `${action}失败`);
  readable.code = error && error.code;
  readable.kind = error && error.kind;
  return readable;
}

/**
 * 装配模板 IPC。
 *
 * @param {object} ctx
 * @param {Function} ctx.getMainWindow  取主窗口（文件对话框的 parent）
 * @param {Function} ctx.getCoreClient  取 sidecar 客户端（内核不可用时返回 null）
 * @param {string} [ctx.appRoot]        仓库根/资源根，用于定位内置模板目录
 * @param {string} [ctx.resourceRoot]   打包态的资源根（resources 目录）；
 *   打包后内置模板在 `resources/templates`，不在 asar 里，必须按资源根拼路径
 */
function registerTemplateIpc(ctx = {}) {
  // Electron 只在装配时取用，模块顶层不碰它：纯 Node 探针要能直接 require 本文件。
  // 纯 Node 里 require('electron') 拿到的是可执行文件路径字符串，没有 ipcMain。
  const electron = require('electron');
  const { ipcMain, BrowserWindow, dialog } = electron;
  if (!ipcMain) throw new Error('模板 IPC 需要 Electron 主进程环境');
  // installer 在 src/main/download/ 下：模板导入复用它的 zip 解压实现。
  const installer = loadOptional('../download/installer');

  /** 解压实现是模板导入的硬依赖，缺失时明确报错而不是假装成功 */
  function requireInstaller() {
    if (!installer || typeof installer.extractZip !== 'function') {
      throw new Error('解压模块不可用，无法处理模板包');
    }
    return installer;
  }

  function requireCore() {
    const core = typeof ctx.getCoreClient === 'function' ? ctx.getCoreClient() : null;
    if (!core) throw new Error('业务内核未启动，暂时无法使用模板功能');
    return core;
  }

  /**
   * 调内核模板方法，错误一律转成可读中文。
   * @param {string} method
   * @param {object} params
   */
  async function invokeTemplate(method, params) {
    const core = requireCore();
    try {
      return await core.invoke(method, params);
    } catch (error) {
      throw describeKernelError(error, method);
    }
  }

  /**
   * 本层注入内置模板路径。
   *
   * 直接复用模块级 resolveBuiltinRoot，只把 ctx.appRoot / ctx.resourceRoot 绑上去——
   * 契约 5.0.1 要求与 core:invoke 那边同一份实现，不能各写一份。
   * @returns {string|null}
   */
  function builtinRootForThisLayer() {
    return resolveBuiltinRoot(ctx.appRoot, ctx.resourceRoot);
  }

  /**
   * 新建一个一次性暂存目录路径。
   *
   * 每次导入/预检都独占一个 uuid 目录：并发导入不会互相踩，崩溃残留也能被识别。
   * @returns {string}
   */
  function newStagingDir() {
    return path.join(resolveStageRoot(), `${STAGE_PREFIX}${crypto.randomUUID()}`);
  }

  /**
   * 解压模板包到暂存目录。
   *
   * **不传 sourceRoot**：模板的项目根目录识别在内核做（契约 5.1），主进程若也裁一次，
   * 就会出现「Node 认一个、Rust 认一个」两套口径。
   * @param {string} zipPath 用户选中的 zip 路径（不可信输入，直接交给 extractZip 校验）
   * @param {string} staging
   */
  async function extractToStaging(zipPath, staging) {
    const installerModule = requireInstaller();
    try {
      return await installerModule.extractZip(zipPath, staging, {});
    } catch (error) {
      const readable = new Error(describeArchiveError(error));
      readable.code = error && error.code;
      throw readable;
    }
  }

  /**
   * 在一次性暂存目录里跑一段逻辑，无论成败都清理。
   *
   * 清理必须放在 finally：契约 4.2 明确「暂存目录由主进程在 finally 里清理，内核不负责」。
   * 导入成功时内核已把整个目录 rename 走，此时 rm 对不存在的路径是空操作。
   * @template T
   * @param {(staging: string) => Promise<T>} run
   * @returns {Promise<T>}
   */
  async function withStaging(run) {
    const staging = newStagingDir();
    try {
      return await run(staging);
    } finally {
      await fsp.rm(staging, { recursive: true, force: true }).catch(() => {
        /* 暂存残留不影响结果，点开头目录也不会被当成模板 */
      });
    }
  }

  /**
   * 预检失败的返回体。
   *
   * probe 与其它通道不同：它**永不 reject**，失败原因放在 errorMessage 里。
   * 预检的用途是「导入之前先看包好不好」，失败是这条通道的正常业务结果；
   * 若 reject，界面就得在 try/catch 里分别处理「抛出」和「返回 ok:false」两种失败，
   * 而预检失败本来就要展示在内联提示位上。
   */
  function probeFailed(errorMessage) {
    return { ok: false, projectRootName: null, packs: [], errorMessage };
  }

  /* ── 通道 ── */

  ipcMain.handle('template:list', async () => {
    const builtinRoot = builtinRootForThisLayer();
    const result = await invokeTemplate(
      'template.list',
      builtinRoot ? { builtinRoot } : {}
    );
    return { templates: result.templates };
  });

  ipcMain.handle('template:chooseZip', async (event) => {
    const win =
      BrowserWindow.fromWebContents(event.sender) ||
      (typeof ctx.getMainWindow === 'function' ? ctx.getMainWindow() : null);
    const options = {
      title: '选择模板包',
      filters: [{ name: '模板包', extensions: ['zip'] }],
      properties: ['openFile']
    };
    // 有父窗口时挂上去，对话框才不会是「无主」的独立窗口
    const result = win
      ? await dialog.showOpenDialog(win, options)
      : await dialog.showOpenDialog(options);
    if (result.canceled || result.filePaths.length === 0) return null;
    return { path: result.filePaths[0] };
  });

  ipcMain.handle('template:probe', async (_event, payload = {}) => {
    const zipPath = typeof payload.path === 'string' ? payload.path.trim() : '';
    if (!zipPath) return probeFailed('请先选择模板包文件');

    try {
      return await withStaging(async (staging) => {
        await extractToStaging(zipPath, staging);
        // 校验交给内核：根目录识别与包类型判定只有一套实现（契约 5.1）
        const probe = await invokeTemplate('template.probe', { staging });
        return {
          ok: true,
          projectRootName: probe.projectRootName,
          packs: probe.packs,
          errorMessage: ''
        };
      });
    } catch (error) {
      return probeFailed(error.message);
    }
  });

  ipcMain.handle('template:import', async (_event, payload = {}) => {
    const zipPath = typeof payload.path === 'string' ? payload.path.trim() : '';
    const name = typeof payload.name === 'string' ? payload.name.trim() : '';
    const description = typeof payload.description === 'string' ? payload.description : '';
    if (!zipPath) throw new Error('请先选择模板包文件');
    if (!name) throw new Error('请填写模板名称');

    // id 由主进程生成（契约 4.2），内核只负责校验与转正
    const id = crypto.randomUUID();
    return withStaging(async (staging) => {
      await extractToStaging(zipPath, staging);
      const template = await invokeTemplate('template.import', {
        staging,
        id,
        name,
        description
      });
      return { template };
    });
  });

  ipcMain.handle('template:fromProject', async (_event, payload = {}) => {
    const projectId =
      typeof payload.projectId === 'string' ? payload.projectId.trim() : '';
    const name = typeof payload.name === 'string' ? payload.name.trim() : '';
    if (!projectId) throw new Error('请先选择要生成模板的项目');
    if (!name) throw new Error('请填写模板名称');

    const template = await invokeTemplate('template.fromProject', {
      projectId,
      name,
      id: crypto.randomUUID()
    });
    return { template };
  });

  ipcMain.handle('template:remove', async (_event, payload = {}) => {
    const id = typeof payload.id === 'string' ? payload.id.trim() : '';
    if (!id) throw new Error('缺少要删除的模板 id');

    const result = await invokeTemplate('template.remove', { id });
    return { removed: result.removed };
  });

  return {
    dispose() {
      // 摘掉处理器而不是留着：主进程重启装配时重复 register 会抛
      // 「Attempted to register a second handler」，这里保证装配可重入。
      for (const channel of CHANNELS) ipcMain.removeHandler(channel);
    }
  };
}

module.exports = { registerTemplateIpc, resolveBuiltinRoot };
