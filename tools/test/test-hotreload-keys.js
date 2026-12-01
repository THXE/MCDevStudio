'use strict';

/**
 * 热重载按键：前端键码表 与 内核校验器 的一致性自检。
 *
 * 为什么需要它：前端负责「用户按下的键 → 虚拟键码」，内核负责「键码能不能存」。
 * 两边只要有一处不一致，就会出现「界面能录、游戏内永远不触发」或
 * 「内核拒收、用户改了没生效」这类静默故障，而且都不会报错。
 *
 * 做法：从前端 `keys.js` 抽出全部可绑定键码，逐个喂给内核的 `core.config.set`，
 * 断言全部被接受；再喂几个非法码，断言全部被拒绝。
 *
 * 用法：node tools/test/test-hotreload-keys.js
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.resolve(__dirname, '../..');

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

/* ---------- 1. 从前端模块抽出键码表 ---------- */

const keysSource = fs.readFileSync(path.join(root, 'src/renderer/keys.js'), 'utf8');

// 只解析 KEY_BOARD_TYPE 数组里的 code 字段，不执行前端模块
// （它是 ES Module，且不依赖 DOM，但仍统一用文本解析，避免引入加载器）
const tableMatch = keysSource.match(/export const KEY_BOARD_TYPE = \[([\s\S]*?)\n\];/);
check('能定位前端键码表', Boolean(tableMatch));

const frontendCodes = tableMatch
  ? [...tableMatch[1].matchAll(/\{\s*code:\s*(\d+)\s*,\s*label:\s*'([^']*)'\s*\}/g)].map(
      (m) => ({ code: Number(m[1]), label: m[2] })
    )
  : [];

check(
  '前端键码表非空且无重复',
  frontendCodes.length > 0 &&
    new Set(frontendCodes.map((item) => item.code)).size === frontendCodes.length,
  `共 ${frontendCodes.length} 项`
);

// 明确不该出现在表里的码
for (const [name, code] of [
  ['Shift(16)', 16],
  ['Control(17)', 17],
  ['Alt(18)', 18]
]) {
  check(
    `前端表排除修饰键 ${name}`,
    !frontendCodes.some((item) => item.code === code)
  );
}

/* ---------- 2. 内核校验器 ---------- */

const coreCandidates = [
  process.env.MCDEV_CORE,
  path.join(root, 'core', 'target', 'release', 'mcdev-core.exe'),
  path.join(root, 'build', 'target-verify', 'release', 'mcdev-core.exe')
].filter(Boolean);
const coreExe = coreCandidates
  .filter((item) => fs.existsSync(item))
  .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];

if (!coreExe) {
  console.error('✗ 找不到内核产物');
  process.exit(1);
}

/** 常驻内核（配置读写要在同一进程里看结果） */
const { spawn } = require('node:child_process');
const core = spawn(coreExe, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
core.stdout.setEncoding('utf8');
core.stderr.setEncoding('utf8');

let buffer = '';
const pending = new Map();
let nextId = 1;

core.stdout.on('data', (chunk) => {
  buffer += chunk;
  const lines = buffer.split('\n');
  buffer = lines.pop() || '';
  for (const line of lines) {
    if (!line.trim()) continue;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      continue;
    }
    if (message.id !== undefined && pending.has(message.id)) {
      const { resolve } = pending.get(message.id);
      pending.delete(message.id);
      resolve(message);
    }
  }
});

function call(method, params) {
  const id = nextId;
  nextId += 1;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`${method} 超时`));
    }, 20000);
    pending.set(id, {
      resolve: (message) => {
        clearTimeout(timer);
        resolve(message);
      }
    });
    core.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params: params || {} })}\n`);
  });
}

async function main() {
  // 记下原值，结束时恢复（不要污染用户的按键设置）
  const before = await call('core.config.get', {});
  const originalKey = before.result ? before.result.hotReloadKey : 119;

  try {
    // 2.1 前端能录的键，内核必须都能存
    const rejected = [];
    for (const item of frontendCodes) {
      const response = await call('core.config.set', { config: { hotReloadKey: item.code } });
      if (response.error) {
        rejected.push(`${item.code}(${item.label}): ${response.error.message}`);
      }
    }
    check(
      `前端 ${frontendCodes.length} 个键码全部被内核接受`,
      rejected.length === 0,
      rejected.join('\n    ')
    );

    // 2.2 非法码必须被拒绝，且给出可读原因
    for (const [name, code] of [
      ['Shift', 16],
      ['Control', 17],
      ['Alt', 18],
      ['零', 0],
      ['超范围', 70000],
      ['枚举空隙 41', 41]
    ]) {
      const response = await call('core.config.set', { config: { hotReloadKey: code } });
      check(
        `内核拒绝非法键码 ${name}(${code})`,
        Boolean(response.error),
        JSON.stringify(response).slice(0, 200)
      );
    }

    // 2.3 落盘后读回来必须一致（配置真的写进去了，不是只在内存里）
    const target = 82; // R
    await call('core.config.set', { config: { hotReloadKey: target } });
    const after = await call('core.config.get', {});
    check(
      '按键改动已落盘并可读回',
      after.result && after.result.hotReloadKey === target,
      JSON.stringify(after.result && after.result.hotReloadKey)
    );
  } finally {
    // 恢复用户原来的按键
    await call('core.config.set', { config: { hotReloadKey: originalKey } }).catch(() => null);
    core.stdin.end();
    core.kill();
  }

  console.log('----------------------------------------');
  console.log(`通过 ${passed} 项，失败 ${failed} 项`);
  process.exit(failed === 0 ? 0 : 1);
}

main();
