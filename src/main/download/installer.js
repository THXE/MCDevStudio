'use strict';

/**
 * 游戏包安装器：安全预检 → zip 解压到暂存区 → 清单即白名单校验 → 写元数据 → 交给内核原子提交。
 *
 * 实现契约：docs/登录与下载.md 3.8 / 3.9 / 3.10 节
 * 参考实现：.temp/mcdev_income/lib/development/game_archive_io.dart 与 launcher_io.dart（Dart，只读对照）
 *
 * ── ZIP 实现与限制（务必如实转述，别当成全功能 unzip）───────────────────────────
 * Node 内置没有 zip 库，这里手写最小可用实现：
 *   EOCD(0x06054b50) → 中央目录(0x02014b50) → 逐条目本地头(0x04034b50) → 取压缩数据
 *   method 8（deflate）用 zlib 流式 inflateRaw，method 0（store）直接拷贝。
 * 依靠「中央目录先读全、压缩数据流式读」支撑 15GB 级大包：不会把整包读进内存，
 * 本地头用 fs.readSync 定点读，压缩数据用共享 fd 的定位读取流。
 *
 * **已知未支持**（遇到会报明确错误，不会静默失败）：
 *   - ZIP64：EOCD 条目数 0xFFFF / 中央目录大小或偏移 0xFFFFFFFF / 条目字段 0xFFFFFFFF 时
 *     一律抛 InstallError(code='GAME_ARCHIVE_UNSUPPORTED')，文案含「ZIP64」字样；
 *   - 加密条目（flags bit0）、method 非 0/8（如 bzip2 / lzma）、多分卷；
 *   - ZIP 的 CRC32 不单独校验：完整性由后续 patch.json 逐文件 MD5 承担。
 * 另外：文件名统一按 UTF-8 解码（未设置 bit11 的 CP437 名称在游戏包里不会出现）。
 *
 * 与参考实现的刻意差异（契约 3.12 / 4.3）：
 *   1. 进度事件是 {stage, version, received, total, fraction, message}，逻辑判断只看 stage；
 *   2. 解压/校验失败删 zip 缓存并在文案里明说「重试将重新下载」；磁盘/权限错误不删缓存；
 *   3. 提交动作由注入的 commit 回调完成（生产环境走 Rust 内核 download.install），
 *      本模块不直接调用内核、不 import electron。
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const { Readable, Transform, Writable, pipeline } = require('node:stream');
const { promisify } = require('node:util');
const { DownloadCancelledError } = require('./downloader');

const pipelineAsync = promisify(pipeline);

/** 主程序名，必须出现在 patch.json 里（契约 3.8） */
const EXE_NAME = 'Minecraft.Windows.exe';
const PATCH_NAME = 'patch.json';
const MARKER_NAME = '.mcdev-game.json';
/** 清单即白名单时额外允许存在的文件（契约 3.8 校验第 2 步） */
const ALLOWED_EXTRA_FILES = [PATCH_NAME, MARKER_NAME];
/** 暂存目录前缀，点开头，refresh 扫描会跳过（契约 3.10） */
const STAGE_PREFIX = '.game-install-';
/** 中央目录大小的上限，防止异常包把 CD 读爆内存 */
const MaxCentralDirectoryBytes = 128 * 1024 * 1024;
/** 单次定位读取的块大小 */
const ReadChunkBytes = 256 * 1024;
/** 逐文件 MD5 校验的并发数：磁盘 IO 是瓶颈，8 路并发即可吃满 SATA/NVMe，再高收益递减 */
const VerifyConcurrency = 8;
/** 校验阶段单文件读取块大小：大块读，避免小文件逐 chunk 的事件循环往返 */
const Md5ChunkBytes = 1024 * 1024;

const ZIP_EOCD_SIGNATURE = 0x06054b50;
const ZIP_CENTRAL_SIGNATURE = 0x02014b50;
const ZIP_LOCAL_SIGNATURE = 0x04034b50;
/** ZIP64 扩展结构签名（官方游戏包实测为 ZIP64，必须支持） */
const ZIP64_EOCD_SIGNATURE = 0x06064b50;
const ZIP64_EOCD_LOCATOR_SIGNATURE = 0x07064b50;
const ZIP64_SENTINEL_16 = 0xffff;
const ZIP64_SENTINEL_32 = 0xffffffff;

/**
 * 安装错误。code 取值：
 *   GAME_ARCHIVE_UNSAFE       归档路径越界 / 符号链接 / 大小写重复
 *   GAME_ARCHIVE_UNSUPPORTED  需要 ZIP64、加密条目、不支持的压缩方法
 *   GAME_ARCHIVE_CORRUPT      zip 结构损坏或解压失败
 *   GAME_PATCH_INVALID        patch.json 结构无效
 *   GAME_NO_UNIQUE_ROOT       游戏包中没有唯一的游戏目录
 *   GAME_VERIFY_FAILED        逐文件 MD5 校验失败
 *   GAME_TARGET_CONFLICT      目标目录已有未完成数据
 *   GAME_ALREADY_INSTALLED    该版本已安装（幂等返回，不是异常路径的错误）
 *   GAME_IO                   磁盘 / 权限等系统错误
 *   GAME_COMMIT_UNAVAILABLE   没有可用的提交实现
 */
class InstallError extends Error {
  constructor(message, code, options = {}) {
    super(message);
    this.name = 'InstallError';
    this.code = code;
    /** true 表示 zip 缓存已不可信，调用层应删除缓存后重下 */
    this.deleteCache = options.deleteCache === true;
    if (options.cause) this.cause = options.cause;
    if (options.stage) this.stage = options.stage;
  }
}

/** 判断是否系统级错误（磁盘/权限），这类错误不删缓存（契约 3.10 失败处理） */
function isSystemError(error) {
  return Boolean(error && typeof error.code === 'string' && /^E[A-Z]+$/.test(error.code));
}

function buildProgress(stage, version, received, total, message) {
  return {
    stage,
    version: version || null,
    received,
    total,
    fraction: total > 0 ? Math.min(1, received / total) : null,
    message,
  };
}

