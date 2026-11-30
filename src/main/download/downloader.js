'use strict';

/**
 * 游戏包下载器：单请求串行读流 + 断点续传（Electron 主进程侧，Node 内置模块，无第三方依赖）。
 *
 * 实现契约：docs/登录与下载.md 3.7 节
 * 参考实现：.temp/mcdev_income/lib/development/download_io.dart（Dart，只读对照）
 *
 * 与参考实现的刻意差异（契约 3.12 要求，别改回去）：
 *   1. 不做「非空即复用」：没有摘要的缓存必须先校验可读长度，失败即删（契约 3.12）；
 *   2. 进度事件是结构化对象 {stage, version, received, total, fraction, message}，调用层按
 *      stage 判定状态，禁止读 message（契约 4.3）；
 *   3. 取消抛 DownloadCancelledError，code 固定 'DOWNLOAD_CANCELLED'。
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const https = require('node:https');
const http = require('node:http');
const crypto = require('node:crypto');

/** 建连 / 收到响应头的上限（契约 3.7） */
const HeaderTimeoutMs = 30000;
/** 单块读取的空闲上限（契约 3.7） */
const ChunkTimeoutMs = 45000;
/** 进度节流（契约 3.7） */
const ProgressIntervalMs = 150;
/** 只有 2 次尝试（契约 3.7） */
const MaxAttempts = 2;

/**
 * 下载错误。code 取值：
 *   DOWNLOAD_CANCELLED      用户取消（可续传）
 *   DOWNLOAD_HTTP           HTTP 状态码非 200/206/416
 *   DOWNLOAD_RANGE_MISMATCH 206 的 content-range 起点与本地 offset 不一致
 *   DOWNLOAD_INCOMPLETE     长度自检失败（可重试、可续传）
 *   DOWNLOAD_DIGEST_MISMATCH 摘要校验失败（已删除 .part，重试即重下）
 *   DOWNLOAD_INVALID_URL    下载地址无效
 *   DOWNLOAD_IO             本地文件系统错误
 */
class DownloadError extends Error {
  constructor(message, code, options = {}) {
    super(message);
    this.name = 'DownloadError';
    this.code = code;
    this.retryable = options.retryable === true;
    if (options.cause) this.cause = options.cause;
  }
}

/** 用户取消下载。retryable 为 true：重试时会从 .part 继续。 */
class DownloadCancelledError extends DownloadError {
  constructor(message = '下载已暂停，重试时会继续。') {
    super(message, 'DOWNLOAD_CANCELLED', { retryable: true });
    this.name = 'DownloadCancelledError';
  }
}

/** 可取消控制句柄：接线层持有它，把被取消状态交给下载器检查。 */
class DownloadControl {
  constructor() {
    this.cancelled = false;
    this._cancelListeners = [];
  }

  cancel() {
    this.cancelled = true;
    const listeners = this._cancelListeners;
    this._cancelListeners = [];
    for (const listener of listeners) {
      try {
        listener();
      } catch {
        /* 单个监听器失败不影响其它监听与取消语义本身 */
      }
    }
  }

  /**
   * 注册取消回调：`cancel()` 被调用时同步触发。
   * 返回注销函数。下载器用它给「建连/等响应头」等未决网络阶段挂中断钩子——
   * 只靠数据流里的检查，卡在连接建立前时取消会永远不生效。
   */
  onCancel(listener) {
    if (typeof listener !== 'function') return () => {};
    this._cancelListeners.push(listener);
    return () => {
      const index = this._cancelListeners.indexOf(listener);
      if (index >= 0) this._cancelListeners.splice(index, 1);
    };
  }

  /** 下载器在关键点调用；已取消则立刻抛 DownloadCancelledError */
  check() {
    if (this.cancelled) throw new DownloadCancelledError();
  }
}

function isCancelled(control) {
  return Boolean(control && control.cancelled === true);
}

