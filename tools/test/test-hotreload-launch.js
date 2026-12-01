'use strict';

/**
 * 热重载「启动链路」端到端自检。
 *
 * 走真实 `test.start`：假游戏目录 + 真内核 + 真 junction 注入。
 * 目标只有一件事——**确认辅助包真的进了世界包清单**。
 *
 * 为什么这一项必须单独验：把辅助包目录扔进 `behavior_packs\` 是不够的，
 * 游戏按存档里的 `world_behavior_packs.json` 决定加载谁。清单里没有它，
 * 文件再全也不会被执行，按键永远不会生效，而且不会有任何报错。
 *
 * 不启动真实游戏：假 exe 是个立即退出的桩，`test.start` 返回后立刻 stop。
 *
 * 用法：node tools/test/test-hotreload-launch.js
 */

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');

const root = path.resolve(__dirname, '../..');
const candidates = [
  process.env.MCDEV_CORE,
  path.join(root, 'core', 'target', 'release', 'mcdev-core.exe'),
  path.join(root, 'build', 'target-verify', 'release', 'mcdev-core.exe')
].filter(Boolean);
const coreExe = candidates
  .filter((item) => fs.existsSync(item))
  .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];

let passed = 0;
let failed = 0;
function check(label, condition, detail) {
  if (condition) {
    passed += 1;
    console.log(`✓ ${label}`);
  } else {
    failed += 1;
    console.error(`✗ ${label}${detail ? `\n    ${detail}` : ''}`);
  }
}

if (!coreExe) {
  console.error('✗ 找不到内核产物');
  process.exit(1);
}

/* ---------- 假游戏目录 ---------- */

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'mcdev-hr-launch-'));
const fakeRoot = path.join(sandbox, 'games');
const fakeVersion = '3.99.0.202601';
const fakeGameDir = path.join(fakeRoot, fakeVersion);

fs.mkdirSync(fakeGameDir, { recursive: true });

/**
 * 桩 exe。
 *
 * 两个硬要求：
 * 1. 必须是**真正的可执行文件**——纯文本会被 CreateProcess 拒绝（os error 216）；
 * 2. 必须**停留几秒**——要在外层观察到「运行中」的会话（运行中禁止清理辅助包）。
 *
 * 所以现场用 g++ 编一个只 `Sleep` 的小程序，产物落在临时目录、随 sandbox 一起删。
 * 本机没有 g++ 时退回 `whoami.exe`：能跑但立刻退出，运行中相关断言自动跳过。
 */
const stubExe = path.join(fakeGameDir, 'Minecraft.Windows.exe');
let stubStaysAlive = false;
try {
  const stubSourcePath = path.join(sandbox, 'stub_game.c');
  fs.writeFileSync(
    stubSourcePath,
    '#include <windows.h>\nint main() { Sleep(6000); return 0; }\n',
    'utf8'
  );
  execFileSync('g++', ['-O2', '-o', stubExe, stubSourcePath], {
    stdio: 'pipe',
    timeout: 60000,
    windowsHide: true
  });
  stubStaysAlive = true;
} catch {
  fs.copyFileSync(
    path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'whoami.exe'),
    stubExe
  );
}

fs.writeFileSync(path.join(fakeGameDir, 'patch.json'), JSON.stringify({ files: {} }), 'utf8');

/* ---------- 假项目：行为包 + 资源包 ---------- */

const projectDir = path.join(sandbox, 'DemoProject');
const behaviorDir = path.join(projectDir, 'behavior_pack');
const behaviorScripts = path.join(behaviorDir, 'demoScript');
const resourceDir = path.join(projectDir, 'resource_pack');
fs.mkdirSync(behaviorScripts, { recursive: true });
fs.mkdirSync(resourceDir, { recursive: true });

const behaviorUuid = '11111111-2222-4333-8444-555555555555';
const resourceUuid = '66666666-7777-4888-8999-aaaaaaaaaaaa';

