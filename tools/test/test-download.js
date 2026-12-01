'use strict';

/**
 * 下载链路自测（纯 Node 运行，无 Electron、无网络、无第三方依赖）。
 *
 *   node tools/test/test-download.js            # 跑全部断言
 *
 * 覆盖范围（契约 docs/登录与下载.md 第三节）：
 *   1. 简易 zip 生成器 + 三份测试包（正常 / ../ 穿越 / 穿越+设备名混合恶意）
 *   2. safeArchivePath 与解压预检拒绝恶意包
 *   3. parseGamePatch 拒绝空清单 / 坏 md5 / 大小写重复 / 缺主程序
 *   4. cropSourceRoot 裁剪唯一游戏目录、拒绝多重目录
 *   5. 端到端：解压 → 裁剪 → 校验 → 写元数据 → 提交
 *   6. 清单即白名单：清单外文件被删、清单内文件 MD5 不符要报错
 *   7. mcs.js 清单解析与 CDN 签名（纯函数，不需要登录）
 *   8. downloader.js 的续传/416/206 范围校验（本地 http 服务模拟）
 *
 * 退出码：全部通过 0，任一断言失败 1。
 */

const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const http = require('node:http');

const installer = require('../../src/main/download/installer');
const mcs = require('../../src/main/download/mcs');
const downloader = require('../../src/main/download/downloader');

const PROJECT_ROOT = path.resolve(__dirname, '../..');
const TMP_ROOT = path.join(os.tmpdir(), `mcdev-test-download-${process.pid}-${Date.now()}`);

let passed = 0;
const failures = [];

function ok(condition, description) {
  if (condition) {
    passed += 1;
    console.log(`  [通过] ${description}`);
    return;
  }
  failures.push(description);
  console.log(`  [失败] ${description}`);
}

function throwsWithCode(fn, code, description) {
  try {
    fn();
    failures.push(`${description}（未抛出异常）`);
    console.log(`  [失败] ${description}：未抛出异常`);
    return null;
  } catch (error) {
    const matched = error instanceof installer.InstallError && error.code === code;
    ok(matched, `${description}（实际 ${error.name}:${error.code}）`);
    return matched ? error : null;
  }
}

async function throwsAsyncWithCode(fn, code, description) {
  try {
    await fn();
    failures.push(`${description}（未抛出异常）`);
    console.log(`  [失败] ${description}：未抛出异常`);
    return null;
  } catch (error) {
    const matched = error instanceof installer.InstallError && error.code === code;
    ok(matched, `${description}（实际 ${error.name}:${error.code}）`);
    return matched ? error : null;
  }
}

/* ─────────────────────────── 简易 zip 生成器 ─────────────────────────── */