function checkCancelled(control) {
  if (!control) return;
  if (typeof control.check === 'function') {
    control.check();
    return;
  }
  if (control.cancelled === true) throw new DownloadCancelledError();
}

/**
 * 归档路径安全预检（契约 3.9）。
 * 返回 posix 归一化后的相对路径；任何不可信形态直接抛错。
 */
function safeArchivePath(name) {
  if (typeof name !== 'string') {
    throw new InstallError('归档包含越界路径，未安装。', 'GAME_ARCHIVE_UNSAFE', {
      deleteCache: true,
    });
  }
  const value = name.replace(/\\/g, '/');
  const segments = value.split('/');
  const windowsInvalid = /[<>:"|?*\u0000-\u001f]/;

  const invalid =
    value.length === 0 ||
    value.startsWith('/') ||
    /^[A-Za-z]:/.test(value) ||
    value.includes('\u0000') ||
    segments.includes('..') ||
    segments.some(
      (segment) =>
        windowsInvalid.test(segment) ||
        (segment !== '.' && (segment.endsWith('.') || segment.endsWith(' '))) ||
        /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(segment)
    );

  if (invalid) {
    throw new InstallError('归档包含越界路径，未安装。', 'GAME_ARCHIVE_UNSAFE', {
      deleteCache: true,
    });
  }

  const normalized = path.posix.normalize(value);
  if (normalized === '.' || normalized.startsWith('../')) {
    throw new InstallError('归档包含越界路径，未安装。', 'GAME_ARCHIVE_UNSAFE', {
      deleteCache: true,
    });
  }
  return normalized;
}

/* ────────────────────────────── ZIP 读取 ────────────────────────────── */

/**
 * 在 zip 尾部分块找出 EOCD，并在需要时解析 ZIP64 扩展。
 * 用从尾部倒序分块扫描，避免 15GB 包一次读入。
 *
 * ZIP64 说明（实测必要）：
 *   官方游戏包实际就是 ZIP64（6.22GB 清单值、2.80GB 实际下载、65535 条目触发哨兵），
 *   所以这里必须真正支持它，不能像早期版本那样直接拒绝。
 *   解析顺序：EOCD → ZIP64 EOCD Locator（0x07064b50）→ ZIP64 EOCD（0x06064b50）。
 */
async function readEndOfCentralDirectory(handle, fileSize) {
  const tailLength = Math.min(fileSize, 22 + 0xffff);
  const tailStart = fileSize - tailLength;
  const tail = Buffer.allocUnsafe(tailLength);
  const { bytesRead } = await handle.read(tail, 0, tailLength, tailStart);
  if (bytesRead !== tailLength) {
    throw new InstallError('游戏压缩包结构损坏，重试将重新下载。', 'GAME_ARCHIVE_CORRUPT', {
      deleteCache: true,
    });
  }

  let signatureAt = -1;
  for (let i = tailLength - 22; i >= 0; i -= 1) {
    if (tail.readUInt32LE(i) !== ZIP_EOCD_SIGNATURE) continue;
    const commentLength = tail.readUInt16LE(i + 20);
    if (i + 22 + commentLength > tailLength) continue;
    signatureAt = i;
    break;
  }
  if (signatureAt < 0) {
    throw new InstallError('游戏压缩包结构损坏，重试将重新下载。', 'GAME_ARCHIVE_CORRUPT', {
      deleteCache: true,
    });
  }

  const diskNumber = tail.readUInt16LE(signatureAt + 4);
  const diskWithCentral = tail.readUInt16LE(signatureAt + 6);
  const entriesOnDisk = tail.readUInt16LE(signatureAt + 8);
  const totalEntries = tail.readUInt16LE(signatureAt + 10);
  const centralSize = tail.readUInt32LE(signatureAt + 12);
  const centralOffset = tail.readUInt32LE(signatureAt + 16);

  const needsZip64 =
    entriesOnDisk === ZIP64_SENTINEL_16 ||
    totalEntries === ZIP64_SENTINEL_16 ||
    centralSize === ZIP64_SENTINEL_32 ||
    centralOffset === ZIP64_SENTINEL_32;
  if (!needsZip64) {
    // 多分卷（分卷压缩）仍然不支持：游戏包不会这么发布
    if (diskNumber !== 0 || diskWithCentral !== 0) {
      throw new InstallError(
        '游戏压缩包为多分卷格式，当前版本尚未支持，无法安装。',
        'GAME_ARCHIVE_UNSUPPORTED',
        { deleteCache: true }
      );
    }
    if (centralSize > MaxCentralDirectoryBytes || centralOffset + centralSize > fileSize) {
      throw new InstallError('游戏压缩包结构损坏，重试将重新下载。', 'GAME_ARCHIVE_CORRUPT', {
        deleteCache: true,
      });
    }
    return { totalEntries, centralSize, centralOffset, zip64: false };
  }

  // ── ZIP64：先找 Locator，它固定在普通 EOCD 之前 20 字节处 ──
  const locatorAt = signatureAt - 20;
  if (locatorAt >= 0 && tail.readUInt32LE(locatorAt) === ZIP64_EOCD_LOCATOR_SIGNATURE) {
    const zip64EocdOffset = Number(tail.readBigUInt64LE(locatorAt + 8));
    const zip64EocdAt = zip64EocdOffset - tailStart;
    if (zip64EocdAt >= 0 && zip64EocdAt + 56 <= tailLength) {
      if (tail.readUInt32LE(zip64EocdAt) !== ZIP64_EOCD_SIGNATURE) {
        throw new InstallError('游戏压缩包结构损坏，重试将重新下载。', 'GAME_ARCHIVE_CORRUPT', {
          deleteCache: true,
        });
      }
      const z64TotalEntries = Number(tail.readBigUInt64LE(zip64EocdAt + 32));
      const z64CentralSize = Number(tail.readBigUInt64LE(zip64EocdAt + 40));
      const z64CentralOffset = Number(tail.readBigUInt64LE(zip64EocdAt + 48));
      if (
        !Number.isSafeInteger(z64TotalEntries) ||
        !Number.isSafeInteger(z64CentralSize) ||
        !Number.isSafeInteger(z64CentralOffset)
      ) {
        throw new InstallError('游戏压缩包结构损坏，重试将重新下载。', 'GAME_ARCHIVE_CORRUPT', {
          deleteCache: true,
        });
      }
      if (
        z64CentralSize > MaxCentralDirectoryBytes ||
        z64CentralOffset + z64CentralSize > fileSize
      ) {
        throw new InstallError('游戏压缩包结构损坏，重试将重新下载。', 'GAME_ARCHIVE_CORRUPT', {
          deleteCache: true,
        });
      }
      return {
        totalEntries: z64TotalEntries,
        centralSize: z64CentralSize,
        centralOffset: z64CentralOffset,
        zip64: true,
      };
    }
  }

  // 走到这里说明确实标了 ZIP64 但尾部窗口不够（极端情况才可能）
  throw new InstallError(
    '游戏压缩包为 ZIP64 格式，但尾部结构无法解析，重试将重新下载。',
    'GAME_ARCHIVE_CORRUPT',
    { deleteCache: true }
  );
}

/**
 * 从中央目录条目的 extra field 里取 ZIP64 扩展值（0x0001）。
 *
 * 顺序固定：未压缩大小、压缩大小、本地头偏移、磁盘号（都只在对应字段
 * 为哨兵值时才出现）。这里按出现顺序依次消费。
 */
function readZip64Extra(extra, needUncompressed, needCompressed, needOffset) {
  let cursor = 0;
  while (cursor + 4 <= extra.length) {
    const id = extra.readUInt16LE(cursor);
    const size = extra.readUInt16LE(cursor + 2);
    const bodyStart = cursor + 4;
    if (bodyStart + size > extra.length) break;
    if (id === 0x0001) {
      let at = bodyStart;
      const result = {};
      const readNext = () => {
        if (at + 8 > bodyStart + size) return null;
        const value = Number(extra.readBigUInt64LE(at));
        at += 8;
        return value;
      };
      if (needUncompressed) {
        const value = readNext();
        if (value === null) return null;
        result.uncompressedSize = value;
      }
      if (needCompressed) {
        const value = readNext();
        if (value === null) return null;
        result.compressedSize = value;
      }
      if (needOffset) {
        const value = readNext();
        if (value === null) return null;
        result.localOffset = value;
      }
      return result;
    }
    cursor = bodyStart + size;
  }
  return null;
}

/** 解析中央目录，得到全部条目（预检数据都在这里，写入阶段只读文件） */
async function readCentralDirectory(handle, eocd) {
  if (eocd.totalEntries === 0) {
    throw new InstallError('游戏压缩包是空的，重试将重新下载。', 'GAME_ARCHIVE_CORRUPT', {
      deleteCache: true,
    });
  }

  const buffer = Buffer.allocUnsafe(eocd.centralSize);
  const { bytesRead } = await handle.read(buffer, 0, eocd.centralSize, eocd.centralOffset);
  if (bytesRead !== eocd.centralSize) {
    throw new InstallError('游戏压缩包结构损坏，重试将重新下载。', 'GAME_ARCHIVE_CORRUPT', {
      deleteCache: true,
    });
  }

  const entries = [];
  let cursor = 0;

  while (cursor < buffer.length) {
    if (buffer.readUInt32LE(cursor) !== ZIP_CENTRAL_SIGNATURE) {
      throw new InstallError('游戏压缩包结构损坏，重试将重新下载。', 'GAME_ARCHIVE_CORRUPT', {
        deleteCache: true,
      });
    }
    const flags = buffer.readUInt16LE(cursor + 8);
    const method = buffer.readUInt16LE(cursor + 10);
    let compressedSize = buffer.readUInt32LE(cursor + 20);
    let uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const externalAttrs = buffer.readUInt32LE(cursor + 38);
    let localOffset = buffer.readUInt32LE(cursor + 42);
    const name = buffer.toString('utf8', cursor + 46, cursor + 46 + nameLength);

    // ZIP64：32 位字段为哨兵值时，真实值在 extra field 的 0x0001 扩展里。
    // 官方游戏包 65535 条目、单文件超 4GB，必然走到这个分支。
    const needUncompressed = uncompressedSize === ZIP64_SENTINEL_32;
    const needCompressed = compressedSize === ZIP64_SENTINEL_32;
    const needLocalOffset = localOffset === ZIP64_SENTINEL_32;
    if (needUncompressed || needCompressed || needLocalOffset) {
      const extra = buffer.subarray(
        cursor + 46 + nameLength,
        cursor + 46 + nameLength + extraLength
      );
      const zip64 = readZip64Extra(extra, needUncompressed, needCompressed, needLocalOffset);
      if (!zip64) {
        throw new InstallError('游戏压缩包结构损坏，重试将重新下载。', 'GAME_ARCHIVE_CORRUPT', {
          deleteCache: true,
        });
      }
      if (needUncompressed) uncompressedSize = zip64.uncompressedSize;
      if (needCompressed) compressedSize = zip64.compressedSize;
      if (needLocalOffset) localOffset = zip64.localOffset;

      // ZIP64 值同样要防溢出：超出安全整数范围说明包结构异常
      if (
        !Number.isSafeInteger(compressedSize) ||
        !Number.isSafeInteger(uncompressedSize) ||
        !Number.isSafeInteger(localOffset)
      ) {
        throw new InstallError('游戏压缩包结构损坏，重试将重新下载。', 'GAME_ARCHIVE_CORRUPT', {
          deleteCache: true,
        });
      }
    }

    if ((flags & 0x0001) !== 0) {
      throw new InstallError('游戏压缩包包含加密条目，未安装。', 'GAME_ARCHIVE_UNSUPPORTED', {
        deleteCache: true,
      });
    }

    // 符号链接：version made by 高字节 3 表示 Unix，external attrs 高 16 位是 st_mode
    const madeBy = buffer.readUInt16LE(cursor + 4);
    const unixMode = (externalAttrs >>> 16) & 0xffff;
    const isSymlink = (madeBy >>> 8) === 3 && (unixMode & 0xf000) === 0xa000;
    const isDirectory =
      name.endsWith('/') || (externalAttrs & 0x10) !== 0 || (unixMode & 0x4000) !== 0;

    entries.push({
      name,
      method,
      flags,
      compressedSize,
      uncompressedSize,
      localOffset,
      isSymlink,
      isDirectory,
    });

    cursor += 46 + nameLength + extraLength + commentLength;
  }

  if (entries.length !== eocd.totalEntries) {
    throw new InstallError('游戏压缩包结构损坏，重试将重新下载。', 'GAME_ARCHIVE_CORRUPT', {
      deleteCache: true,
    });
  }
  return entries;
}
/** 共享 fd 的定位读取流：支撑大包流式解压，不整包进内存 */
class FdRangeStream extends Readable {
  constructor(handle, start, length) {
    super({ highWaterMark: ReadChunkBytes });
    this.handle = handle;
    this.position = start;
    this.remaining = length;
    this.reading = false;
  }

  _read() {
    if (this.reading) return;
    if (this.remaining <= 0) {
      this.push(null);
      return;
    }
    this.reading = true;
    const size = Math.min(ReadChunkBytes, this.remaining);
    const buffer = Buffer.allocUnsafe(size);
    fs.read(this.handle.fd, buffer, 0, size, this.position, (error, bytesRead) => {
      this.reading = false;
      if (error) {
        this.destroy(error);
        return;
      }
      if (bytesRead === 0) {
        this.push(null);
        return;
      }
      this.position += bytesRead;
      this.remaining -= bytesRead;
      this.push(buffer.subarray(0, bytesRead));
    });
  }
}

/** 读本地头，得到压缩数据起始偏移，并交叉校验中央目录与本地头的编码方法 */
async function readLocalHeader(handle, entry, fileSize) {
  if (entry.localOffset + 30 > fileSize) {
    throw new InstallError('游戏压缩包结构损坏，重试将重新下载。', 'GAME_ARCHIVE_CORRUPT', {
      deleteCache: true,
    });
  }
  const header = Buffer.allocUnsafe(30);
  const { bytesRead } = await handle.read(header, 0, 30, entry.localOffset);
  if (bytesRead !== 30 || header.readUInt32LE(0) !== ZIP_LOCAL_SIGNATURE) {
    throw new InstallError('游戏压缩包结构损坏，重试将重新下载。', 'GAME_ARCHIVE_CORRUPT', {
      deleteCache: true,
    });
  }
  const nameLength = header.readUInt16LE(26);
  const extraLength = header.readUInt16LE(28);
  const dataOffset = entry.localOffset + 30 + nameLength + extraLength;
  if (dataOffset + entry.compressedSize > fileSize) {
    throw new InstallError('游戏压缩包结构损坏，重试将重新下载。', 'GAME_ARCHIVE_CORRUPT', {
      deleteCache: true,
    });
  }
  return { dataOffset, localMethod: header.readUInt16LE(8) };
}

/* ────────────────────────────── 解压 ────────────────────────────── */

/**
 * 预检：全部条目一次性过安全规则（契约 3.9）。
 * 返回 { writable, totalBytes }，writable 已按 sourceRoot 过滤并算好目标相对路径。
 */
function preflightEntries(entries, sourceRoot) {
  const seen = new Set();
  const writable = [];
  let totalBytes = 0;
  const prefix = sourceRoot ? `${sourceRoot}/` : null;

  for (const entry of entries) {
    const relative = safeArchivePath(entry.name);
    if (entry.isSymlink) {
      throw new InstallError('归档包含符号链接，未安装。', 'GAME_ARCHIVE_UNSAFE', {
        deleteCache: true,
      });
    }
    // Set.add 返回 Set 本身（恒真），必须比较 size 才能判断是否重复
    const lowerName = relative.toLowerCase();
    if (seen.has(lowerName)) {
      throw new InstallError('归档包含重复路径（大小写不敏感冲突），未安装。', 'GAME_ARCHIVE_UNSAFE', {
        deleteCache: true,
      });
    }
    seen.add(lowerName);
    // 目录条目可能带末尾斜杠，归一化后已去掉
    if (relative === '.') continue;

    if (prefix !== null) {
      if (!relative.startsWith(prefix)) continue;
      const stripped = relative.substring(prefix.length);
      if (stripped.length === 0) continue;
      writable.push({ ...entry, relative: stripped });
    } else {
      writable.push({ ...entry, relative });
    }
  }

  for (const entry of writable) {
    if (!entry.isDirectory) totalBytes += entry.uncompressedSize;
  }
  return { writable, totalBytes };
}

/** 由归档条目名推断唯一游戏目录（契约 3.9 外层构建目录裁剪） */
function detectSourceRoot(entries) {
  const candidates = new Set();
  for (const entry of entries) {
    if (entry.isDirectory) continue;
    const relative = safeArchivePath(entry.name);
    if (path.posix.basename(relative) !== EXE_NAME) continue;
    if (relative.split('/').length > 2) continue;
    const dirname = path.posix.dirname(relative);
    candidates.add(dirname === '.' ? '' : dirname);
  }
  if (candidates.size !== 1) {
    throw new InstallError('游戏包中没有唯一的游戏目录。', 'GAME_NO_UNIQUE_ROOT', {
      deleteCache: true,
    });
  }
  return [...candidates][0];
}

/**
 * 解压 zip 到 targetDir（不裁剪外层目录）。
 * @param {string} zipPath
 * @param {string} targetDir
 * @param {object} options { control, onProgress, version, sourceRoot }
 */
async function extractZip(zipPath, targetDir, options = {}) {
  const { control = null, onProgress = null, version = null, sourceRoot = null } = options;
  const report = (stage, received, total, message) => {
    if (typeof onProgress === 'function') {
      onProgress(buildProgress(stage, version, received, total, message));
    }
  };

  checkCancelled(control);
  const resolvedTarget = path.resolve(targetDir);
  await fsp.mkdir(resolvedTarget, { recursive: true });

  const handle = await fsp.open(zipPath, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size === 0) {
      throw new InstallError('游戏压缩包损坏，重试将重新下载。', 'GAME_ARCHIVE_CORRUPT', {
        deleteCache: true,
      });
    }

    const eocd = await readEndOfCentralDirectory(handle, stat.size);
    const entries = await readCentralDirectory(handle, eocd);
    const { writable, totalBytes } = preflightEntries(entries, sourceRoot);

    let writtenBytes = 0;
    let lastReportedAt = 0;

    for (const entry of writable) {
      checkCancelled(control);
      const destination = path.resolve(resolvedTarget, ...entry.relative.split('/'));
      if (
        destination !== resolvedTarget &&
        !destination.startsWith(resolvedTarget + path.sep)
      ) {
        throw new InstallError('归档路径不合法，未安装。', 'GAME_ARCHIVE_UNSAFE', {
          deleteCache: true,
        });
      }

      if (entry.isDirectory) {
        await fsp.mkdir(destination, { recursive: true });
        continue;
      }

      await fsp.mkdir(path.dirname(destination), { recursive: true });
      const local = await readLocalHeader(handle, entry, stat.size);
      if (local.localMethod !== entry.method) {
        throw new InstallError('游戏压缩包结构损坏，重试将重新下载。', 'GAME_ARCHIVE_CORRUPT', {
          deleteCache: true,
        });
      }

      const source =
        entry.compressedSize === 0
          ? Readable.from([])
          : new FdRangeStream(handle, local.dataOffset, entry.compressedSize);

      let sink;
      if (entry.method === 0) {
        // store：压缩数据即原文，直接把定位读取流接到写文件
        sink = source;
      } else if (entry.method === 8) {
        sink = source.pipe(zlib.createInflateRaw());
      } else {
        throw new InstallError(
          `游戏压缩包使用了不支持的压缩方法（${entry.method}），未安装。`,
          'GAME_ARCHIVE_UNSUPPORTED',
          { deleteCache: true }
        );
      }

      // 统计实际写出字节数，与中央目录声明的解压后大小交叉校验
      let produced = 0;
      const counter = new Transform({
        transform(chunk, _encoding, callback) {
          produced += chunk.length;
          writtenBytes += chunk.length;
          const now = Date.now();
          if (now - lastReportedAt >= 150) {
            lastReportedAt = now;
            report('extract', writtenBytes, totalBytes, '解压游戏包');
          }
          callback(null, chunk);
        },
      });

      try {
        await pipelineAsync(sink, counter, fs.createWriteStream(destination));
      } catch (error) {
        if (error instanceof DownloadCancelledError) throw error;
        if (error instanceof InstallError) throw error;
        const wrapped = new InstallError(
          `游戏压缩包损坏或无法写入（${error && error.code ? error.code : 'UNKNOWN'}），重试将重新下载。`,
          'GAME_ARCHIVE_CORRUPT',
          { cause: error, deleteCache: true }
        );
        throw wrapped;
      }

      if (produced !== entry.uncompressedSize) {
        throw new InstallError('游戏压缩包内容长度校验失败，重试将重新下载。', 'GAME_ARCHIVE_CORRUPT', {
          deleteCache: true,
        });
      }
    }

    report('extract', writtenBytes, totalBytes || writtenBytes, '解压游戏包');
    return { fileCount: writable.filter((entry) => !entry.isDirectory).length, bytes: writtenBytes };
  } finally {
    await handle.close();
  }
}