function checkCancelled(control) {
  if (isCancelled(control)) throw new DownloadCancelledError();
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

function md5File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('md5');
    const stream = fs.createReadStream(filePath);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/**
 * 默认传输层：打开一个 GET 响应流。
 * client 未注入时使用；注入的 client 只需提供 request(url, { method, headers }) → Promise<
 * { statusCode, headers, stream }>，便于测试或无代理时替换实现。
 *
 * control 传入时，在「建连 / 等响应头」阶段也能被 `cancel()` 中断：
 * 该阶段没有数据流可供下载器检查取消标志，只能靠这里主动 destroy 请求。
 */
function openResponseStream(urlString, headers, timeoutMs, control) {
  return new Promise((resolve, reject) => {
    let target;
    try {
      target = new URL(urlString);
    } catch (error) {
      reject(
        new DownloadError('下载地址无效，请刷新版本列表后重试。', 'DOWNLOAD_INVALID_URL', {
          cause: error,
        })
      );
      return;
    }

    const transport = target.protocol === 'https:' ? https : http;
    let settled = false;

    const request = transport.request(target, { method: 'GET', headers }, (response) => {
      if (settled) return;
      settled = true;
      // 响应头已到，切换为单块空闲超时
      request.setTimeout(0);
      resolve({ statusCode: response.statusCode, headers: response.headers, stream: response });
    });

    // 建连/等响应头阶段不可被数据流检查取消，这里直接中断请求。
    // 不依赖 `request.destroy(err)` 触发 'error' 事件——等响应头阶段 destroy
    // 是否带出 error 不可靠，直接在监听器里 settle 掉 Promise 并清理 socket。
    let offCancel = null;
    const cancelHandler = () => {
      if (settled) return;
      settled = true;
      if (offCancel) offCancel();
      try {
        request.destroy();
      } catch {
        /* 请求可能已结束 */
      }
      reject(new DownloadCancelledError());
    };
    if (control && typeof control.onCancel === 'function') {
      offCancel = control.onCancel(cancelHandler);
    }

    request.setTimeout(timeoutMs || HeaderTimeoutMs, () => {
      request.destroy(
        new DownloadError(
          `连接下载服务器超时（${Math.round((timeoutMs || HeaderTimeoutMs) / 1000)} 秒）。`,
          'DOWNLOAD_HTTP',
          { retryable: true }
        )
      );
    });

    request.on('error', (error) => {
      if (offCancel) offCancel();
      if (settled) return;
      settled = true;
      if (error instanceof DownloadError) {
        reject(error);
        return;
      }
      const wrapped = new DownloadError(
        `下载连接失败（${error && error.code ? error.code : 'UNKNOWN'}），可以重试。`,
        'DOWNLOAD_HTTP',
        { retryable: true, cause: error }
      );
      reject(wrapped);
    });

    request.end();
  });
}

function parseContentRange(value) {
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/.exec(String(value || '').trim());
  if (!match) return null;
  return {
    start: Number.parseInt(match[1], 10),
    end: Number.parseInt(match[2], 10),
    total: match[3] === '*' ? 0 : Number.parseInt(match[3], 10),
  };
}

async function statParts(filePath) {
  try {
    const stat = await fsp.stat(filePath);
    return { exists: stat.isFile(), size: stat.size };
  } catch {
    return { exists: false, size: 0 };
  }
}

/** 摘要校验：只有拿到期望摘要时才算「有效」，与参考实现一致 */
async function isFileValid(filePath, expectedMd5) {
  if (expectedMd5 === null || expectedMd5 === undefined || expectedMd5 === '') return false;
  const { exists } = await statParts(filePath);
  if (!exists) return false;
  try {
    const actual = await md5File(filePath);
    return actual === String(expectedMd5).toLowerCase();
  } catch {
    return false;
  }
}

/**
 * 无摘要缓存的可用性检查（契约 3.12：不做「非空即复用」，改为校验长度与可读性）。
 * 返回 true 表示可以复用到已下载的 zip；不可用时会由调用方删除。
 */
async function checkReadableArchive(filePath) {
  let handle;
  try {
    handle = await fsp.open(filePath, 'r');
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size <= 0) return false;
    // 真正读一段，确认文件可读（缓存可能被截断或占用）
    const buffer = Buffer.alloc(Math.min(4096, stat.size));
    await handle.read(buffer, 0, buffer.length, 0);
    return true;
  } catch {
    return false;
  } finally {
    if (handle) {
      try {
        await handle.close();
      } catch {
        /* 关闭失败不影响判定 */
      }
    }
  }
}

async function removeQuietly(filePath) {
  try {
    await fsp.rm(filePath, { force: true });
  } catch {
    /* 删除失败留给下一次尝试复现真实错误 */
  }
}

/**
 * 从远端把一个文件下载到 destPath，支持 .part 续传。
 *
 * @param {object|null} client 传输层，null 表示用 Node 内置实现；
 *        需提供 request(url, { method, headers }) → Promise<{statusCode, headers, stream}>
 * @param {string} url 已签名的下载地址
 * @param {string} destPath 最终文件路径
 * @param {object} options
 * @param {string} [options.expectedMd5] 期望 MD5（patch.json 必填；zip 不传）
 * @param {object} [options.control] 取消句柄（{cancelled:boolean} + 可选 check()）
 * @param {Function} [options.onProgress] 结构化进度回调
 * @param {string} [options.version] 进度事件里携带的版本号
 * @param {boolean} [options.reuseExisting] 无摘要时是否允许复用已有文件（默认 true，仅对 zip 有意义）
 * @returns {Promise<string>} destPath
 */