function crc32(buffer) {
  let table = crc32.table;
  if (!table) {
    table = crc32.table = new Uint32Array(256);
    for (let i = 0; i < 256; i += 1) {
      let value = i;
      for (let bit = 0; bit < 8; bit += 1) {
        value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
      }
      table[i] = value >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    crc = table[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * 生成 zip：entries = [{ name, data:Buffer|string, store?:boolean, directory?:boolean }]
 * 只实现标准 zip（非 ZIP64），足够覆盖本测试需要。
 */
function buildZip(entries) {
  const locals = [];
  const centrals = [];

  for (const entry of entries) {
    const nameBuffer = Buffer.from(entry.name, 'utf8');
    const raw = entry.directory
      ? Buffer.alloc(0)
      : Buffer.isBuffer(entry.data)
        ? entry.data
        : Buffer.from(String(entry.data ?? ''), 'utf8');
    const useStore = entry.store === true || entry.directory === true;
    const compressed = useStore ? raw : zlib.deflateRawSync(raw);
    const method = useStore ? 0 : 8;
    const crc = crc32(raw);
    const flags = 0x0800; // UTF-8 名称

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(flags, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0x21, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(raw.length, 22);
    localHeader.writeUInt16LE(nameBuffer.length, 26);
    localHeader.writeUInt16LE(0, 28);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x031e, 4); // made by: Unix, 3.0
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x21, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuffer.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    // external attrs：目录置 0x10；符号链接用 0xa1ff0000
    const mode = entry.symlink ? 0xa1ff : entry.directory ? 0x41ed : 0x81a4;
    central.writeUInt32LE(((mode & 0xffff) << 16) >>> 0, 38);
    central.writeUInt32LE(entry.localOffset || 0, 42);

    locals.push({ localHeader, nameBuffer, compressed });
    centrals.push({ central, nameBuffer });
  }

  // 计算本地头偏移
  let offset = 0;
  const localChunks = [];
  for (const item of locals) {
    item.central = null;
    localChunks.push(item.localHeader, item.nameBuffer, item.compressed);
    offset += item.localHeader.length + item.nameBuffer.length + item.compressed.length;
  }

  // 回填每个中央目录条目的本地头偏移
  let cursor = 0;
  const centralChunks = [];
  for (let i = 0; i < locals.length; i += 1) {
    const centralBuffer = Buffer.from(centrals[i].central);
    centralBuffer.writeUInt32LE(cursor, 42);
    centralChunks.push(centralBuffer, centrals[i].nameBuffer);
    cursor += locals[i].localHeader.length + locals[i].nameBuffer.length + locals[i].compressed.length;
  }

  const centralOffset = offset;
  const centralSize = centralChunks.reduce((sum, buffer) => sum + buffer.length, 0);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(locals.length, 8);
  eocd.writeUInt16LE(locals.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(centralOffset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localChunks, ...centralChunks, eocd]);
}

function md5Of(buffer) {
  return crypto.createHash('md5').update(buffer).digest('hex');
}

/**
 * 构造一个真正的 ZIP64 格式游戏包。
 *
 * 为什么需要这个生成器：官方游戏包实测就是 ZIP64（65535 条目触发哨兵、
 * 单文件超 4GB 用 64 位大小字段），installer 必须能解析它。
 * 这个包把「EOCD 哨兵 + ZIP64 EOCD + Locator + 条目 0x0001 扩展」都造出来，
 * 用来验证解析链路真的走通，而不是靠普通 zip 蒙混过关。
 *
 * 目录布局与普通包一致，便于复用后续断言。
 */
function buildZip64GameZip(buildDirName = 'Minecraft.Windows_3.10.0_zip64') {
  const files = {
    'Minecraft.Windows.exe': Buffer.from('MZ zip64 fake game executable', 'utf8'),
    'data/vanilla/resource_packs/vanilla.zip': Buffer.from('zip64 resource pack', 'utf8'),
    'Windows/AppxManifest.xml': Buffer.from('<Package zip64="true"/>', 'utf8'),
  };

  const entries = [
    { name: `${buildDirName}/`, directory: true },
    ...Object.entries(files).map(([relative, data]) => ({
      name: `${buildDirName}/${relative}`,
      data,
    })),
  ];

  const locals = [];
  const centrals = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuffer = Buffer.from(entry.name, 'utf8');
    const raw = entry.directory
      ? Buffer.alloc(0)
      : Buffer.isBuffer(entry.data)
        ? entry.data
        : Buffer.from(String(entry.data ?? ''), 'utf8');
    const useStore = entry.directory === true;
    const compressed = useStore ? raw : zlib.deflateRawSync(raw);
    const method = useStore ? 0 : 8;
    const crc = crc32(raw);
    const flags = 0x0800;

    // ZIP64 扩展字段：未压缩大小 + 压缩大小 + 本地头偏移，各 8 字节
    const zip64Extra = Buffer.alloc(4 + 24);
    zip64Extra.writeUInt16LE(0x0001, 0);
    zip64Extra.writeUInt16LE(24, 2);
    zip64Extra.writeBigUInt64LE(BigInt(raw.length), 4);
    zip64Extra.writeBigUInt64LE(BigInt(compressed.length), 12);
    zip64Extra.writeBigUInt64LE(BigInt(offset), 20);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    // 版本 45 = 4.5，ZIP64 要求的最低版本
    localHeader.writeUInt16LE(45, 4);
    localHeader.writeUInt16LE(flags, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0x21, 12);
    localHeader.writeUInt32LE(crc, 14);
    // 本地头的 32 位大小字段写哨兵，真实值在 central/extra 里
    localHeader.writeUInt32LE(0xffffffff, 18);
    localHeader.writeUInt32LE(0xffffffff, 22);
    localHeader.writeUInt16LE(nameBuffer.length, 26);
    localHeader.writeUInt16LE(zip64Extra.length, 28);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x032d, 4); // made by: Unix, 4.5
    central.writeUInt16LE(45, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x21, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(0xffffffff, 20); // 压缩大小哨兵
    central.writeUInt32LE(0xffffffff, 24); // 未压缩大小哨兵
    central.writeUInt16LE(nameBuffer.length, 28);
    central.writeUInt16LE(zip64Extra.length, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    const mode = entry.directory ? 0x41ed : 0x81a4;
    central.writeUInt32LE(((mode & 0xffff) << 16) >>> 0, 38);
    central.writeUInt32LE(0xffffffff, 42); // 本地头偏移哨兵

    locals.push({ localHeader, nameBuffer, zip64Extra, compressed });
    centrals.push({ central, nameBuffer, zip64Extra });
    offset += localHeader.length + nameBuffer.length + zip64Extra.length + compressed.length;
  }

  const localChunks = [];
  for (const item of locals) {
    localChunks.push(item.localHeader, item.nameBuffer, item.zip64Extra, item.compressed);
  }

  // 回填中央条目里的真实本地头偏移（写进 0x0001 扩展的第 3 个 8 字节）
  let cursor = 0;
  const centralChunks = [];
  for (let i = 0; i < locals.length; i += 1) {
    const item = centrals[i];
    const centralBuffer = Buffer.from(item.central);
    const extra = Buffer.from(item.zip64Extra);
    extra.writeBigUInt64LE(BigInt(cursor), 20);
    centralChunks.push(centralBuffer, item.nameBuffer, extra);
    cursor +=
      locals[i].localHeader.length + locals[i].nameBuffer.length +
      locals[i].zip64Extra.length + locals[i].compressed.length;
  }

  const centralOffset = cursor;
  const centralSize = centralChunks.reduce((sum, b) => sum + b.length, 0);

  // ZIP64 EOCD（0x06064b50）：56 字节
  const zip64Eocd = Buffer.alloc(56);
  zip64Eocd.writeUInt32LE(0x06064b50, 0);
  zip64Eocd.writeBigUInt64LE(BigInt(44), 4); // 本记录后续大小
  zip64Eocd.writeUInt16LE(45, 12);
  zip64Eocd.writeUInt16LE(45, 14);
  zip64Eocd.writeUInt32LE(0, 16);
  zip64Eocd.writeUInt32LE(0, 20);
  zip64Eocd.writeBigUInt64LE(BigInt(locals.length), 24);
  zip64Eocd.writeBigUInt64LE(BigInt(locals.length), 32);
  zip64Eocd.writeBigUInt64LE(BigInt(centralSize), 40);
  zip64Eocd.writeBigUInt64LE(BigInt(centralOffset), 48);

  // ZIP64 EOCD Locator（0x07064b50）：20 字节
  const locator = Buffer.alloc(20);
  locator.writeUInt32LE(0x07064b50, 0);
  locator.writeUInt32LE(0, 4);
  locator.writeBigUInt64LE(BigInt(centralOffset + centralSize), 8);
  locator.writeUInt32LE(1, 16);

  // 普通 EOCD：所有可能溢出的字段写哨兵
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(0xffff, 8);
  eocd.writeUInt16LE(0xffff, 10);
  eocd.writeUInt32LE(0xffffffff, 12);
  eocd.writeUInt32LE(0xffffffff, 16);
  eocd.writeUInt16LE(0, 20);

  return {
    buffer: Buffer.concat([...localChunks, ...centralChunks, zip64Eocd, locator, eocd]),
    files,
    buildDirName,
  };
}

/** 同步递归列出所有文件（测试断言用，不跟随符号链接） */
function listFilesSync(rootDir) {
  const files = [];
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    const full = path.join(rootDir, entry.name);
    if (entry.isDirectory()) files.push(...listFilesSync(full));
    else if (entry.isFile()) files.push(full);
  }
  return files;
}

/** 构造一份合法的游戏包：外层构建目录 game/，内含主程序与两个文件 */
function buildNormalGameZip(buildDirName = 'Minecraft.Windows_3.10.0.448891_x64') {
  const files = {
    'Minecraft.Windows.exe': Buffer.from('MZ fake game executable payload', 'utf8'),
    'data/vanilla/resource_packs/vanilla.zip': Buffer.from('fake resource pack', 'utf8'),
    'Windows/AppxManifest.xml': Buffer.from('<Package/>', 'utf8'),
  };
  const entries = [
    // 外层构建目录本身也作为一个目录条目，验证解压时不会写错位置
    { name: `${buildDirName}/`, directory: true },
    ...Object.entries(files).map(([relative, data]) => ({
      name: `${buildDirName}/${relative}`,
      data,
    })),
  ];
  return { buffer: buildZip(entries), files, buildDirName };
}

/* ─────────────────────────── 测试 1：zip 生成器自检 ─────────────────────────── */

async function testZipBuilder() {
  console.log('\n[1] 测试用 zip 生成器自检');
  const { buffer } = buildNormalGameZip();
  ok(buffer.length > 0, '生成的 zip 非空');
  ok(buffer.readUInt32LE(0) === 0x04034b50, '首个本地头签名正确');
  ok(buffer.readUInt32LE(buffer.length - 22) === 0x06054b50, '末 22 字节是 EOCD 签名');
  const entryCount = buffer.readUInt16LE(buffer.length - 22 + 10);
  ok(entryCount === 4, `EOCD 条目数为 4（实际 ${entryCount}）`);
}

/* ─────────────────────────── 测试 2：safeArchivePath ─────────────────────────── */

async function testSafeArchivePath() {
  console.log('\n[2] safeArchivePath 安全预检');

  const accepted = ['a.txt', 'dir/sub/a.txt', 'dir\\sub\\a.txt', './a.txt', 'Minecraft.Windows.exe'];
  for (const candidate of accepted) {
    try {
      const result = installer.safeArchivePath(candidate);
      ok(typeof result === 'string' && !result.startsWith('/'), `接受合法路径 ${candidate} → ${result}`);
    } catch (error) {
      ok(false, `接受合法路径 ${candidate}（却抛出 ${error.code}）`);
    }
  }

  const rejected = [
    ['', '空路径'],
    ['/etc/passwd', '绝对路径'],
    ['C:\\Windows\\system32\\evil.dll', '盘符路径'],
    ['../evil.dll', '../ 穿越'],
    ['dir/../../evil.dll', '多级 ../ 穿越'],
    ['a\u0000b.txt', 'NUL 字节'],
    ['a<b.txt', '非法字符 <'],
    ['a>b.txt', '非法字符 >'],
    ['a:b.txt', '非法字符 :'],
    ['a"b.txt', '非法字符 "'],
    ['a|b.txt', '非法字符 |'],
    ['a?b.txt', '非法字符 ?'],
    ['a*b.txt', '非法字符 *'],
    ['dir./a.txt', '结尾点'],
    ['dir /a.txt', '结尾空格'],
    ['CON', '设备名 CON'],
    ['aux.txt', '设备名 AUX'],
    ['dir/NUL.dll', '子目录里的设备名 NUL'],
    ['COM1.txt', '设备名 COM1'],
    ['LPT9', '设备名 LPT9'],
  ];
  for (const [candidate, label] of rejected) {
    throwsWithCode(
      () => installer.safeArchivePath(candidate),
      'GAME_ARCHIVE_UNSAFE',
      `拒绝${label}`
    );
  }
}

/* ─────────────────────────── 测试 3：恶意 zip 预检 ─────────────────────────── */

async function testMaliciousZip() {
  console.log('\n[3] 恶意 zip 预检');

  // 穿越条目：../ 相对路径
  const traversalZip = buildZip([
    { name: 'game/Minecraft.Windows.exe', data: 'exe' },
    { name: '../evil.dll', data: 'malicious' },
  ]);
  const traversalPath = path.join(TMP_ROOT, 'traversal.zip');
  await fsp.writeFile(traversalPath, traversalZip);
  await throwsAsyncWithCode(
    () => installer.extractZip(traversalPath, path.join(TMP_ROOT, 'out-traversal')),
    'GAME_ARCHIVE_UNSAFE',
    '拒绝含 ../ 穿越条目的 zip'
  );
  ok(
    !fs.existsSync(path.join(TMP_ROOT, 'evil.dll')),
    '穿越目标文件未被写到暂存区之外'
  );

  // 混合恶意包：穿越 + 设备名 + 非法字符
  const mixedZip = buildZip([
    { name: 'game/Minecraft.Windows.exe', data: 'exe' },
    { name: 'game/../../escape.txt', data: 'x' },
    { name: 'game/CON', data: 'x' },
  ]);
  const mixedPath = path.join(TMP_ROOT, 'mixed.zip');
  await fsp.writeFile(mixedPath, mixedZip);
  await throwsAsyncWithCode(
    () => installer.extractZip(mixedPath, path.join(TMP_ROOT, 'out-mixed')),
    'GAME_ARCHIVE_UNSAFE',
    '拒绝穿越+设备名的恶意 zip'
  );

  // 符号链接条目
  const linkZip = buildZip([
    { name: 'game/Minecraft.Windows.exe', data: 'exe' },
    { name: 'game/link', symlink: true, store: true, data: 'C:\\Windows\\system32\\cmd.exe' },
  ]);
  const linkPath = path.join(TMP_ROOT, 'link.zip');
  await fsp.writeFile(linkPath, linkZip);
  await throwsAsyncWithCode(
    () => installer.extractZip(linkPath, path.join(TMP_ROOT, 'out-link')),
    'GAME_ARCHIVE_UNSAFE',
    '拒绝符号链接条目'
  );

  // 大小写重复条目
  const dupZip = buildZip([
    { name: 'game/Minecraft.Windows.exe', data: 'exe' },
    { name: 'game/Data.txt', data: 'a' },
    { name: 'game/data.txt', data: 'b' },
  ]);
  const dupPath = path.join(TMP_ROOT, 'dup.zip');
  await fsp.writeFile(dupPath, dupZip);
  await throwsAsyncWithCode(
    () => installer.extractZip(dupPath, path.join(TMP_ROOT, 'out-dup')),
    'GAME_ARCHIVE_UNSAFE',
    '拒绝大小写重复条目'
  );

  // 空 zip
  const emptyZip = buildZip([]);
  const emptyPath = path.join(TMP_ROOT, 'empty.zip');
  await fsp.writeFile(emptyPath, emptyZip);
  await throwsAsyncWithCode(
    () => installer.extractZip(emptyPath, path.join(TMP_ROOT, 'out-empty')),
    'GAME_ARCHIVE_CORRUPT',
    '拒绝空 zip'
  );

  // 损坏 zip（随机字节）
  const corruptPath = path.join(TMP_ROOT, 'corrupt.zip');
  await fsp.writeFile(corruptPath, Buffer.alloc(4096, 0x5a));
  await throwsAsyncWithCode(
    () => installer.extractZip(corruptPath, path.join(TMP_ROOT, 'out-corrupt')),
    'GAME_ARCHIVE_CORRUPT',
    '拒绝损坏的 zip'
  );

  // ZIP64 支持：官方游戏包实测就是 ZIP64（6.22GB 清单值、2.80GB 实际、
  // 65535 条目触发哨兵），所以现在必须**能解析**，而不是像早期版本那样直接拒绝。
  //
  // 这里构造一个真正的 ZIP64 包：EOCD 写哨兵 + ZIP64 EOCD + Locator，
  // 中央目录条目的三个 32 位字段也写哨兵，真实值放进 0x0001 扩展字段。
  const zip64Path = path.join(TMP_ROOT, 'zip64-real.zip');
  await fsp.writeFile(zip64Path, buildZip64GameZip().buffer);

  let zip64Ok = true;
  let zip64Message = '';
  try {
    const outDir = path.join(TMP_ROOT, 'out-zip64');
    // 用 extractGameZip（含外层目录裁剪），与真实安装路径一致
    await installer.extractGameZip(zip64Path, outDir);
    const exe = path.join(outDir, 'Minecraft.Windows.exe');
    const resource = path.join(outDir, 'data', 'vanilla', 'resource_packs', 'vanilla.zip');
    if (!fs.existsSync(exe)) {
      zip64Ok = false;
      zip64Message = 'ZIP64 包解压后缺少主程序';
    } else if (!fs.existsSync(resource)) {
      zip64Ok = false;
      zip64Message = 'ZIP64 包解压后缺少嵌套资源文件';
    }
  } catch (error) {
    zip64Ok = false;
    zip64Message = `${error.code || ''} ${error.message}`;
  }
  ok(zip64Ok, `ZIP64 包能被正确解压（${zip64Message || 'ok'}）`);

  // 真正的结构损坏仍要报错，不能被 ZIP64 支持掩盖
  const brokenPath = path.join(TMP_ROOT, 'zip64-broken.zip');
  const brokenBuffer = Buffer.from(buildZip64GameZip().buffer);
  brokenBuffer.writeUInt16LE(0xffff, brokenBuffer.length - 22 + 10);
  // 抹掉 ZIP64 EOCD 签名，使 Locator 指向无效结构
  const locatorGuess = brokenBuffer.length - 22 - 20;
  if (locatorGuess >= 0) brokenBuffer.writeUInt32LE(0, locatorGuess);
  await fsp.writeFile(brokenPath, brokenBuffer);
  await throwsAsyncWithCode(
    () => installer.extractZip(brokenPath, path.join(TMP_ROOT, 'out-zip64-broken')),
    'GAME_ARCHIVE_CORRUPT',
    'ZIP64 结构损坏时仍然报错，不静默失败'
  );
}

/* ─────────────────────────── 测试 4：parseGamePatch ─────────────────────────── */

async function testParseGamePatch() {
  console.log('\n[4] parseGamePatch 清单解析');

  const goodMd5 = md5Of(Buffer.from('MZ fake game executable payload', 'utf8'));
  const good = JSON.stringify({
    md5: {
      'Minecraft.Windows.exe': goodMd5,
      'Windows/AppxManifest.xml': md5Of(Buffer.from('<Package/>', 'utf8')),
    },
  });
  const parsed = installer.parseGamePatch(good);
  ok(parsed instanceof Map && parsed.size === 2, '解析正常清单得到 2 个条目');
  ok(parsed.get('Minecraft.Windows.exe') === goodMd5, '主程序 MD5 被小写化保留');

  throwsWithCode(
    () => installer.parseGamePatch('{"md5": {}}'),
    'GAME_PATCH_INVALID',
    '拒绝空清单'
  );
  throwsWithCode(
    () => installer.parseGamePatch('{"md5": []}'),
    'GAME_PATCH_INVALID',
    '拒绝 md5 为数组'
  );
  throwsWithCode(
    () => installer.parseGamePatch('{}'),
    'GAME_PATCH_INVALID',
    '拒绝缺少 md5 字段'
  );
  throwsWithCode(
    () => installer.parseGamePatch('not json'),
    'GAME_PATCH_INVALID',
    '拒绝非 JSON 文本'
  );
  throwsWithCode(
    () =>
      installer.parseGamePatch(
        JSON.stringify({ md5: { 'Minecraft.Windows.exe': 'zzzz', 'a.txt': goodMd5 } })
      ),
    'GAME_PATCH_INVALID',
    '拒绝非 32 位 hex 的坏 MD5'
  );
  throwsWithCode(
    () =>
      installer.parseGamePatch(
        JSON.stringify({
          md5: { 'Minecraft.Windows.exe': goodMd5, 'Data/a.txt': goodMd5, 'data/A.txt': goodMd5 },
        })
      ),
    'GAME_PATCH_INVALID',
    '拒绝大小写重复路径'
  );
  throwsWithCode(
    () => installer.parseGamePatch(JSON.stringify({ md5: { 'a.txt': goodMd5 } })),
    'GAME_PATCH_INVALID',
    '拒绝缺少 Minecraft.Windows.exe 的清单'
  );
  throwsWithCode(
    () => installer.parseGamePatch(JSON.stringify({ md5: { '../Minecraft.Windows.exe': goodMd5 } })),
    'GAME_ARCHIVE_UNSAFE',
    '拒绝清单里的穿越路径'
  );
}

/* ─────────────────────────── 测试 5：cropSourceRoot ─────────────────────────── */

async function testCropSourceRoot() {
  console.log('\n[5] cropSourceRoot 外层构建目录裁剪');

  // 唯一目录
  const single = path.join(TMP_ROOT, 'crop-single');
  await fsp.mkdir(path.join(single, 'Minecraft.Windows_3.10.0_x64'), { recursive: true });
  await fsp.writeFile(path.join(single, 'Minecraft.Windows_3.10.0_x64', 'Minecraft.Windows.exe'), 'exe');
  const root = await installer.cropSourceRoot(single);
  ok(root === 'Minecraft.Windows_3.10.0_x64', `唯一游戏目录被识别为 ${root}`);

  // 主程序直接在根上：'' 表示无需裁剪
  const flat = path.join(TMP_ROOT, 'crop-flat');
  await fsp.mkdir(flat, { recursive: true });
  await fsp.writeFile(path.join(flat, 'Minecraft.Windows.exe'), 'exe');
  const flatRoot = await installer.cropSourceRoot(flat);
  ok(flatRoot === '', '主程序在根目录时裁剪结果为 ""');

  // 多重目录（两个候选）
  const multiple = path.join(TMP_ROOT, 'crop-multiple');
  for (const name of ['build-a', 'build-b']) {
    await fsp.mkdir(path.join(multiple, name), { recursive: true });
    await fsp.writeFile(path.join(multiple, name, 'Minecraft.Windows.exe'), 'exe');
  }
  await throwsAsyncWithCode(
    () => installer.cropSourceRoot(multiple),
    'GAME_NO_UNIQUE_ROOT',
    '拒绝多重游戏目录'
  );

  // 没有主程序
  const none = path.join(TMP_ROOT, 'crop-none');
  await fsp.mkdir(path.join(none, 'build'), { recursive: true });
  await fsp.writeFile(path.join(none, 'build', 'other.exe'), 'exe');
  await throwsAsyncWithCode(
    () => installer.cropSourceRoot(none),
    'GAME_NO_UNIQUE_ROOT',
    '拒绝没有主程序的暂存目录'
  );

  // 深度超过 2 的候选不算（契约 3.9）
  const deep = path.join(TMP_ROOT, 'crop-deep');
  await fsp.mkdir(path.join(deep, 'a', 'b'), { recursive: true });
  await fsp.writeFile(path.join(deep, 'a', 'b', 'Minecraft.Windows.exe'), 'exe');
  await throwsAsyncWithCode(
    () => installer.cropSourceRoot(deep),
    'GAME_NO_UNIQUE_ROOT',
    '拒绝深度 > 2 的游戏目录'
  );
}

/* ─────────────────────────── 测试 6：端到端安装 ─────────────────────────── */

async function testEndToEndInstall() {
  console.log('\n[6] 端到端：解压 → 裁剪 → 校验 → 元数据 → 提交');

  const { buffer, files, buildDirName } = buildNormalGameZip();
  const zipPath = path.join(TMP_ROOT, 'game-e2e.zip');
  await fsp.writeFile(zipPath, buffer);

  // 官方 patch.json 里没有外层构建目录
  const md5Map = {};
  for (const [relative, data] of Object.entries(files)) {
    md5Map[relative] = md5Of(data);
  }
  const patchText = JSON.stringify({ md5: md5Map });
  const hashes = installer.parseGamePatch(patchText);

  const versionsRoot = path.join(TMP_ROOT, 'games');
  const destination = path.join(versionsRoot, '3.10.0.448891');
  const progressEvents = [];

  const result = await installer.installGame({
    zipPath,
    patchText,
    destination,
    versionsRoot,
    meta: {
      version: '3.10.0.448891',
      patchMd5: 'a'.repeat(32),
      architecture: 'x64',
      channels: ['stable'],
      clientType: 'opengl',
    },
    onProgress: (event) => progressEvents.push(event),
  });

  ok(result.status === 'installed', '安装结果为 installed');
  ok(result.fileCount === hashes.size, `安装文件数 ${result.fileCount} == 清单 ${hashes.size}`);
  ok(fs.existsSync(path.join(destination, 'Minecraft.Windows.exe')), '主程序已落到目标目录');
  ok(
    fs.existsSync(path.join(destination, 'data', 'vanilla', 'resource_packs', 'vanilla.zip')),
    '嵌套文件路径正确（外层构建目录已被裁掉）'
  );
  ok(!fs.existsSync(path.join(destination, buildDirName)), '外层构建目录没有残留在目标里');
  ok(fs.existsSync(path.join(destination, 'patch.json')), 'patch.json 已写入目标目录');

  // 元数据六字段
  const metadata = JSON.parse(
    await fsp.readFile(path.join(destination, '.mcdev-game.json'), 'utf8')
  );
  const fields = ['version', 'patch_md5', 'architecture', 'channels', 'client_type', 'installed_at'];
  ok(
    fields.every((field) => metadata[field] !== undefined),
    `元数据六字段齐全：${Object.keys(metadata).join(', ')}`
  );
  ok(metadata.version === '3.10.0.448891', '元数据 version 正确');
  ok(metadata.architecture === 'x64', '元数据 architecture 正确');
  ok(Array.isArray(metadata.channels) && metadata.channels[0] === 'stable', '元数据 channels 正确');
  ok(metadata.client_type === 'opengl', '元数据 client_type 正确');
  ok(
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(metadata.installed_at),
    `元数据 installed_at 是 UTC ISO8601：${metadata.installed_at}`
  );

  // 进度事件结构
  const stages = new Set(progressEvents.map((event) => event.stage));
  ok(progressEvents.length > 0, `产生了 ${progressEvents.length} 个进度事件`);
  ok(
    progressEvents.every(
      (event) =>
        typeof event.stage === 'string' &&
        'version' in event &&
        typeof event.received === 'number' &&
        typeof event.total === 'number' &&
        (event.fraction === null || (event.fraction >= 0 && event.fraction <= 1)) &&
        typeof event.message === 'string'
    ),
    '所有进度事件结构为 {stage, version, received, total, fraction, message}'
  );
  ok(stages.has('extract') && stages.has('check') && stages.has('commit') && stages.has('done'),
    `进度阶段覆盖 extract/check/commit/done（实际 ${[...stages].join(', ')}）`);

  // 幂等：再装一次直接返回 already-installed
  const again = await installer.installGame({
    zipPath,
    patchText,
    destination,
    versionsRoot,
    meta: { version: '3.10.0.448891' },
  });
  ok(again.status === 'already-installed', '重复安装返回 already-installed（幂等）');

  // 半残留目录：目标存在但没有元数据
  const halfRoot = path.join(TMP_ROOT, 'games-half');
  const halfTarget = path.join(halfRoot, '3.10.0.448891');
  await fsp.mkdir(halfTarget, { recursive: true });
  await fsp.writeFile(path.join(halfTarget, 'stale.dll'), 'stale');
  await throwsAsyncWithCode(
    () =>
      installer.installGame({
        zipPath,
        patchText,
        destination: halfTarget,
        versionsRoot: halfRoot,
        meta: { version: '3.10.0.448891' },
      }),
    'GAME_TARGET_CONFLICT',
    '目标目录有未完成数据时拒绝安装且不自动清理'
  );
  ok(fs.existsSync(path.join(halfTarget, 'stale.dll')), '半残留目录内容未被自动删除');

  // 暂存区被清理
  const leftovers = fs
    .readdirSync(versionsRoot)
    .filter((name) => name.startsWith(installer.STAGE_PREFIX));
  ok(leftovers.length === 0, `暂存区已清理（残留 ${leftovers.length} 个）`);

  // commit 回调被真正调用（模拟内核侧原子提交）
  const commitCalls = [];
  const customRoot = path.join(TMP_ROOT, 'games-commit');
  const commitTarget = path.join(customRoot, '3.9.0.1');
  const customResult = await installer.installGame({
    zipPath,
    patchText,
    destination: commitTarget,
    versionsRoot: customRoot,
    meta: { version: '3.9.0.1', patchMd5: 'b'.repeat(32) },
    commit: async (stage, target) => {
      commitCalls.push([stage, target]);
      await fsp.rename(stage, target);
    },
  });
  ok(customResult.status === 'installed', '注入 commit 回调后安装成功');
  ok(commitCalls.length === 1, 'commit 回调被调用一次');
  ok(
    commitCalls[0][0].includes(installer.STAGE_PREFIX),
    'commit 收到的是点开头的暂存目录'
  );
  ok(commitCalls[0][1] === commitTarget, 'commit 收到的是目标 games/<version> 路径');
  ok(
    fs.existsSync(path.join(commitTarget, 'patch.json')) &&
      fs.existsSync(path.join(commitTarget, '.mcdev-game.json')),
    '默认模式（commitHandlesMetadata=false）由 installer 自己写 patch.json 与元数据'
  );

  // 8.6 commitHandlesMetadata=true：元数据完全交给 commit（内核 download.commit 接管）
  {
    const kernelRoot = path.join(TMP_ROOT, 'games-kernel');
    const kernelTarget = path.join(kernelRoot, '3.8.0.5');
    const seenInStage = [];
    let kernelCommitCalled = 0;

    const kernelResult = await installer.installGame({
      zipPath,
      patchText,
      destination: kernelTarget,
      versionsRoot: kernelRoot,
      meta: {
        version: '3.8.0.5',
        patchMd5: 'c'.repeat(32),
        architecture: 'x86',
        channels: ['beta'],
        clientType: 'opengl',
      },
      commitHandlesMetadata: true,
      // 模拟内核 download.commit：自己写各两个文件，再同卷 rename 原子提交
      commit: async (stage, target) => {
        kernelCommitCalled += 1;
        seenInStage.push({
          hasPatch: fs.existsSync(path.join(stage, 'patch.json')),
          hasMarker: fs.existsSync(path.join(stage, '.mcdev-game.json')),
          hasExe: fs.existsSync(path.join(stage, 'Minecraft.Windows.exe')),
        });
        await fsp.writeFile(path.join(stage, 'patch.json'), patchText, 'utf8');
        await fsp.writeFile(
          path.join(stage, '.mcdev-game.json'),
          JSON.stringify({ version: '3.8.0.5', written_by: 'kernel' }),
          'utf8'
        );
        await fsp.rename(stage, target);
      },
    });

    ok(kernelCommitCalled === 1, 'commitHandlesMetadata=true 时 commit 回调被调用一次');
    ok(
      seenInStage.length === 1 && seenInStage[0].hasExe === true,
      'commit 收到的暂存目录里已有解压好的游戏文件'
    );
    ok(
      seenInStage.length === 1 && seenInStage[0].hasPatch === false,
      'commitHandlesMetadata=true 时 installer 没有写 patch.json'
    );
    ok(
      seenInStage.length === 1 && seenInStage[0].hasMarker === false,
      'commitHandlesMetadata=true 时 installer 没有写 .mcdev-game.json'
    );
    ok(kernelResult.status === 'installed', 'commitHandlesMetadata=true 时安装结果为 installed');
    // 元数据以 commit 写的为准，证明 installer 没有覆盖它
    const kernelMarker = JSON.parse(
      fs.readFileSync(path.join(kernelTarget, '.mcdev-game.json'), 'utf8')
    );
    ok(
      kernelMarker.written_by === 'kernel',
      `最终元数据来自 commit 写入（written_by=${kernelMarker.written_by}）`
    );
    // finally 里 rm(force:true) 对已被 rename 掉的 stage 是空操作，不应抛错
    const kernelLeftovers = fs.existsSync(kernelRoot)
      ? fs.readdirSync(kernelRoot).filter((name) => name.startsWith(installer.STAGE_PREFIX))
      : [];
    ok(
      kernelLeftovers.length === 0,
      `commit 自行改名后 finally 未报错且无暂存区残留（残留 ${kernelLeftovers.length} 个）`
    );
  }

  // 8.7 commitHandlesMetadata=true 且 commit 直接删掉暂存区（不做 rename）
  {
    const sweepRoot = path.join(TMP_ROOT, 'games-sweep');
    const sweepTarget = path.join(sweepRoot, '3.8.0.6');
    let sweptStage = null;

    const sweepResult = await installer.installGame({
      zipPath,
      patchText,
      destination: sweepTarget,
      versionsRoot: sweepRoot,
      meta: { version: '3.8.0.6' },
      commitHandlesMetadata: true,
      commit: async (stage, target) => {
        sweptStage = stage;
        // 模拟内核「自己搬走内容并清掉暂存区」：拷贝到目标后删除 stage
        await fsp.cp(stage, target, { recursive: true });
        await fsp.rm(stage, { recursive: true, force: true });
      },
    });

    ok(sweepResult.status === 'installed', 'commit 自行删除暂存区时安装仍成功');
    ok(sweptStage !== null && !fs.existsSync(sweptStage), 'commit 已删除暂存区');
    ok(fs.existsSync(path.join(sweepTarget, 'Minecraft.Windows.exe')), '目标目录内容完整');
    ok(
      !fs.existsSync(path.join(sweepTarget, '.mcdev-game.json')),
      '该模式下 installer 未补写元数据（元数据由 commit 全权负责）'
    );
    // 关键断言：stage 已不存在时 finally 的 rm 不应抛错（若抛错，installGame 会 reject）
    ok(true, 'finally 在暂存区已不存在时未抛错（installGame 正常 resolve）');
  }
}

/* ─────────────────────────── 测试 7：清单即白名单 ─────────────────────────── */

async function testAllowlist() {
  console.log('\n[7] 清单即白名单校验');

  // 7.1 清单外文件被删除
  const { buffer, files, buildDirName } = buildNormalGameZip();
  const zipPath = path.join(TMP_ROOT, 'game-allowlist.zip');
  await fsp.writeFile(zipPath, buffer);

  const rootDir = path.join(TMP_ROOT, 'allowlist-stage');
  await fsp.mkdir(rootDir, { recursive: true });
  await installer.extractGameZip(zipPath, rootDir, {});

  // 塞两个清单外的文件（模拟额外 DLL 被游戏加载的风险）
  await fsp.writeFile(path.join(rootDir, 'extra-hack.dll'), 'evil');
  await fsp.mkdir(path.join(rootDir, 'inject'), { recursive: true });
  await fsp.writeFile(path.join(rootDir, 'inject', 'patch2.dll'), 'evil');

  const md5Map = {};
  for (const [relative, data] of Object.entries(files)) md5Map[relative] = md5Of(data);
  const hashes = installer.parseGamePatch(JSON.stringify({ md5: md5Map }));

  const verified = await installer.verifyGameFiles(rootDir, hashes, {});
  ok(verified.fileCount === hashes.size, `清单内 ${verified.fileCount} 个文件全部校验通过`);
  ok(!fs.existsSync(path.join(rootDir, 'extra-hack.dll')), '清单外的 extra-hack.dll 已被删除');
  ok(!fs.existsSync(path.join(rootDir, 'inject', 'patch2.dll')), '清单外的嵌套 patch2.dll 已被删除');
  // 与参考实现一致：只删文件，空目录可能留下，不影响游戏加载
  const injectLeft = fs.existsSync(path.join(rootDir, 'inject'))
    ? fs.readdirSync(path.join(rootDir, 'inject'))
    : [];
  ok(injectLeft.length === 0, '清单外目录里的文件已清空（空目录允许残留）');
  const remaining = [];
  for (const file of listFilesSync(rootDir)) {
    const relative = path.relative(rootDir, file).split(path.sep).join('/');
    if (!hashes.has(relative) && !['patch.json', '.mcdev-game.json'].includes(relative)) {
      remaining.push(relative);
    }
  }
  ok(remaining.length === 0, `暂存区不再有清单外文件（剩余 ${remaining.join(', ') || '无'}）`);

  // 7.2 清单内文件 MD5 不符要报错
  const badRoot = path.join(TMP_ROOT, 'allowlist-bad');
  await fsp.mkdir(badRoot, { recursive: true });
  await installer.extractGameZip(zipPath, badRoot, {});
  // 篡改主程序内容但保持清单不变
  await fsp.writeFile(path.join(badRoot, 'Minecraft.Windows.exe'), 'TAMPERED PAYLOAD');
  await throwsAsyncWithCode(
    () => installer.verifyGameFiles(badRoot, hashes, {}),
    'GAME_VERIFY_FAILED',
    '清单内文件被篡改时报校验失败'
  );

  // 7.3 清单内文件缺失要报错
  const missingRoot = path.join(TMP_ROOT, 'allowlist-missing');
  await fsp.mkdir(missingRoot, { recursive: true });
  await installer.extractGameZip(zipPath, missingRoot, {});
  await fsp.rm(path.join(missingRoot, 'Windows', 'AppxManifest.xml'), { force: true });
  const missingError = await throwsAsyncWithCode(
    () => installer.verifyGameFiles(missingRoot, hashes, {}),
    'GAME_VERIFY_FAILED',
    '清单内文件缺失时报校验失败'
  );
  ok(
    missingError !== null && missingError.message.includes('AppxManifest.xml'),
    '缺失错误文案带出具体相对路径'
  );

  // 7.4 校验失败时 installGame 会删掉 zip 缓存并提示要重下
  // 构造一份「内容被篡改但清单不变」的包：清单里记的是原主程序 MD5
  const cacheRoot = path.join(TMP_ROOT, 'games-cache');
  const cacheZip = path.join(TMP_ROOT, 'game-cache.zip');
  const tamperedFiles = {
    ...files,
    'Minecraft.Windows.exe': Buffer.from('MZ TAMPERED PAYLOAD injected by attacker', 'utf8'),
  };
  const tamperedEntries = [
    { name: `${buildDirName}/`, directory: true },
    ...Object.entries(tamperedFiles).map(([relative, data]) => ({
      name: `${buildDirName}/${relative}`,
      data,
    })),
  ];
  await fsp.writeFile(cacheZip, buildZip(tamperedEntries));
  const cacheError = await throwsAsyncWithCode(
    () =>
      installer.installGame({
        zipPath: cacheZip,
        patchText: JSON.stringify({ md5: md5Map }),
        destination: path.join(cacheRoot, '3.10.0.448891'),
        versionsRoot: cacheRoot,
        meta: { version: '3.10.0.448891' },
      }),
    'GAME_VERIFY_FAILED',
    '篡改包在安装流程里被 MD5 校验拦下'
  );
  ok(cacheError !== null && /重试将重新下载/.test(cacheError.message),
    '校验失败文案提示「重试将重新下载」');
  ok(!fs.existsSync(cacheZip), '校验失败后 zip 缓存已删除');
  const cacheLeftover = fs.existsSync(cacheRoot) ? fs.readdirSync(cacheRoot) : [];
  ok(!cacheLeftover.includes('3.10.0.448891'), '校验失败后目标目录未被创建');
  ok(
    cacheLeftover.filter((name) => name.startsWith(installer.STAGE_PREFIX)).length === 0,
    '校验失败后暂存区已回滚'
  );
}

/* ─────────────────────────── 测试 8：mcs 纯函数 ─────────────────────────── */

function testMcsPureFunctions() {
  console.log('\n[8] mcs.js 清单解析与 CDN 签名');

  // 8.1 CDN 签名：与参考实现逐位对齐
  const patchUrl = 'https://x19.gdl.netease.com/pc/3.10.0.448891/patch.json';
  const fixedNow = 1700000000000; // 固定时间，保证断言可复现
  const signed = mcs.signMcsDownload(patchUrl, fixedNow);
  const expires = Math.floor((fixedNow + 12 * 3600 * 1000) / 1000).toString(16);
  const expectedHash = crypto
    .createHash('md5')
    .update(`l6FL78MtyLSyvkBRjo3b8kBHM/pc/3.10.0.448891/patch.json${expires}`, 'utf8')
    .digest('hex');
  const signedUrl = new URL(signed);
  ok(signedUrl.searchParams.get('key1') === expectedHash, 'patch.json 的 key1 = md5(key+path+expires)');
  ok(signedUrl.searchParams.get('key2') === expires, 'key2 是 16 进制过期时间戳');
  ok(signedUrl.searchParams.get('key2') === expires, `expires 十六进制为 ${expires}`);

  // 未知 host 原样返回
  const unknown = 'https://example.com/a/patch.json';
  ok(mcs.signMcsDownload(unknown, fixedNow) === unknown, '未知 host 原样返回');

  // 原 query 追加在后
  const withQuery = mcs.signMcsDownload('https://g79.gdl.netease.com/a/patch.json?token=abc', fixedNow);
  ok(withQuery.includes('key1=') && withQuery.includes('&token=abc'), '原 query 拼在签名参数之后');

  // 8.2 zip 地址推导
  ok(
    mcs.deriveZipUrl(patchUrl) === 'https://x19.gdl.netease.com/pc/3.10.0.448891.zip',
    `zip 由 patch 推导：${mcs.deriveZipUrl(patchUrl)}`
  );

  // 8.3 版本比较
  ok(mcs.compareGameVersions('3.10.0.1', '3.9.9.9') > 0, '版本号按分段数值比较（3.10 > 3.9）');
  ok(mcs.compareGameVersions('3.10', '3.10.0') === 0, '长度不同的小版本号视为相等');

  // 8.4 清单解析
  const catalog = {
    entities: {
      '3.10.0.448891': {
        url: 'https://x19.gdl.netease.com/pc/3.10.0.448891_x64/patch.json',
        md5: 'ABCDEF0123456789ABCDEF0123456789',
        size: 1500000000,
      },
      '3.9.0.313229': {
        url: 'https://x19.gdl.netease.com/pc/3.9.0.313229/patch.json',
        md5: '0123456789abcdef0123456789abcdef',
        size: 0,
      },
      '3.8.0.1': { url: 'https://x19.gdl.netease.com/pc/3.8.0.1/patch.json', md5: 'bad-md5' },
      '3.7.0.1': { url: 'http://x19.gdl.netease.com/pc/3.7.0.1/patch.json', md5: 'a'.repeat(32) },
      '3.6.0.1': { url: 'https://x19.gdl.netease.com/pc/3.6.0.1/other.json', md5: 'b'.repeat(32) },
      '3.5.0.1': { url: 'https://user:pw@x19.gdl.netease.com/pc/3.5.0.1/patch.json', md5: 'c'.repeat(32) },
      '3.4.0.1': { url: 'not-a-url', md5: 'd'.repeat(32) },
      PCLauncher_x64: { url: 'https://x19.gdl.netease.com/launcher/patch.json', md5: 'e'.repeat(32) },
      stable_x64: '3.10.0.448891',
      stable: '3.9.0.313229',
    },
    stable_x64: '3.10.0.448891',
  };
  const parsed = mcs.parseCatalog(catalog);
  // 契约 3.5 的校验规则是 http(s)，所以 http:// 条目合法，只有 4 个条目真正非法：
  // 坏 md5 / 路径不以 patch.json 结尾 / 带 userInfo / 不是 URL。PCLauncher_x64 别名不计入 skipped。
  ok(parsed.packages.length === 3, `保留 3 个合法版本（实际 ${parsed.packages.length}）`);
  ok(parsed.skipped === 4, `非法条目计入 skipped=4（实际 ${parsed.skipped}）`);
  ok(
    parsed.packages.some((pkg) => pkg.version === '3.7.0.1' && pkg.patchUrl.startsWith('http://')),
    'http:// 条目被接受（契约 3.5 允许 http(s)）'
  );
  ok(parsed.stableVersion === '3.10.0.448891', 'stable 指针来自 stable_x64');
  ok(
    parsed.packages[0].version === '3.10.0.448891' && parsed.packages[1].version === '3.9.0.313229',
    '版本按降序排列'
  );
  ok(parsed.packages[0].architecture === 'x64', '路径含 Win64 → x64');
  ok(parsed.packages[0].clientType === 'opengl', '路径无 haldra 字样 → opengl');
  ok(parsed.packages[0].channels.join(',') === 'stable', '渠道指针命中 stable_x64 → ["stable"]');
  ok(parsed.packages[0].patchMd5 === 'abcdef0123456789abcdef0123456789', 'MD5 已小写化');
  ok(
    parsed.packages[0].zipUrl === 'https://x19.gdl.netease.com/pc/3.10.0.448891_x64.zip',
    'zipUrl 由 patchUrl 推导'
  );
  ok(parsed.packages[0].size === 1500000000, 'size 透传官方清单值');

  // haldra 判定
  const haldraCatalog = {
    entities: {
      '3.10.0.1': {
        url: 'https://x19.gdl.netease.com/pc/3.10.0.1_haldra_x64/patch.json',
        md5: 'a'.repeat(32),
      },
      '3.10.0.2': {
        url: 'https://x19.gdl.netease.com/pc/3.10.0.2_x64/patch.json',
        md5: 'b'.repeat(32),
      },
    },
    stable_haldra_x64: '3.10.0.1',
    stable_x64: '3.10.0.2',
  };
  const haldraParsed = mcs.parseCatalog(haldraCatalog);
  const byVersion = new Map(haldraParsed.packages.map((pkg) => [pkg.version, pkg]));
  ok(byVersion.get('3.10.0.1').clientType === 'haldra', '路径含 haldra → clientType haldra');
  ok(
    byVersion.get('3.10.0.1').channels.includes('stable'),
    'haldra_x64 指针能让版本获得 stable 渠道'
  );
  ok(byVersion.get('3.10.0.2').clientType === 'opengl', '普通 x64 包为 opengl');

  // 空清单必须报错
  let catalogError = null;
  try {
    mcs.parseCatalog({ entities: {} });
  } catch (error) {
    catalogError = error;
  }
  ok(
    catalogError !== null && catalogError.code === 'MCS_INVALID_CATALOG',
    '无有效版本的清单抛 MCS_INVALID_CATALOG'
  );

  // 8.5 未登录 fail fast
  const client = new mcs.McsClient();
  let notLoggedIn = null;
  return client
    .request('/interconn/web/pack-setting/get-for-mcstudio', { setting_name: 'x' })
    .catch((error) => {
      notLoggedIn = error;
    })
    .then(() => {
      ok(
        notLoggedIn !== null && notLoggedIn.code === 'MCS_NOT_LOGGED_IN',
        '未登录请求游戏服务时抛 MCS_NOT_LOGGED_IN'
      );
    });
}

/* ─────────────────────────── 测试 9：downloader 续传 ─────────────────────────── */

function startTestServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: server.address().port });
    });
  });
}

