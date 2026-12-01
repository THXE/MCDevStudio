'use strict';

/**
 * 模板系统真实链路验收（Electron + 真内核 + 真 IPC + 真磁盘）。
 *
 * 与其它测试的分工：
 *   tools/test/test-templates.js        纯 Node + 真内核，覆盖内核行为（73 项）
 *   cargo test                     内核单测（90 项）
 *   tools/probe/probe-main-wiring.js     主进程装配自检（纯 Node）
 *   本脚本                          渲染进程 → preload → 主进程 → 内核 → 磁盘 全链路
 *
 * 为什么必须单独有这一层：前三层各自都能通过，但 `builtinRoot` 注入、
 * `packs` 字段名这类问题只在跨层时暴露——它们不会让任何单层自测失败，
 * 只会让界面上的模板点不动、或者显示成「文件缺失」。
 *
 * 隔离措施（三条都必要）：
 *   1. `--user-data-dir` 指到临时目录：避开正在运行实例的单实例锁，
 *      也让 `templates.json` / `projects.json` 不落到真实用户数据里；
 *   2. `MCDEV_CORE` 指到指定内核产物：正式产物常被运行中的实例占用；
 *   3. `MCDEV_PROBE_PROJECT_ROOT` 指到临时目录：建项目不写进用户真实工作区。
 *
 * 用法：
 *   node tools/probe/probe-template-live.js
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '../..');

/** 内核产物：优先 MCDEV_CORE，否则取候选里最新的（同 test-hotreload.js 的取舍） */
const coreCandidates = [
  process.env.MCDEV_CORE,
  path.join(root, 'core', 'target', 'release', 'mcdev-core.exe'),
  path.join(root, 'build', 'target-verify', 'release', 'mcdev-core.exe'),
  path.join(root, 'build', 'core', 'release', 'mcdev-core.exe')
].filter(Boolean);
const coreExe = coreCandidates
  .filter((item) => fs.existsSync(item))
  .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];

if (!coreExe) {
  console.error('✗ 找不到内核产物，请先 cargo build --release --manifest-path core\\Cargo.toml');
  process.exit(1);
}

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'mcdev-live-'));
const userDataDir = path.join(sandbox, 'userdata');
const projectRoot = path.join(sandbox, 'projects');
fs.mkdirSync(userDataDir, { recursive: true });
fs.mkdirSync(projectRoot, { recursive: true });

const electronCli = path.join(root, 'node_modules', 'electron', 'cli.js');
if (!fs.existsSync(electronCli)) {
  console.error('✗ 找不到 electron，请先 npm install');
  process.exit(1);
}

const result = spawnSync(
  process.execPath,
  [
    electronCli,
    '.',
    '--eval=templates',
    '--eval-file=probe-template-live.js',
    `--user-data-dir=${userDataDir}`
  ],
  {
    cwd: root,
    encoding: 'utf8',
    timeout: 180000,
    env: {
      ...process.env,
      MCDEV_CORE: coreExe,
      MCDEV_DRY_RUN: '1',
      MCDEV_PROBE_PROJECT_ROOT: projectRoot
    }
  }
);

const output = `${result.stdout || ''}\n${result.stderr || ''}`;
const marker = output.indexOf('TEMPLATE_LIVE');

fs.rmSync(sandbox, { recursive: true, force: true });

if (marker < 0) {
  console.error('✗ 未拿到联调结果，输出末尾：');
  console.error(output.slice(-2000));
  process.exit(1);
}

// 从标记处截到配对的花括号
const text = output.slice(marker + 'TEMPLATE_LIVE'.length);
let depth = 0;
let end = -1;
for (let i = 0; i < text.length; i += 1) {
  if (text[i] === '{') depth += 1;
  if (text[i] === '}') {
    depth -= 1;
    if (depth === 0) {
      end = i + 1;
      break;
    }
  }
}

let report;
try {
  report = JSON.parse(text.slice(0, end));
} catch (error) {
  console.error(`✗ 联调结果不是合法 JSON：${error.message}`);
  console.error(text.slice(0, 1200));
  process.exit(1);
}

for (const item of report.results || []) {
  if (item.pass) {
    console.log(`✓ ${item.label}`);
  } else {
    console.error(`✗ ${item.label}${item.detail ? `\n    ${item.detail}` : ''}`);
  }
}

const passed = (report.results || []).filter((item) => item.pass).length;
const failed = (report.results || []).filter((item) => !item.pass).length;

console.log('----------------------------------------');
console.log(`通过 ${passed} 项，失败 ${failed} 项`);
if (report.fatal) console.error(`致命错误：${report.fatal}`);

process.exit(report.pass && failed === 0 ? 0 : 1);