async function downloadManaged(client, url, destPath, options = {}) {
  const {
    expectedMd5 = null,
    control = null,
    onProgress = null,
    version = null,
    reuseExisting = true,
  } = options;

  const destination = path.resolve(destPath);
  const partPath = `${destination}.part`;
  const hasExpectedDigest = expectedMd5 !== null && expectedMd5 !== undefined;
  const report = (stage, received, total, message) => {
    if (typeof onProgress === 'function') {
      onProgress(buildProgress(stage, version, received, total, message));
    }
  };

  await fsp.mkdir(path.dirname(destination), { recursive: true });

  // 已有完成品：有摘要就必须对摘要；无摘要只校验可读性（契约 3.12）
  const destinationState = await statParts(destination);
  if (destinationState.exists && destinationState.size > 0) {
    if (hasExpectedDigest) {
      if (await isFileValid(destination, expectedMd5)) return destination;
      await removeQuietly(destination);
    } else if (reuseExisting && (await checkReadableArchive(destination))) {
      return destination;
    } else {
      // 缓存不可读或明确不复用：删掉，重新下载
      await removeQuietly(destination);
    }
  } else if (destinationState.exists) {
    // 0 字节完成品没有意义，直接删
    await removeQuietly(destination);
  }

  const openStream = (targetUrl, headers) =>
    client && typeof client.request === 'function'
      ? client.request(targetUrl, { method: 'GET', headers })
      : openResponseStream(targetUrl, headers, HeaderTimeoutMs, control);

  let lastError = null;

  for (let attempt = 0; attempt < MaxAttempts; attempt += 1) {
    checkCancelled(control);

    const partState = await statParts(partPath);
    let offset = partState.exists ? partState.size : 0;

    const headers = { 'Accept-Encoding': 'identity' };
    if (offset > 0) headers.Range = `bytes=${offset}-`;

    let response;
    try {
      response = await openStream(url, headers);
    } catch (error) {
      // 取消优先于错误包装。
      //
      // 取消发生在这个 await 期间时，底层会抛各种传输层错误
      // （ECONNRESET / aborted 等）。如果先按「连接失败」包装，调用方就
      // 收不到 DownloadCancelledError，界面会把「用户点了取消」显示成
      // 「下载失败」，而且 cancelled 终态也不会推送——面板因此关不掉。
      if (isCancelled(control)) throw new DownloadCancelledError();

      lastError = error instanceof DownloadError ? error : new DownloadError(
        `下载连接失败（${error && error.code ? error.code : 'UNKNOWN'}），可以重试。`,
        'DOWNLOAD_HTTP',
        { retryable: true, cause: error }
      );
      if (attempt === 0 && lastError.retryable !== false) continue;
      throw lastError;
    }

    // 请求头回来之后、开始读流之前，也可能已经被取消
    if (isCancelled(control)) {
      try {
        response.stream.destroy();
      } catch {
        /* 流可能已结束 */
      }
      throw new DownloadCancelledError();
    }

    const stream = response.stream;
    const statusCode = response.statusCode;

    // 416：本地 .part 已经不比远端小 → 若摘要对得上就直接改名完成，否则删了重下
    if (statusCode === 416 && offset > 0) {
      await drainQuietly(stream);
      if (await isFileValid(partPath, expectedMd5)) {
        await fsp.rename(partPath, destination);
        report('verify', offset, offset, '校验下载文件');
        return destination;
      }
      await removeQuietly(partPath);
      continue;
    }

    if (statusCode !== 200 && statusCode !== 206) {
      await drainQuietly(stream);
      throw new DownloadError(
        `下载失败（HTTP ${statusCode}），可以重试。`,
        'DOWNLOAD_HTTP',
        { retryable: true }
      );
    }

    // 200 表示服务器忽略了 Range，只能从头下
    if (statusCode === 200) offset = 0;

    const contentLength =
      response.headers && response.headers['content-length'] !== undefined
        ? Number.parseInt(response.headers['content-length'], 10)
        : Number.NaN;
    let total = Number.isInteger(contentLength) ? offset + contentLength : 0;

    if (statusCode === 206) {
      const range = parseContentRange(response.headers['content-range']);
      if (!range || range.start !== offset) {
        await drainQuietly(stream);
        throw new DownloadError('下载服务器返回了错误的续传范围。', 'DOWNLOAD_RANGE_MISMATCH');
      }
      total = range.total;
    }

    let received = offset;
    report('download', received, total, '下载中');

    const output = fs.createWriteStream(partPath, { flags: offset > 0 ? 'a' : 'w' });
    let lastReportedAt = 0;
    let streamError = null;

    // 单块空闲超时：超过 45 秒没有新数据就中断
    try {
      stream.setTimeout(ChunkTimeoutMs, () => {
        stream.destroy(
          new DownloadError(
            `下载数据中断（${Math.round(ChunkTimeoutMs / 1000)} 秒没有收到数据），可以重试。`,
            'DOWNLOAD_HTTP',
            { retryable: true }
          )
        );
      });
    } catch {
      /* 注入的 client 可能返回不支持 setTimeout 的流 */
    }

    try {
      await new Promise((resolve, reject) => {
        output.on('error', (error) => {
          reject(
            new DownloadError(`写入下载文件失败：${error.message}`, 'DOWNLOAD_IO', { cause: error })
          );
        });
        stream.on('error', (error) => {
          streamError =
            error instanceof DownloadError
              ? error
              : new DownloadError(
                  `下载中断（${error && error.code ? error.code : 'UNKNOWN'}），可以重试。`,
                  'DOWNLOAD_HTTP',
                  { retryable: true, cause: error }
                );
          reject(streamError);
        });
        stream.on('data', (chunk) => {
          if (isCancelled(control)) {
            stream.destroy();
            reject(new DownloadCancelledError());
            return;
          }
          received += chunk.length;
          if (!output.write(chunk)) stream.pause();
          const now = Date.now();
          if (now - lastReportedAt >= ProgressIntervalMs) {
            lastReportedAt = now;
            report('download', received, total, '下载中');
          }
        });
        output.on('drain', () => stream.resume());
        stream.on('end', () => {
          output.end(() => resolve());
        });
        stream.on('close', () => {
          // 被 destroy 时 close 先于 end 到达，此时由 reject 收尾
        });
      });
    } catch (error) {
      output.destroy();
      if (error instanceof DownloadCancelledError) throw error;
      lastError =
        error instanceof DownloadError
          ? error
          : new DownloadError(`下载中断（${error.message}），可以重试。`, 'DOWNLOAD_HTTP', {
              retryable: true,
              cause: error,
            });
      // 一次流中断仍允许第二次尝试续传
      if (attempt + 1 < MaxAttempts) continue;
      throw lastError;
    } finally {
      // 确保句柄释放，避免 Windows 上重试时文件被占用
      await new Promise((resolve) => output.close(() => resolve()));
    }

    checkCancelled(control);

    // 长度自检：total 未知（0）时不判定
    if (total !== 0 && received !== total) {
      throw new DownloadError('下载尚未完成，重试时会继续。', 'DOWNLOAD_INCOMPLETE', {
        retryable: true,
      });
    }

    report('verify', received, total, '校验下载文件');

    if (hasExpectedDigest) {
      const actual = await md5File(partPath);
      if (actual !== String(expectedMd5).toLowerCase()) {
        await removeQuietly(partPath);
        lastError = new DownloadError('下载文件校验失败，未安装。', 'DOWNLOAD_DIGEST_MISMATCH', {
          retryable: true,
        });
        if (attempt + 1 < MaxAttempts) continue;
        throw lastError;
      }
    }

    await fsp.rename(partPath, destination);
    return destination;
  }

  throw (
    lastError ||
    new DownloadError('下载文件校验失败，请重试。', 'DOWNLOAD_DIGEST_MISMATCH', { retryable: true })
  );
}

async function drainQuietly(stream) {
  if (!stream) return;
  try {
    stream.resume();
    await new Promise((resolve) => {
      stream.on('end', resolve);
      stream.on('error', resolve);
      stream.on('close', resolve);
    });
  } catch {
    /* 丢弃响应体的失败不影响主流程 */
  }
}

module.exports = {
  downloadManaged,
  downloadGameArchive: downloadManaged,
  DownloadControl,
  DownloadError,
  DownloadCancelledError,
  isFileValid,
  checkReadableArchive,
  parseContentRange,
  md5File,
  HeaderTimeoutMs,
  ChunkTimeoutMs,
  ProgressIntervalMs,
  MaxAttempts,
};
