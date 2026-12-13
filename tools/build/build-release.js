#!/usr/bin/env node
'use strict';

// MCDevStudio —— 一次产出两个发行附件的构建入口。
//
//   node tools/build/build-release.js         # 完整：内核 + CLI + 安装包 + 便携包 + sha256
//   node tools/build/build-release.js --skip-installer   # 只出 CLI 便携包（调 CLI 时用）
//
// 为什么要这个脚本：发行物现在有**两个**（NSIS 安装包、CLI 便携 zip），而且它们
// 必须来自同一次提交、同一组版本号。手敲四五个命令必然漏；版本号抄错一次就会
// 出现「安装包里是 1.0.0、便携包文件名是 0.9.0」这种无法解释的产物。
//
// 不引依赖：zip 用 Windows 自带 PowerShell `Compress-Archive`，哈希用 Get-FileHash。

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const DIST = path.join(ROOT, 'build', 'dist');
const TMP = path.join(ROOT, 'build', '_tmp');

function fail(message) {
  console.error(`\n[build-release] 失败：${message}`);
  process.exit(1);
}

function readPackageVersion() {
  const text = fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8');
  return JSON.parse(text).version;
}

// cli/Cargo.toml 的 version 就是 `mcdve --version` 打印的东西
function readCargoVersion(manifest) {
  const text = fs.readFileSync(path.join(ROOT, manifest), 'utf8');
  const match = text.match(/^version\s*=\s*"([^"]+)"/m);
  if (!match) fail(`读不到 ${manifest} 的 version`);
  return match[1];
}

function run(label, command, args, options) {
  console.log(`\n[build-release] ${label}`);
  console.log(`  > ${command} ${args.join(' ')}`);
  const result = spawnSync(command, args, {
    cwd: ROOT,
    stdio: 'inherit',
    shell: false,
    ...options
  });
  if (result.status !== 0) {
    fail(`${label} 退出码 ${result.status === null ? result.signal : result.status}`);
  }
}

function runPowerShell(label, script) {
  run(label, 'powershell', [
    '-NoProfile',
    '-ExecutionPolicy',
    'Bypass',
    '-Command',
    script
  ]);
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function copyDir(from, to) {
  fs.cpSync(from, to, { recursive: true });
}

function writeText(file, text) {
  // 统一 UTF-8 无 BOM + LF：文本产物不该带 Windows 的历史包袱
  fs.writeFileSync(file, text, 'utf8');
}

function sha256(file) {
  const target = path.join(DIST, path.basename(file));
  const escaped = target.replace(/'/g, "''");
  runPowerShell(
    `计算 ${path.basename(file)} 的 sha256`,
    `(Get-FileHash -LiteralPath '${escaped}' -Algorithm SHA256).Hash.ToLower() + '  ' + [System.IO.Path]::GetFileName('${escaped}') | Set-Content -LiteralPath '${escaped}.sha256' -Encoding ASCII`
  );
}

function main() {
  const skipInstaller = process.argv.includes('--skip-installer');
  const productVersion = readPackageVersion();
  const cliVersion = readCargoVersion(path.join('cli', 'Cargo.toml'));
  const coreVersion = readCargoVersion(path.join('core', 'Cargo.toml'));

  console.log('[build-release] 版本');
  console.log(`  产品   ${productVersion}  (MCDevStudio-${productVersion}-Setup.exe)`);
  console.log(`  CLI    ${cliVersion}  (mcdve-${cliVersion}-portable.zip)`);
  console.log(`  内核   ${coreVersion}`);

  if (cliVersion !== coreVersion) {
    // 两者刻意同步：否则 `mcdve --verbose` 会打出「CLI 1.0.0 ｜ 内核 0.9.0」
    fail(`cli (${cliVersion}) 与 core (${coreVersion}) 版本不一致，请先对齐 Cargo.toml`);
  }

  ensureDir(TMP);
  ensureDir(DIST);

  // ── 1. Rust 产物 ──
  run('编译内核', 'cargo', ['build', '--release', '--manifest-path', path.join('core', 'Cargo.toml')]);
  run('编译 CLI', 'cargo', ['build', '--release', '--manifest-path', path.join('cli', 'Cargo.toml')]);

  // ── 2. 安装包（NSIS）──
  if (skipInstaller) {
    console.log('\n[build-release] 跳过安装包（--skip-installer）');
  } else {
    run('打包安装程序', 'node', [path.join('tools', 'build', 'build-win.js'), '--win', 'nsis', '--x64', '--publish', 'never']);
  }

  // ── 3. CLI 便携包 ──
  const stage = path.join(TMP, `mcdve-${cliVersion}-portable`);
  fs.rmSync(stage, { recursive: true, force: true });
  ensureDir(stage);

  const cliExe = path.join(ROOT, 'cli', 'target', 'release', 'mcdve.exe');
  if (!fs.existsSync(cliExe)) fail(`找不到 ${cliExe}`);
  fs.copyFileSync(cliExe, path.join(stage, 'mcdve.exe'));
  copyDir(path.join(ROOT, 'templates'), path.join(stage, 'templates'));
  fs.copyFileSync(path.join(ROOT, 'LICENSE'), path.join(stage, 'LICENSE'));
  fs.copyFileSync(path.join(ROOT, 'tools', 'build', 'portable-README.txt'), path.join(stage, 'README-cli.txt'));
  writeText(
    path.join(stage, 'VERSION'),
    `mcdve ${cliVersion}\nMCDevStudio ${productVersion}\nbuild ${new Date().toISOString()}\n`
  );

  const portableZip = path.join(DIST, `mcdve-${cliVersion}-portable.zip`);
  fs.rmSync(portableZip, { force: true });
  const stageEscaped = stage.replace(/'/g, "''");
  const zipEscaped = portableZip.replace(/'/g, "''");
  // 注意用 -Path 而不是 -LiteralPath：`-LiteralPath` 不展开 `*` 通配符，
  // 会把 `stage\*` 当成一个真实文件名而报 ItemNotFound（实测踩过）。
  const stagePattern = `${stage}\\*`.replace(/'/g, "''");
  runPowerShell(
    '打包 CLI 便携 zip',
    `Compress-Archive -Path '${stagePattern}' -DestinationPath '${zipEscaped}' -CompressionLevel Optimal -Force`
  );

  // ── 4. 校验和 ──
  sha256(portableZip);
  const setup = path.join(DIST, `MCDevStudio-${productVersion}-Setup.exe`);
  if (fs.existsSync(setup)) {
    sha256(setup);
  } else if (!skipInstaller) {
    fail(`安装包未生成：${setup}`);
  }

  // ── 5. 汇总 ──
  console.log('\n[build-release] 完成，发行附件（同一 Release 一起上传）：');
  for (const file of fs.readdirSync(DIST).sort()) {
    if (!/\.(exe|zip|sha256)$/i.test(file)) continue;
    const size = fs.statSync(path.join(DIST, file)).size;
    console.log(`  ${file.padEnd(42)} ${(size / 1024 / 1024).toFixed(1)} MB`);
  }
  console.log('');
}

main();
