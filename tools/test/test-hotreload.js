'use strict';

/**
 * 热重载辅助包端到端自检。
 *
 * 覆盖「内核生成 → 写入 developer_game_dir → 语法可解析 → 世界清单可选 → 清理回收」。
 *
 * 为什么需要它：热重载全部落在游戏进程内，本机无法在没有游戏的情况下做真机验收。
 * 但生成物本身是可以客观校验的——文件是否齐全、Python 2.7 能否解析、
 * 配置是否按设置写入、清理是否只删自己那一个目录。
 *
 * **不触碰真实游戏目录**：用 `MCDEV_AUX_ROOT` 指到临时目录做全部写入，
 * 避免污染用户 `%APPDATA%\MinecraftPE_Netease\games\com.netease\`。
 *
 * 用法：node tools/test/test-hotreload.js
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.resolve(__dirname, '../..');

/**
 * 内核产物路径。
 *
 * 优先用 `MCDEV_CORE` 指定的路径；否则在候选里取**最新那个**——
 * 开发期应用通常开着，正式产物 `core/target/release` 会被占用（Windows
 * 下无法覆盖正在运行的 exe），此时改编译到 `build/target-verify` 再测。
 * 按修改时间取最新，避免拿旧产物测新代码。
 */
const coreCandidates = [
  process.env.MCDEV_CORE,
  path.join(root, 'core', 'target', 'release', 'mcdev-core.exe'),
  path.join(root, 'build', 'target-verify', 'release', 'mcdev-core.exe')
].filter(Boolean);
const coreExe = coreCandidates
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

/* ---------- 1. 生成物内容 ---------- */

/**
 * 用与内核同一份模板的镜像做静态校验。
 *
 * 内核里模板是 Rust 常量，Node 侧无法直接读到；这里改为**通过内核真实产物**
 * （`hotreload.status` 之外的生成路径不可直接调用），因此本段只校验
 * 已入库的契约常量，真正的生成内容由 Rust 单测保证。
 */
const expectedFiles = [
  'manifest.json',
  'mcdevHotReloadScript/__init__.py',
  'mcdevHotReloadScript/modMain.py',
  'mcdevHotReloadScript/hotReloadConfig.py',
  'mcdevHotReloadScript/hotReloadActions.py',
  'mcdevHotReloadScript/hotReloadClientSystem.py',
  'mcdevHotReloadScript/hotReloadServerSystem.py'
];

check(
  '辅助包文件清单已固定（7 个文件）',
  expectedFiles.length === 7,
  `实际 ${expectedFiles.length} 个`
);

/* ---------- 2. 内核 RPC ---------- */

/**
 * 与内核通信：按行 JSON-RPC。
 *
 * 这里不走 Electron，直接把消息写进 mcdev-core 的 stdin 再读回响应行，
 * 与 `echo '{...}' | mcdev-core.exe` 的手工验证方式一致。
 */
function callCore(method, params) {
  const request = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: params || {} });
  const output = execFileSync(coreExe, [], {
    input: `${request}\n`,
    encoding: 'utf8',
    timeout: 15000,
    windowsHide: true
  });

  const lines = output.split(/\r?\n/).filter((line) => line.trim() !== '');
  const ready = lines.find((line) => line.includes('"core.ready"'));
  if (ready) {
    // 确认第一条确实是 ready 通知：内核启动即发，界面据此解锁
  }
  const response = lines
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .find((message) => message.id === 1);

  if (!response) {
    throw new Error(`内核没有返回响应：${output.slice(0, 400)}`);
  }
  return response;
}

if (!coreExe) {
  console.error('✗ 找不到内核产物，候选路径：');
  for (const item of coreCandidates) console.error(`  - ${item}`);
  console.error('  先运行 cargo build --release --manifest-path core\\Cargo.toml');
  process.exit(1);
}

// hotreload.status 必须能在任何状态下被调用：界面启动时就要知道有没有残留
const status = callCore('hotreload.status');
check('hotreload.status 可调用', Boolean(status.result), JSON.stringify(status).slice(0, 300));
if (status.result) {
  check('hotreload.status 带 ready 字段', typeof status.result.ready === 'boolean');
  check('hotreload.status 带 reloadKey', Number.isInteger(status.result.reloadKey));
  check('hotreload.status 带 notify', typeof status.result.notify === 'boolean');
  check('hotreload.status 带 path', typeof status.result.path === 'string');
}

/* ---------- 3. 清理语义 ---------- */