fs.writeFileSync(
  path.join(behaviorDir, 'manifest.json'),
  JSON.stringify({
    format_version: 1,
    header: {
      name: '端到端探针',
      description: '',
      uuid: behaviorUuid,
      version: [1, 0, 0],
      min_engine_version: [1, 21, 0]
    },
    modules: [{ type: 'data', uuid: 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff', version: [1, 0, 0] }]
  }),
  'utf8'
);
fs.writeFileSync(
  path.join(resourceDir, 'manifest.json'),
  JSON.stringify({
    format_version: 1,
    header: {
      name: '端到端探针 资源包',
      description: '',
      uuid: resourceUuid,
      version: [1, 0, 0],
      min_engine_version: [1, 21, 0]
    },
    modules: [{ type: 'resources', uuid: 'cccccccc-dddd-4eee-8fff-000000000000', version: [1, 0, 0] }]
  }),
  'utf8'
);
fs.writeFileSync(path.join(behaviorScripts, '__init__.py'), '', 'utf8');
fs.writeFileSync(
  path.join(behaviorScripts, 'modMain.py'),
  '# -*- coding: utf-8 -*-\nfrom mod.common.mod import Mod\n',
  'utf8'
);

/* ---------- 内核调用 ---------- */

/**
 * **单个常驻内核进程**，按行收发 JSON-RPC。
 *
 * 不能每次调用起一个新进程：会话状态（`session::SESSION`）与热重载辅助包
 * 都绑定在进程生命周期上——进程一退出，`main.rs` 的收尾逻辑就会 `stop()`
 * 并把辅助包回收掉。这与 Electron 的实际用法（常驻 sidecar）也一致。
 */
const { spawn } = require('node:child_process');

const core = spawn(coreExe, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
core.stdout.setEncoding('utf8');
core.stderr.setEncoding('utf8');

let stdoutBuffer = '';
const pending = new Map();
let nextId = 1;

core.stdout.on('data', (chunk) => {
  stdoutBuffer += chunk;
  const lines = stdoutBuffer.split('\n');
  stdoutBuffer = lines.pop() || '';
  for (const line of lines) {
    if (!line.trim()) continue;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      continue;
    }
    // core.ready 是通知，没有 id
    if (message.id !== undefined && pending.has(message.id)) {
      const { resolve } = pending.get(message.id);
      pending.delete(message.id);
      resolve(message);
    }
  }
});

function callCore(method, params) {
  const id = nextId;
  nextId += 1;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`${method} 超时`));
    }, 30000);
    pending.set(id, {
      resolve: (message) => {
        clearTimeout(timer);
        resolve(message);
      }
    });
    core.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params: params || {} })}\n`);
  });
}

const levelId = 'mcdev_hotreload_probe';
let gameId = null;
/** 探针登记的项目 id：清理时必须注销，否则会留在用户的开发页列表里 */
let probeProjectId = null;

/**
 * 先清掉同名版本的残留登记。
 *
 * 版本 id 就是目录名，探针每次用同一个假版本号；上一次异常退出留下的
 * 登记仍指向已删除的临时目录，`test.start` 会按 id 命中那条旧记录，
 * 报「找不到 Minecraft.Windows.exe」。
 */
async function dropStaleGame() {
  try {
    await callCore('game.remove', { id: fakeVersion });
  } catch {
    /* 不存在即无需清理 */
  }
}

async function main() {
try {
  await dropStaleGame();

  // 1. 导入假游戏
  const imported = await callCore('game.import', { path: fakeGameDir });
  if (imported.error) throw new Error(`game.import 失败：${imported.error.message}`);
  gameId = imported.result.id;
  check('假游戏导入成功且状态可用', imported.result.status === 'ok', imported.result.status);

  // 2. 导入项目
  const project = await callCore('project.import', {
    path: projectDir,
    namespace: 'demo',
    displayName: '端到端探针'
  });
  if (project.error) throw new Error(`project.import 失败：${project.error.message}`);
  const projectId = project.result.id;
  probeProjectId = projectId;
  check('项目导入成功并识别到两个包', project.result.packs.length === 2);

  // 3. 启动测试（真实注入 junction + 部署辅助包 + 写清单）
  const started = await callCore('test.start', {
    projectId,
    gameId,
    levelId,
    playerName: 'Probe',
    skin: 'steve',
    renderEngine: 0,
    freshWorld: true,
    world: { name: '热重载探针世界', seed: '1', gameType: 1, difficulty: 2 }
  });

  if (started.error) throw new Error(`test.start 失败：${started.error.message}`);

  check('test.start 返回 hotReloadReady=true', started.result.hotReloadReady === true,
    JSON.stringify(started.result).slice(0, 300));
  check('test.start 返回本次生效键码', Number.isInteger(started.result.hotReloadKey),
    String(started.result.hotReloadKey));

  const worldDir = started.result.worldDir;
  const behaviorManifestPath = path.join(worldDir, 'world_behavior_packs.json');
  const behaviorPacks = JSON.parse(fs.readFileSync(behaviorManifestPath, 'utf8'));

  const uuids = behaviorPacks.map((item) => item.pack_id);
  check(
    '世界行为包清单包含项目行为包',
    uuids.includes(behaviorUuid),
    JSON.stringify(uuids)
  );
  check(
    '世界行为包清单包含热重载辅助包',
    uuids.includes('6f3d9c2a-8b41-4d7e-9a67-1c5e2b8d4f30'),
    JSON.stringify(uuids)
  );

  // 辅助包必须真的落盘，且脚本齐全（清单指向不存在的包会被游戏改写成 null）
  const devDir = path.join(
    process.env.APPDATA,
    'MinecraftPE_Netease',
    'games',
    'com.netease',
    'behavior_packs',
    'mcdevHotReloadPack'
  );
  check('辅助包已落盘到开发者包目录', fs.existsSync(devDir), devDir);
  for (const name of [
    'manifest.json',
    'mcdevHotReloadScript/modMain.py',
    'mcdevHotReloadScript/hotReloadConfig.py',
    'mcdevHotReloadScript/hotReloadClientSystem.py',
    'mcdevHotReloadScript/hotReloadServerSystem.py',
    'mcdevHotReloadScript/hotReloadActions.py'
  ]) {
    const full = path.join(devDir, ...name.split('/'));
    check(`辅助包含 ${name}`, fs.existsSync(full), full);
  }

  // 配置里写的是**组件根目录**，并且按 updata_all 的推导能真正命中脚本文件。
  //
  // 这一段是回归护栏，防的是实际踩过的坑：写包目录时 updata_all 会把模块名
  // 拼成 `<包>\<脚本文件夹>\<脚本文件夹>\<模块>.py`（多一层），所有模块都被判
  // 为未变化，游戏内只提示 nochange 且不报错。只断言「包含 behavior_packs」
  // 之类的弱条件挡不住它，必须按真实推导验证路径存在。
  const cfgSource = fs.readFileSync(
    path.join(devDir, 'mcdevHotReloadScript', 'hotReloadConfig.py'),
    'utf8'
  );
  // 键码从 test.start 的实际返回读取，不硬编码 F8：
  // 用户可能在设置里改过热重载按键，硬编码会让该断言在非默认配置下假失败。
  const expectedKey = started.result.hotReloadKey;
  check(
    '配置写入本次键码',
    cfgSource.includes(`RELOAD_KEY = ${expectedKey}`),
    `期望 RELOAD_KEY = ${expectedKey}，实际片段：${cfgSource.slice(0, 200)}`
  );

  const dirsMatch = cfgSource.match(/TARGET_MOD_DIRS = \[(.*)\]/);
  const targetDirs = dirsMatch
    ? [...dirsMatch[1].matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) =>
        m[1].replace(/\\\\/g, '\\')
      )
    : [];
  check('配置写入了扫描根目录', targetDirs.length >= 1, JSON.stringify(targetDirs));

  // 扫描根必须是项目根（含 BP 的那一层），不能是包目录本身
  const projectRootResolved = path.resolve(projectDir);
  const pointsAtComponentRoot = targetDirs.every(
    (item) => path.resolve(item) === projectRootResolved
  );
  check(
    '扫描根是组件根目录（不是包目录）',
    pointsAtComponentRoot,
    `期望 ${projectRootResolved}，实际 ${JSON.stringify(targetDirs)}`
  );

  // 按 updata_all 的推导（Game.py:_MODULE_FILE）复算模块路径，必须真的能命中
  const moduleName = 'demoScript.modMain';
  const derived = [];
  for (const root of targetDirs) {
    const subs = fs
      .readdirSync(root)
      .filter((name) => fs.statSync(path.join(root, name)).isDirectory());
    for (const sub of subs) {
      derived.push(path.join(root, sub, moduleName.replace(/\./g, '/') + '.py'));
    }
  }
  check(
    '按 updata_all 推导能命中项目脚本文件',
    derived.some((item) => fs.existsSync(item)),
    `推导出的路径都不存在：\n    ${derived.join('\n    ')}`
  );

  // 4. 运行中：状态里要能读到热重载能力
  // 桩 exe 会停留几秒；跑得太快就说明桩不驻留，此时跳过运行中相关断言
  await new Promise((resolve) => setTimeout(resolve, 500));
  const running = await callCore('test.status', {});
  if (stubStaysAlive) {
    check(
      '运行中 test.status 带 hotReloadReady',
      running.result.running === true && running.result.hotReloadReady === true,
      JSON.stringify(running.result).slice(0, 300)
    );
    check(
      '运行中 test.status 带 hotReloadKey',
      Number.isInteger(running.result.hotReloadKey),
      JSON.stringify(running.result).slice(0, 300)
    );

    // 运行中不允许清理辅助包，否则本次会话按键失效
    const blockedCleanup = await callCore('hotreload.cleanup', {});
    check(
      '运行中 hotreload.cleanup 被拒绝',
      Boolean(blockedCleanup.error) && blockedCleanup.error.code === 3,
      JSON.stringify(blockedCleanup).slice(0, 200)
    );
  } else {
    console.log('- 跳过运行中断言（桩 exe 不驻留）');
  }

  // 5. 停止：辅助包必须被回收
  const stopped = await callCore('test.stop', {});
  check('test.stop 成功', Boolean(stopped.result && stopped.result.stopped));

  check('停止后辅助包已回收', !fs.existsSync(devDir), devDir);

  const idle = await callCore('test.status', {});
  check('停止后运行态为空', idle.result.running === false);
} catch (error) {
  failed += 1;
  console.error(`✗ 探针异常：${error.message}`);
} finally {
  // 清理：先停会话，再移除项目与游戏登记
  try {
    await callCore('test.stop', {});
  } catch {
    /* 已停止 */
  }
  try {
    await callCore('hotreload.cleanup', {});
  } catch {
    /* 无残留 */
  }

  // 移除本次注入的 junction，避免污染真实开发者包目录。
  //
  // **只删探针自己创建的链接**：按项目的 uuid 反查注入目标名，
  // 不能按固定名字猜——真实用户可能就有叫 behavior_pack / resource_pack 的项目包，
  // 盲删会毁掉别人的工程链接。
  const devBehaviorDir = path.join(
    process.env.APPDATA,
    'MinecraftPE_Netease',
    'games',
    'com.netease',
    'behavior_packs'
  );
  const devResourceDir = path.join(
    process.env.APPDATA,
    'MinecraftPE_Netease',
    'games',
    'com.netease',
    'resource_packs'
  );

  // 探针项目的包目录名固定为 behavior_pack / resource_pack，且 junction 指向
  // 本次的临时目录。用「链接目标落在本次 sandbox 内」作为删除依据最稳妥。
  for (const dir of [devBehaviorDir, devResourceDir]) {
    if (!fs.existsSync(dir)) continue;
    for (const entry of fs.readdirSync(dir)) {
      const full = path.join(dir, entry);
      let target = '';
      try {
        target = fs.readlinkSync(full);
      } catch {
        continue; // 不是链接（真实用户的包目录），不碰
      }
      if (!path.resolve(target).toLowerCase().startsWith(sandbox.toLowerCase())) continue;
      try {
        fs.rmdirSync(full); // junction 用 rmdir 只摘链接，不进目标
      } catch {
        /* 已不存在 */
      }
    }
  }

  // 注销本次的探针登记，避免污染用户的项目/游戏列表
  try {
    await callCore('game.remove', { id: fakeVersion });
  } catch {
    /* 已移除 */
  }
  if (probeProjectId) {
    try {
      await callCore('project.remove', { id: probeProjectId });
    } catch {
      /* 已移除 */
    }
  }

  fs.rmSync(sandbox, { recursive: true, force: true });
  core.stdin.end();
  core.kill();
}
}

main().then(() => {
  console.log('----------------------------------------');
  console.log(`通过 ${passed} 项，失败 ${failed} 项`);
  process.exit(failed === 0 ? 0 : 1);
});
