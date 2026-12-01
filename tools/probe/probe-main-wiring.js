'use strict';

/**
 * 主进程模块装配自检。
 *
 * 纯 Node 运行，不启动 Electron 窗口。目的：
 *   1. 所有 src/main 下的模块都能被 require（无语法错、无循环依赖）
 *   2. 各模块导出的名字非空
 *   3. captcha.js 顶层不 require electron（保证回环服务可纯 Node 单测）
 *   4. ipc-auth.js 的装配函数存在
 *
 * 用法：node tools/probe/probe-main-wiring.js
 */

const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '../..');

const modules = [
  'src/main/crypto/crypto.js',
  'src/main/auth/urs.js',
  'src/main/auth/login.js',
  'src/main/auth/session-store.js',
  'src/main/download/mcs.js',
  'src/main/download/downloader.js',
  'src/main/download/installer.js',
  'src/main/devstats/devstats.js',
  'src/main/template/template-ipc.js'
];

let failures = 0;

for (const relative of modules) {
  const full = path.join(root, relative);
  try {
    const exported = require(full);
    const names = Object.keys(exported || {});
    if (names.length === 0) {
      console.error(`✗ ${relative} 未导出任何成员`);
      failures += 1;
      continue;
    }
    console.log(`✓ ${relative}（${names.length} 个导出）`);
  } catch (error) {
    console.error(`✗ ${relative} 加载失败：${error.message}`);
    failures += 1;
  }
}

// captcha.js 的顶层不应依赖 electron，否则纯 Node 单测跑不了
const captchaSource = fs.readFileSync(path.join(root, 'src/main/auth/captcha.js'), 'utf8');
const topLevel = captchaSource.split('function startCaptchaServer')[0];
if (/require\(\s*['"]electron['"]\s*\)/.test(topLevel)) {
  console.error('✗ captcha.js 顶层 require 了 electron');
  failures += 1;
} else {
  console.log('✓ captcha.js 顶层不依赖 electron');
}

// 接线层在纯 Node 下会因 require electron 失败，这里只做源码层检查
const ipcSource = fs.readFileSync(path.join(root, 'src/main/auth/ipc-auth.js'), 'utf8');
const wiring = [
  ['registerAuthAndDownloadIpc', /function registerAuthAndDownloadIpc/],
  ['auth:status', /'auth:status'/],
  ['auth:login', /'auth:login'/],
  ['auth:logout', /'auth:logout'/],
  ['auth:cancelChallenge', /'auth:cancelChallenge'/],
  ['download:list', /'download:list'/],
  ['download:start', /'download:start'/],
  ['download:cancel', /'download:cancel'/],
  ['devstats:overview', /'devstats:overview'/]
];
for (const [label, pattern] of wiring) {
  if (pattern.test(ipcSource)) {
    console.log(`✓ ipc-auth 暴露 ${label}`);
  } else {
    console.error(`✗ ipc-auth 缺少 ${label}`);
    failures += 1;
  }
}

// 模板接线层：六个通道必须齐全（契约见 docs/模板系统.md 第五节）
const templateSource = fs.readFileSync(path.join(root, 'src/main/template/template-ipc.js'), 'utf8');
const templateWiring = [
  ['registerTemplateIpc', /function registerTemplateIpc/],
  ['template:list', /'template:list'/],
  ['template:chooseZip', /'template:chooseZip'/],
  ['template:probe', /'template:probe'/],
  ['template:import', /'template:import'/],
  ['template:fromProject', /'template:fromProject'/],
  ['template:remove', /'template:remove'/]
];
for (const [label, pattern] of templateWiring) {
  if (pattern.test(templateSource)) {
    console.log(`✓ template-ipc 暴露 ${label}`);
  } else {
    console.error(`✗ template-ipc 缺少 ${label}`);
    failures += 1;
  }
}

// 模板接线层同样不能顶层 require electron，否则纯 Node 下不可 require
const templateTopLevel = templateSource.split('function registerTemplateIpc')[0];
if (/^[^/]*?\brequire\(\s*['"]electron['"]\s*\)/m.test(templateTopLevel)) {
  console.error('✗ template-ipc.js 顶层 require 了 electron');
  failures += 1;
} else {
  console.log('✓ template-ipc.js 顶层不依赖 electron');
}

// preload 必须把通道挂在同一个命名空间下
const preloadSource = fs.readFileSync(path.join(root, 'preload.js'), 'utf8');
for (const channel of ['auth:', 'download:', 'devstats:', 'template:']) {
  if (preloadSource.includes(`'${channel}`)) {
    console.log(`✓ preload 覆盖 ${channel} 前缀`);
  } else {
    console.error(`✗ preload 缺少 ${channel} 前缀`);
    failures += 1;
  }
}

console.log('----------------------------------------');
if (failures === 0) {
  console.log('全部通过');
  process.exit(0);
}
console.log(`失败 ${failures} 项`);
process.exit(1);