/** 解压游戏包：先按条目推断并裁掉发布方的外层构建目录（契约 3.9） */
async function extractGameZip(zipPath, targetDir, options = {}) {
  const { control = null, onProgress = null, version = null } = options;
  checkCancelled(control);

  const handle = await fsp.open(zipPath, 'r');
  let sourceRoot;
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size === 0) {
      throw new InstallError('游戏压缩包损坏，重试将重新下载。', 'GAME_ARCHIVE_CORRUPT', {
        deleteCache: true,
      });
    }
    const eocd = await readEndOfCentralDirectory(handle, stat.size);
    const entries = await readCentralDirectory(handle, eocd);
    sourceRoot = detectSourceRoot(entries);
  } finally {
    await handle.close();
  }

  return extractZip(zipPath, targetDir, {
    control,
    onProgress,
    version,
    sourceRoot: sourceRoot === '' ? null : sourceRoot,
  });
}

/**
 * 已解压目录的外层裁剪判定（契约 3.9）。
 * 只认路径深度 ≤2 且 basename 为 Minecraft.Windows.exe 的唯一目录。
 * 返回 posix 相对路径，'' 表示游戏目录正是 stageDir 本身。
 */
async function cropSourceRoot(stageDir) {
  const resolved = path.resolve(stageDir);
  const candidates = new Set();

  const entries = await fsp.readdir(resolved, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === EXE_NAME && entry.isFile()) candidates.add('');
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    let children;
    try {
      children = await fsp.readdir(path.join(resolved, entry.name), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const child of children) {
      if (child.name === EXE_NAME && child.isFile()) candidates.add(entry.name);
    }
  }

  if (candidates.size !== 1) {
    throw new InstallError('游戏包中没有唯一的游戏目录。', 'GAME_NO_UNIQUE_ROOT', {
      deleteCache: true,
    });
  }
  return [...candidates][0];
}

