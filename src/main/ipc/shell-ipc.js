'use strict';

/**
 * 系统交互通道：`shell:*`。
 *
 * 包含三条通道：
 *   - `shell:open-path`    用系统默认关联打开路径
 *   - `shell:open-external` 用系统浏览器打开外部链接
 *   - `shell:open-code`    用 VS Code 打开项目目录
 *
 * 「用 VS Code 打开」需要一条独立通道，而不是复用 open-path：
 * open-path 走系统默认关联，项目目录只会打开资源管理器。
 */

const path = require('node:path');
const fs = require('node:fs');
const { spawn, execFileSync } = require('node:child_process');
const { ipcMain, shell } = require('electron');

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
 * 尝试 2：按注册表找到的安装位置启动 Code.exe。
 *
 * 用 spawn(exe, [dir]) 且不经 shell：参数不会被二次解析，
 * 带空格、含 & ^ ( ) 中文的路径都安全。
 */
function runCodeExecutable(executable, projectDir) {
  return launchDetached(executable, [projectDir]);
}

/**
 * 注册系统交互通道。
 */
function registerShellIpc() {
  ipcMain.handle('shell:open-path', async (_event, target) => {
    if (typeof target !== 'string' || !target) return false;
    const error = await shell.openPath(target);
    return error === '';
  });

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

  /**
   * 用 VS Code 打开项目目录。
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
}

module.exports = {
  registerShellIpc,
  // 导出内部实现，便于单测覆盖「路径推导」这类纯逻辑
  locateCodeOnPath,
  findCodeInstallation,
  codeFromUninstallKey,
  codeFromAppPath,
  findUninstallKeysByDisplayName,
  regQueryValue,
  regQueryDefault,
  regQueryRaw,
  findRegValueLine
};