async function testDownloader() {
  console.log('\n[9] downloader.js 续传与校验');

  const payload = crypto.randomBytes(200 * 1024);
  const payloadMd5 = md5Of(payload);
  const requests = [];
  let mode = 'range';

  const { server, port } = await startTestServer((request, response) => {
    requests.push({ url: request.url, range: request.headers.range, acceptEncoding: request.headers['accept-encoding'] });
    const range = request.headers.range;

    if (mode === 'ignore-range' && range) {
      // 模拟服务器忽略 Range：返回 200 + 全量
      response.writeHead(200, { 'content-length': payload.length });
      response.end(payload);
      return;
    }
    if (mode === 'bad-range' && range) {
      // 模拟错误的续传范围
      response.writeHead(206, {
        'content-length': 1024,
        'content-range': `bytes 0-1023/${payload.length}`,
      });
      response.end(payload.subarray(0, 1024));
      return;
    }
    if (mode === 'complete' && range) {
      // 模拟 .part 已经完整：416
      response.writeHead(416, { 'content-range': `bytes */${payload.length}` });
      response.end();
      return;
    }
    if (mode === 'hang') {
      // 模拟服务器建立连接后永不回响应头（DNS/建连后续的等头挂起）
      // 不写任何数据，测试取消必须能中断这段未决等待
      return;
    }

    const start = range ? Number.parseInt(/bytes=(\d+)-/.exec(range)[1], 10) : 0;
    const body = payload.subarray(start);
    if (range) {
      response.writeHead(206, {
        'content-length': body.length,
        'content-range': `bytes ${start}-${payload.length - 1}/${payload.length}`,
      });
    } else {
      response.writeHead(200, { 'content-length': body.length });
    }
    response.end(body);
  });

  const downloads = path.join(TMP_ROOT, 'downloads');
  await fsp.mkdir(downloads, { recursive: true });

  try {
    // 9.1 正常下载 + 摘要校验
    const target = path.join(downloads, 'plain.bin');
    const events = [];
    await downloader.downloadManaged(null, `http://127.0.0.1:${port}/plain.bin`, target, {
      expectedMd5: payloadMd5,
      version: '3.10.0.448891',
      onProgress: (event) => events.push(event),
    });
    ok(fs.existsSync(target), '正常下载生成目标文件');
    ok(md5Of(fs.readFileSync(target)) === payloadMd5, '下载内容与源一致');
    ok(!fs.existsSync(`${target}.part`), '.part 已改名，无残留');
    ok(
      requests.every((item) => item.acceptEncoding === 'identity'),
      '所有请求都带 Accept-Encoding: identity'
    );
    ok(events.every((e) => 'fraction' in e && 'stage' in e), '进度事件含 stage/fraction 字段');
    ok(
      requests.some((item) => item.range === undefined),
      '首次下载不带 Range'
    );

    // 9.2 续传：先写半截 .part，再下
    const resumeTarget = path.join(downloads, 'resume.bin');
    await fsp.writeFile(`${resumeTarget}.part`, payload.subarray(0, 80 * 1024));
    requests.length = 0;
    mode = 'range';
    await downloader.downloadManaged(null, `http://127.0.0.1:${port}/resume.bin`, resumeTarget, {
      expectedMd5: payloadMd5,
    });
    ok(fs.existsSync(resumeTarget), '续传下载完成');
    ok(md5Of(fs.readFileSync(resumeTarget)) === payloadMd5, '续传内容完整');
    ok(
      requests.some((item) => item.range === `bytes=${80 * 1024}-`),
      '带出正确 Range 起点'
    );

    // 9.3 服务器忽略 Range（200）→ offset 归零重下
    const ignoreTarget = path.join(downloads, 'ignore.bin');
    await fsp.writeFile(`${ignoreTarget}.part`, Buffer.from('garbage-prefix'));
    mode = 'ignore-range';
    await downloader.downloadManaged(null, `http://127.0.0.1:${port}/ignore.bin`, ignoreTarget, {
      expectedMd5: payloadMd5,
    });
    ok(md5Of(fs.readFileSync(ignoreTarget)) === payloadMd5, '服务器忽略 Range 时从头下并覆盖 .part');

    // 9.4 错误的 206 范围 → 抛专项错误
    const badTarget = path.join(downloads, 'bad.bin');
    await fsp.writeFile(`${badTarget}.part`, payload.subarray(0, 4096));
    mode = 'bad-range';
    let rangeError = null;
    try {
      await downloader.downloadManaged(null, `http://127.0.0.1:${port}/bad.bin`, badTarget, {
        expectedMd5: payloadMd5,
      });
    } catch (error) {
      rangeError = error;
    }
    ok(
      rangeError !== null && rangeError.code === 'DOWNLOAD_RANGE_MISMATCH',
      '错误的续传范围抛 DOWNLOAD_RANGE_MISMATCH'
    );
    ok(
      rangeError !== null && rangeError.message === '下载服务器返回了错误的续传范围。',
      '续传范围错误文案与契约一致'
    );

    // 9.5 416 且 .part 摘要正确 → 直接改名完成
    const completeTarget = path.join(downloads, 'complete.bin');
    await fsp.writeFile(`${completeTarget}.part`, payload);
    mode = 'complete';
    await downloader.downloadManaged(null, `http://127.0.0.1:${port}/complete.bin`, completeTarget, {
      expectedMd5: payloadMd5,
    });
    ok(md5Of(fs.readFileSync(completeTarget)) === payloadMd5, '416 + 摘要正确 → 直接完成');

    // 9.6 摘要不符 → 删 .part 且重试两次后失败
    const wrongTarget = path.join(downloads, 'wrong.bin');
    mode = 'range';
    let digestError = null;
    try {
      await downloader.downloadManaged(null, `http://127.0.0.1:${port}/wrong.bin`, wrongTarget, {
        expectedMd5: 'f'.repeat(32),
      });
    } catch (error) {
      digestError = error;
    }
    ok(
      digestError !== null && digestError.code === 'DOWNLOAD_DIGEST_MISMATCH',
      '摘要不符抛 DOWNLOAD_DIGEST_MISMATCH'
    );
    ok(!fs.existsSync(wrongTarget), '摘要不符时不产出目标文件');
    ok(!fs.existsSync(`${wrongTarget}.part`), '摘要不符时删掉 .part');

    // 9.7 取消 → DownloadCancelledError
    const cancelTarget = path.join(downloads, 'cancel.bin');
    const control = new downloader.DownloadControl();
    control.cancel();
    let cancelError = null;
    try {
      await downloader.downloadManaged(null, `http://127.0.0.1:${port}/cancel.bin`, cancelTarget, {
        control,
      });
    } catch (error) {
      cancelError = error;
    }
    ok(
      cancelError !== null &&
        cancelError instanceof downloader.DownloadCancelledError &&
        cancelError.code === 'DOWNLOAD_CANCELLED',
      '取消时抛 DownloadCancelledError（code=DOWNLOAD_CANCELLED）'
    );

    // 9.7b 建连/等响应头阶段取消：连接建立但服务器永不回响应头，
    // 中途点取消必须立刻中断，而不是永久挂起（曾实测卡死且取消无效）
    const hangTarget = path.join(downloads, 'hang.bin');
    const hangControl = new downloader.DownloadControl();
    let hangError = null;
    let hangSettledAt = 0;
    mode = 'hang';
    const hangStart = Date.now();
    try {
      const hangPromise = downloader.downloadManaged(
        null,
        `http://127.0.0.1:${port}/hang.bin`,
        hangTarget,
        { control: hangControl }
      );
      // 等 80ms 确保请求已发出并进入等待响应头的未决阶段
      await new Promise((resolve) => setTimeout(resolve, 80));
      hangControl.cancel();
      await hangPromise;
    } catch (error) {
      hangError = error;
    } finally {
      hangSettledAt = Date.now() - hangStart;
    }
    ok(
      hangError !== null &&
        hangError instanceof downloader.DownloadCancelledError &&
        hangError.code === 'DOWNLOAD_CANCELLED',
      '等响应头阶段取消立即抛 DownloadCancelledError'
    );
    ok(hangSettledAt < 3000, `取消在 3 秒内生效（实际 ${hangSettledAt}ms），不会永久挂起`);
    mode = 'range';

    // 9.8 无摘要时的已有文件复用：可读即复用，坏文件应删掉重下
    const reuseTarget = path.join(downloads, 'reuse.bin');
    await fsp.writeFile(reuseTarget, payload);
    requests.length = 0;
    await downloader.downloadManaged(null, `http://127.0.0.1:${port}/reuse.bin`, reuseTarget, {});
    ok(requests.length === 0, '可读的已有缓存被直接复用（不发请求）');
    ok(
      !fs.existsSync(`${reuseTarget}.part`),
      '复用路径不残留 .part'
    );

    const truncatedTarget = path.join(downloads, 'truncated.bin');
    await fsp.writeFile(truncatedTarget, Buffer.alloc(0));
    requests.length = 0;
    await downloader.downloadManaged(null, `http://127.0.0.1:${port}/truncated.bin`, truncatedTarget, {});
    ok(requests.length > 0, '0 字节缓存不被复用，重新下载');
    ok(fs.statSync(truncatedTarget).size === payload.length, '重新下载后大小正确');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

/* ─────────────────────────── 主流程 ─────────────────────────── */

async function main() {
  console.log('MCDevStudio 下载链路自测');
  console.log(`临时目录：${TMP_ROOT}`);
  await fsp.mkdir(TMP_ROOT, { recursive: true });

  try {
    // 模块可 require 自检
    console.log('\n[0] 模块加载');
    ok(typeof installer.installGame === 'function', 'require src/main/download/installer.js 正常');
    ok(typeof mcs.McsClient === 'function', 'require src/main/download/mcs.js 正常');
    ok(typeof downloader.downloadManaged === 'function', 'require src/main/download/downloader.js 正常');

    await testZipBuilder();
    await testSafeArchivePath();
    await testMaliciousZip();
    await testParseGamePatch();
    await testCropSourceRoot();
    await testEndToEndInstall();
    await testAllowlist();
    await testMcsPureFunctions();
    await testDownloader();
  } finally {
    await fsp.rm(TMP_ROOT, { recursive: true, force: true });
  }

  console.log(`\n${'─'.repeat(60)}`);
  console.log(`通过 ${passed} 项，失败 ${failures.length} 项`);
  if (failures.length > 0) {
    console.log('\n失败清单：');
    for (const item of failures) console.log(`  - ${item}`);
    process.exit(1);
  }
  console.log('全部通过');
  process.exit(0);
}

main().catch((error) => {
  console.error('\n测试脚本自身崩溃：', error);
  process.exit(1);
});