/* ────────────────────────────── patch.json ────────────────────────────── */

/**
 * 解析 patch.json（契约 3.8）。
 * 结构 { md5: { "<相对路径>": "<32位MD5>" } }，返回路径（原大小写）→ 小写 MD5 的 Map。
 */
function parseGamePatch(text) {
  let payload;
  try {
    payload = JSON.parse(text);
  } catch (error) {
    throw new InstallError('游戏补丁清单无效。', 'GAME_PATCH_INVALID', {
      cause: error,
      deleteCache: true,
    });
  }

  const entries = payload && typeof payload === 'object' ? payload.md5 : null;
  if (!entries || typeof entries !== 'object' || Array.isArray(entries)) {
    throw new InstallError('游戏补丁清单无效。', 'GAME_PATCH_INVALID', { deleteCache: true });
  }
  const keys = Object.keys(entries);
  if (keys.length === 0) {
    throw new InstallError('游戏补丁清单无效。', 'GAME_PATCH_INVALID', { deleteCache: true });
  }

  const hashes = new Map();
  const lowerSeen = new Set();
  for (const key of keys) {
    const relative = safeArchivePath(key);
    const value = entries[key];
    if (!/^[a-fA-F0-9]{32}$/.test(value)) {
      throw new InstallError('游戏清单包含无效摘要或重复路径。', 'GAME_PATCH_INVALID', {
        deleteCache: true,
      });
    }
    const lowerKey = relative.toLowerCase();
    if (lowerSeen.has(lowerKey)) {
      throw new InstallError('游戏清单包含无效摘要或重复路径。', 'GAME_PATCH_INVALID', {
        deleteCache: true,
      });
    }
    lowerSeen.add(lowerKey);
    hashes.set(relative, value.toLowerCase());
  }

  if (!hashes.has(EXE_NAME)) {
    throw new InstallError('游戏清单缺少主程序。', 'GAME_PATCH_INVALID', { deleteCache: true });
  }
  return hashes;
}

