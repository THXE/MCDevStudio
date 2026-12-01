'use strict';

/**
 * Sidecar 进程管理与 JSON-RPC 客户端。
 * 按行分隔的 JSON，通过子进程 stdio 收发。
 */

const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const { EventEmitter } = require('node:events');

const CORE_EXE = 'mcdev-core.exe';

class CoreClient extends EventEmitter {
  constructor() {
    super();
    this.child = null;
    this.buffer = '';
    this.nextId = 1;
    this.pending = new Map();
    this.ready = false;
    this.starting = null;
  }

  /** 解析 sidecar 可执行文件位置：开发态与打包态都覆盖 */
  resolveBinary(appRoot, isPackaged) {
    // MCDEV_CORE 优先：开发期应用常常开着，正式产物 `core/target/release`
    // 会被正在运行的实例占用（Windows 下无法覆盖已运行的 exe），此时新编译的
    // 内核只能落在别处（如 build/target-verify）。仓库里的自测脚本早就在用
    // 这个环境变量指定产物（见 tools/test/test-hotreload.js），这里对齐同一约定，
    // 让「用新内核跑一次真实界面」不必先关掉用户正在用的实例。
    // 只在开发态生效：打包后应当只认随包分发的内核，防止环境变量劫持。
    if (!isPackaged && process.env.MCDEV_CORE && fs.existsSync(process.env.MCDEV_CORE)) {
      return process.env.MCDEV_CORE;
    }

    const candidates = isPackaged
      ? [
          path.join(process.resourcesPath, 'core', CORE_EXE),
          path.join(process.resourcesPath, CORE_EXE)
        ]
      : [
          path.join(appRoot, 'core', 'target', 'release', CORE_EXE),
          path.join(appRoot, 'core', 'target', 'debug', CORE_EXE),
          path.join(appRoot, 'build', 'core', 'release', CORE_EXE)
        ];

    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) return candidate;
    }
    return null;
  }

  start(binaryPath) {
    if (this.child) return this.starting || Promise.resolve();
    if (!binaryPath) {
      const error = new Error('未找到 mcdev-core.exe，请先执行 cargo build --release');
      this.emit('error', error);
      return Promise.reject(error);
    }

    this.starting = new Promise((resolve, reject) => {
      let settled = false;

      try {
        this.child = spawn(binaryPath, [], {
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe']
        });
      } catch (error) {
        reject(error);
        return;
      }

      this.child.stdout.setEncoding('utf8');
      this.child.stdout.on('data', (chunk) => this.onData(chunk));

      this.child.stderr.setEncoding('utf8');
      this.child.stderr.on('data', (chunk) => {
        console.error('[core]', chunk.trim());
      });

      this.child.on('error', (error) => {
        if (!settled) {
          settled = true;
          reject(error);
        }
        this.emit('crashed', error);
      });

      this.child.on('exit', (code, signal) => {
        this.ready = false;
        this.child = null;
        // 未完成请求全部失败，避免前端永久挂起
        for (const [, entry] of this.pending) {
          entry.reject(new Error('业务内核已退出'));
        }
        this.pending.clear();
        this.emit('exit', { code, signal });
      });

      // ready 通知到达即视为启动完成
      this.once('ready', () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      });

      setTimeout(() => {
        if (!settled) {
          settled = true;
          resolve(); // 超时不阻塞界面，后续调用会自然失败
        }
      }, 5000);
    });

    return this.starting;
  }

  onData(chunk) {
    this.buffer += chunk;
    let index = this.buffer.indexOf('\n');

    while (index >= 0) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      index = this.buffer.indexOf('\n');

      if (!line) continue;

      let message;
      try {
        message = JSON.parse(line);
      } catch {
        console.error('[core] 非法响应行:', line.slice(0, 200));
        continue;
      }

      this.onMessage(message);
    }
  }

  onMessage(message) {
    // 通知：无 id
    if (message.id === undefined || message.id === null) {
      if (message.method === 'core.ready') {
        this.ready = true;
        this.emit('ready', message.params || {});
      } else {
        this.emit('notification', message.method, message.params);
      }
      return;
    }

    const entry = this.pending.get(message.id);
    if (!entry) return;
    this.pending.delete(message.id);

    if (message.error) {
      const error = new Error(message.error.message || '业务调用失败');
      error.code = message.error.code;
      error.kind = message.error.data && message.error.data.kind;
      error.data = message.error.data;
      entry.reject(error);
    } else {
      entry.resolve(message.result);
    }
  }

  invoke(method, params = {}) {
    if (!this.child) {
      return Promise.reject(new Error('业务内核未运行'));
    }

    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`调用超时：${method}`));
        }
      }, 30000);

      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        }
      });

      try {
        this.child.stdin.write(payload);
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(error);
      }
    });
  }

  /**
   * 关闭内核。
   *
   * 不能直接 kill：内核在 stdin 收到 EOF 后会先停掉测试会话
   * （见 core/src/main.rs 结尾），粗暴终止会留下孤儿游戏进程，
   * 下次启动时就无法判断已有测试在跑。
   */
  async stop(graceMs = 6000) {
    if (!this.child) return;

    const child = this.child;
    this.child = null;
    this.ready = false;

    try {
      child.stdin.end();
    } catch {
      /* 管道已断，继续等退出 */
    }

    const exited = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), graceMs);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve(true);
      });
    });

    if (!exited) {
      try {
        child.kill();
      } catch {
        /* 已退出 */
      }
    }
  }
}

module.exports = { CoreClient };