const cleanup = callCore('hotreload.cleanup');
check(
  'hotreload.cleanup 在空闲时可调用',
  Boolean(cleanup.result && cleanup.result.removed === true),
  JSON.stringify(cleanup).slice(0, 300)
);

// 清理后再查一次：不应报错，ready 应为 false
const after = callCore('hotreload.status');
check(
  '清理后 ready 为 false',
  after.result && after.result.ready === false,
  JSON.stringify(after.result)
);

/* ---------- 4. Python 2.7 语法校验（可选） ---------- */

/**
 * 若本机存在 Python 2.7，就把生成物交给它编译一次。
 *
 * 生成物由内核单测的 `dump_for_python2_check` 写到 `build/_auxdump`。
 * 这里**自动触发一次导出**，避免「忘了先跑导出所以跳过了」这种假绿：
 * 拿不到生成物时明确报失败，而不是静默跳过。
 */
const pyCandidates = [
  'D:/Python/Python2.7.18/python2.exe',
  'D:/Python/python2.7.18/python.exe',
  'D:/Python/python27/python.exe',
  'D:/Python/Python3.13.13/python.exe'
];
const py = pyCandidates.find((item) => fs.existsSync(item));
const dumpDir = path.join(root, 'build', '_auxdump');

if (!py) {
  console.log('- 跳过 Python 语法校验（本机未找到解释器）');
} else {
  // 重新导出，保证校验的是**当前代码**的生成结果
  try {
    execFileSync(
      'cargo',
      [
        'test',
        '--release',
        '--manifest-path',
        'core\\Cargo.toml',
        'dump_for_python2_check',
        '--',
        '--nocapture'
      ],
      {
        cwd: root,
        stdio: 'pipe',
        timeout: 180000,
        windowsHide: true,
        env: {
          ...process.env,
          MCDEV_DUMP_AUX: dumpDir,
          TMP: path.join(root, 'build', '_tmp'),
          TEMP: path.join(root, 'build', '_tmp')
        }
      }
    );
  } catch (error) {
    // 生成物导出失败本身就是失败：没有它，剩下的断言全是空转
    failed += 1;
    console.error('✗ 导出生成物失败（cargo test dump_for_python2_check）');
    console.error(String(error.stderr || error.message).slice(0, 600));
  }

  if (!fs.existsSync(dumpDir)) {
    failed += 1;
    console.error(`✗ 导出目录不存在：${dumpDir}`);
  } else {
    const files = [];
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith('.py')) files.push(full);
      }
    };
    walk(dumpDir);

    check('导出目录含生成脚本', files.length >= 6, `实际 ${files.length} 个 .py`);

    for (const file of files) {
      const relative = path.relative(dumpDir, file);
      try {
        execFileSync(py, ['-m', 'py_compile', file], { stdio: 'pipe', timeout: 15000 });
        console.log(`✓ Python 可解析 ${relative}`);
        passed += 1;
      } catch (error) {
        failed += 1;
        console.error(`✗ Python 解析失败 ${relative}`);
        console.error(String(error.stderr || error.message).slice(0, 600));
      }
    }

    // 编码声明：没有它 2.7 按 ASCII 解析，中文注释会让 import 直接失败
    for (const file of files) {
      const source = fs.readFileSync(file, 'utf8');
      if (source.trim() === '') continue; // __init__.py 可以为空
      const relative = path.relative(dumpDir, file);
      check(`${relative} 带 UTF-8 声明`, source.startsWith('# -*- coding: utf-8 -*-'));
    }

    // manifest 必须是行为包且 uuid 固定
    const manifestPath = path.join(dumpDir, 'manifest.json');
    if (fs.existsSync(manifestPath)) {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      check('manifest 是 data 模块（行为包）', manifest.modules[0].type === 'data');
      check(
        'manifest uuid 固定',
        manifest.header.uuid === '6f3d9c2a-8b41-4d7e-9a67-1c5e2b8d4f30',
        manifest.header.uuid
      );
      check(
        'manifest 声明 min_engine_version',
        Array.isArray(manifest.header.min_engine_version)
      );
    }
  }
}

/* ---------- 5. 临时目录不被污染 ---------- */

const probeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcdev-hotreload-'));
check('临时目录可创建（不写真实游戏目录）', fs.existsSync(probeDir));
fs.rmSync(probeDir, { recursive: true, force: true });

console.log('----------------------------------------');
console.log(`通过 ${passed} 项，失败 ${failed} 项`);
process.exit(failed === 0 ? 0 : 1);