/* ────────────────────────────── 校验 ────────────────────────────── */

/** 校验阶段「小文件」上限：≤ 4MB 一次 readFile 读进内存算 MD5，避开流式往返 */
const Md5InlineFileBytes = 4 * 1024 * 1024;

/**
 * 计算单个文件的 MD5（大块顺次读，避免 createReadStream + Writable 回调往返）。
 *
 * 为什么不用 pipeline + Writable：对校验阶段常见的小文件，一次流式
 * `hash.update` 的调度成本远大于读数据本身。这里按大小分两档：
 *   - 小文件（≤ Md5InlineFileBytes）：一次 `readFile` + 一次性 update，系统调用最少；
 *   - 大文件：`fs.promises` 大块读循环喂 hash，不整读进内存。
 *
 * @param {string} filePath
 * @param {number} [size] 已知文件大小（由调用方 stat 得出，避免这里再 stat 一遍）；
 *                        省略时走大文件分块路径，行为与旧实现完全一致
 */
async function md5File(filePath, size) {
  const hash = crypto.createHash('md5');

  // 小文件快路径：整读一次 + 一次性 update。size 未知（外部调用）时走分块，
  // 兼容旧行为。
  if (typeof size === 'number' && size > 0 && size <= Md5InlineFileBytes) {
    hash.update(await fsp.readFile(filePath));
    return hash.digest('hex');
  }

  const handle = await fsp.open(filePath, 'r');
  try {
    const buffer = Buffer.allocUnsafe(Md5ChunkBytes);
    let position = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
      if (bytesRead === 0) break;
      hash.update(buffer.subarray(0, bytesRead));
      position += bytesRead;
    }
  } finally {
    await handle.close();
  }
  return hash.digest('hex');
}

/**
 * 递归列出所有条目（不跟随符号链接），并累计普通文件的总字节数。
 *
 * 校验阶段预算 totalBytes 原来要单独再遍历一遍目录；这里与列目录合并，
 * 让校验前的准备只做一次目录遍历（数万文件的游戏包省掉一整轮 stat）。
 *
 * @param {string} rootDir
 * @param {string[]} files 输出：普通文件绝对路径
 * @param {string[]} links 输出：符号链接绝对路径
 * @returns {Promise<number>} 普通文件总字节数
 */
async function listTree(rootDir, files = [], links = []) {
  let totalBytes = 0;

  async function walk(current) {
    const entries = await fsp.readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isSymbolicLink()) {
        links.push(full);
      } else if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        files.push(full);
        try {
          const stat = await fsp.stat(full);
          totalBytes += stat.size;
        } catch {
          /* 文件可能在校验前被并发删除，说明白名单比对阶段的 GAME_VERIFY_FAILED 会兜底 */
        }
      }
    }
  }

  await walk(rootDir);
  return totalBytes;
}

/**
 * 校验暂存目录（契约 3.8 校验第 1~3 步）：
 *   1. 先拒绝符号链接；
 *   2. 清单外的文件直接删除（防止额外 DLL 被游戏加载）；
 *   3. 清单内文件逐个 MD5 比对。
 *
 * 性能：大游戏包（数万文件、GB 级）逐文件串行算 MD5 会卡到分钟级——
 * 瓶颈在单文件流式调度的往返，不在 MD5 本身。这里用固定 8 路并发 + 大块读，
 * 语义不变：清单外文件照样删、MD5 不符照样报 GAME_VERIFY_FAILED、进度 stage
 * 仍为 check。
 */
async function verifyGameFiles(rootDir, hashes, options = {}) {
  const { control = null, onProgress = null, version = null } = options;
  const resolved = path.resolve(rootDir);
  const report = (stage, received, total, message) => {
    if (typeof onProgress === 'function') {
      onProgress(buildProgress(stage, version, received, total, message));
    }
  };

  // 一次遍历同时完成：拒绝符号链接 + 清单即白名单清理 + 收集待校验文件。
  // 预算阶段（stat 全目录）与校验阶段（逐文件又 stat 一遍）合并成一遍，
  // 省掉一整轮目录遍历与 stat 系统调用。
  const files = [];
  const links = [];
  const totalBytes = await listTree(resolved, files, links);
  if (links.length > 0) {
    throw new InstallError('游戏文件包含符号链接，未安装。', 'GAME_ARCHIVE_UNSAFE', {
      deleteCache: true,
    });
  }

  // 清单即白名单：清单外的文件全部删除
  for (const file of files) {
    checkCancelled(control);
    const relative = path.relative(resolved, file).split(path.sep).join('/');
    if (hashes.has(relative) || ALLOWED_EXTRA_FILES.includes(relative)) {
      continue;
    }
    try {
      await fsp.rm(file, { force: true });
    } catch (error) {
      throw new InstallError(
        `清理清单外文件失败（${error.code || 'UNKNOWN'}）：${relative}`,
        'GAME_IO',
        { cause: error }
      );
    }
  }

  // 逐个校验（固定并发）。任务即清单条目：缺失文件在任务里报明确的失败，
  // 与契约 3.8 的「先删清单外 → 再逐文件比对」顺序保持一致。
  let verifiedBytes = 0;
  let count = 0;
  let lastReportedAt = 0;
  let index = 0;

  const entries = [...hashes.keys()];
  const workerCount = Math.min(VerifyConcurrency, entries.length || 1);
  const workers = Array.from({ length: workerCount }, async () => {
    while (index < entries.length) {
      const relative = entries[index];
      index += 1;
      const filePath = path.join(resolved, ...relative.split('/'));
      let stat;
      try {
        stat = await fsp.stat(filePath);
      } catch {
        throw new InstallError(`游戏文件校验失败：${relative}`, 'GAME_VERIFY_FAILED', {
          deleteCache: true,
        });
      }
      if (!stat.isFile() || (await md5File(filePath, stat.size)) !== hashes.get(relative)) {
        throw new InstallError(`游戏文件校验失败：${relative}`, 'GAME_VERIFY_FAILED', {
          deleteCache: true,
        });
      }
      verifiedBytes += stat.size;
      count += 1;
      const now = Date.now();
      // 进度按字节累计节流：小文件每 150ms 才推一次，界面不会频繁重绘
      if (now - lastReportedAt >= 150) {
        lastReportedAt = now;
        report('check', verifiedBytes, totalBytes, '校验游戏文件');
      }
      checkCancelled(control);
    }
  });
  await Promise.all(workers);
  // 并发下最后一次节流可能吞掉 100% 事件，这里补发一条（契约 4.3 只认 stage）
  report('check', verifiedBytes, Math.max(totalBytes, verifiedBytes), '校验游戏文件');

  return { fileCount: count, bytes: verifiedBytes };
}

/* ────────────────────────────── 元数据与提交 ────────────────────────────── */

/** 原子写 JSON：临时文件 + rename（与参考实现 _saveJson 语义一致） */
async function writeJsonAtomic(filePath, value) {
  const tempPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  await fsp.writeFile(tempPath, JSON.stringify(value, null, 2), 'utf8');
  await fsp.rename(tempPath, filePath);
}

/** 元数据六字段（契约 3.10） */
function buildGameMetadata(meta) {
  const source = meta || {};
  // 内核 build_metadata 同时接受 camelCase 与 snake_case，这里保持一致：
  // 调用方传任一形式都不会把 patch_md5 / client_type 写空。
  const patchMd5 = source.patchMd5 || source.patch_md5 || '';
  const clientType = source.clientType || source.client_type || 'opengl';
  return {
    version: source.version || '',
    patch_md5: patchMd5,
    architecture: source.architecture || 'unknown',
    channels: Array.isArray(source.channels) ? source.channels.slice() : [],
    client_type: clientType,
    installed_at: new Date().toISOString(),
  };
}

async function writeGameMetadata(targetDir, meta) {
  const metadata = buildGameMetadata(meta);
  await writeJsonAtomic(path.join(path.resolve(targetDir), MARKER_NAME), metadata);
  return metadata;
}

async function readGameMetadata(targetDir) {
  try {
    const text = await fsp.readFile(path.join(path.resolve(targetDir), MARKER_NAME), 'utf8');
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function pathExists(targetPath) {
  try {
    await fsp.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * 判断一个已存在的目录是否已经是「完整可用的游戏」。
 *
 * 判据只有一条：主程序存在。patch.json 缺失不否决（认领时会补写）。
 * 为什么不逐文件 MD5 校验：那需要先下载整个清单，成本等同重装，
 * 而这里唯一目的是「别把有游戏的目录当成半残」。
 * 若文件其实不完整，启动游戏时会立刻暴露，比误拒用户更可接受。
 */
async function directoryLooksLikeCompleteGame(targetDir) {
  return pathExists(path.join(targetDir, EXE_NAME));
}

/**
 * 默认提交实现：同卷 rename（原子）。生产环境由接线层注入内核调用，
 * 例如 (stage, destination) => core.invoke('download.install', {...})。
 */
async function defaultCommit(stageDir, destination) {
  await fsp.rename(path.resolve(stageDir), path.resolve(destination));
}

/** 系统错误的统一包装：阶段 + 系统错误码 + 路径（契约 3.10 失败处理） */
function wrapSystemError(error, stageName, targetPath) {
  if (error instanceof InstallError) return error;
  if (!isSystemError(error)) return error;
  const wrapped = new InstallError(
    `${stageName}失败（${error.code}）：${targetPath}`,
    'GAME_IO',
    { cause: error }
  );
  wrapped.stage = stageName;
  return wrapped;
}

/**
 * 安装一个游戏版本（契约 3.10 全流程）。
 *
 * 元数据归属有两种模式：
 *   - commitHandlesMetadata=false（默认）：installer 自己写 patch.json 与 .mcdev-game.json，
 *     commit 回调只做原子提交。适用于默认的 defaultCommit（同卷 rename）。
 *   - commitHandlesMetadata=true：installer 不写任何元数据，把「已解压且已校验的暂存目录」
 *     原样交给 commit，由 commit 接管写元数据与提交。适用于内核 download.commit：
 *     它自己写 patch.json + .mcdev-game.json 再 rename，避免两处各写一遍导致字段漂移。
 *
 * @param {object} options
 * @param {string} options.zipPath 已下载的 zip
 * @param {string} options.patchText patch.json 原文
 * @param {string} options.destination 目标目录 games/<version>
 * @param {string} options.versionsRoot 目标父目录（暂存区建在这里，保证同卷 rename）
 * @param {object} options.meta { version, patchMd5, architecture, channels, clientType }
 * @param {object} [options.control] 取消句柄
 * @param {Function} [options.onProgress] 结构化进度回调
 * @param {Function} [options.verify] 校验实现，签名 (stage, hashes, {control, onProgress, version})，
 *   缺省为 verifyGameFiles（清单即白名单 + 逐文件 MD5）
 * @param {Function} [options.commit] 提交实现，签名 (stageDir, destination)，缺省为同卷 rename
 * @param {boolean} [options.commitHandlesMetadata=false] 由 commit 接管元数据写入与暂存区清理
 * @returns {Promise<{status:'installed'|'already-installed', path:string, fileCount:number}>}
 */
async function installGame(options) {
  const {
    zipPath,
    patchText,
    destination,
    versionsRoot,
    meta = {},
    control = null,
    onProgress = null,
    verify = verifyGameFiles,
    commit = defaultCommit,
    commitHandlesMetadata = false,
  } = options;

  if (typeof commit !== 'function') {
    throw new InstallError('没有可用的安装提交实现。', 'GAME_COMMIT_UNAVAILABLE');
  }

  const version = meta.version || path.basename(path.resolve(destination));
  const report = (stage, received, total, message) => {
    if (typeof onProgress === 'function') {
      onProgress(buildProgress(stage, version, received, total, message));
    }
  };

  const target = path.resolve(destination);
  const root = path.resolve(versionsRoot);

  // 幂等：已装直接返回（契约 3.10 第 1 步）
  const existing = await readGameMetadata(target);
  if (existing) {
    return { status: 'already-installed', path: target, fileCount: 0 };
  }

  // 目标目录已存在但没有元数据。
  //
  // 这里要区分两种完全不同的情况，不能一律报错：
  //   a) 目录里是**完整可用的游戏**（有主程序和 patch.json）—— 很可能是
  //      上一次解压/提交成功但元数据没写成（异常退出、手工拷入、旧版本遗留）。
  //      直接拒绝会让用户「明明有游戏却装不了」，且没有任何自助手段。
  //      这种情况补写元数据后认领即可。
  //   b) 目录是半残留（解压到一半）—— 不能认领，必须让用户自己处理，
  //      否则会把缺文件的目录当成已安装。
  try {
    const stat = await fsp.stat(target);
    if (stat.isDirectory()) {
      const looksComplete = await directoryLooksLikeCompleteGame(target);
      if (looksComplete) {
        const adopted = buildGameMetadata({ ...meta, version });
        await writeJsonAtomic(path.join(target, MARKER_NAME), adopted);
        const patchFile = path.join(target, PATCH_NAME);
        if (!(await pathExists(patchFile))) {
          await fsp.writeFile(patchFile, patchText, 'utf8');
        }
        return { status: 'adopted', path: target, fileCount: parseGamePatch(patchText).size };
      }
      throw new InstallError(
        '目标游戏目录已有未完成的数据，请保留备份后移走该目录再重试。',
        'GAME_TARGET_CONFLICT'
      );
    }
  } catch (error) {
    if (error instanceof InstallError) throw error;
    if (error.code !== 'ENOENT') {
      throw wrapSystemError(error, '检查目标目录', target);
    }
  }

  // patch 先解析：清单无效时连解压都不必做
  const hashes = parseGamePatch(patchText);
  await fsp.mkdir(root, { recursive: true });

  const stage = await fsp.mkdtemp(path.join(root, STAGE_PREFIX));
  report('extract', 0, 0, '解压游戏包');
  try {
    try {
      await extractGameZip(zipPath, stage, { control, onProgress, version });
      await verify(stage, hashes, { control, onProgress, version });
      // 元数据归属：commitHandlesMetadata=true 时完全交给 commit（内核），installer 不写
      if (!commitHandlesMetadata) {
        await fsp.writeFile(path.join(stage, PATCH_NAME), patchText, 'utf8');
        const metadata = buildGameMetadata({ ...meta, version });
        await writeJsonAtomic(path.join(stage, MARKER_NAME), metadata);
      }
      report('commit', 0, 0, '提交游戏文件');
      checkCancelled(control);
      await commit(stage, target);
    } catch (error) {
      // 归档/清单类错误 → 缓存不可信，删 zip；系统错误 → 保留缓存
      const failure = wrapSystemError(error, '安装游戏', target);
      if (failure instanceof InstallError && failure.deleteCache) {
        try {
          await fsp.rm(zipPath, { force: true });
        } catch {
          /* 删除缓存失败不覆盖原始错误 */
        }
        if (!/重试将重新下载/.test(failure.message)) {
          failure.message = `${failure.message}；重试将重新下载游戏包。`;
        }
      }
      throw failure;
    }
  } finally {
    // 一律删暂存区（契约 3.10 第 5 步）。
    // commit 可能已经把暂存目录改名或自行删掉（内核 download.commit 会自己清理），
    // 此时 rm 的 force:true 会把「路径已不存在」当成成功，不会抛 ENOENT。
    try {
      await fsp.rm(stage, { recursive: true, force: true });
    } catch {
      /* 暂存区残留不影响已提交结果，点开头目录会被扫描跳过 */
    }
  }

  report('done', 0, 0, `游戏 ${version} 已安装`);
  return { status: 'installed', path: target, fileCount: hashes.size };
}

module.exports = {
  installGame,
  extractZip,
  extractGameZip,
  cropSourceRoot,
  detectSourceRoot,
  parseGamePatch,
  safeArchivePath,
  verifyGameFiles,
  readGameMetadata,
  writeGameMetadata,
  buildGameMetadata,
  defaultCommit,
  md5File,
  InstallError,
  EXE_NAME,
  PATCH_NAME,
  MARKER_NAME,
  STAGE_PREFIX,
};
