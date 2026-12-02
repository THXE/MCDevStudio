/**
 * 面向用户的错误文案。
 */

import { describeError } from '../api.js';

/**
 * 把内部错误转成用户能看懂的一句话。
 *
 * 主进程 IPC 抛出的错误会被 Electron 包一层
 * "Error invoking remote method 'auth:login': Error: UrsError: ..."，
 * 后半段的 UrsError / McsError / InstallError 是主进程自定义错误类的类名，
 * 都属内部实现细节。这里只剥前缀，真正的可读信息原样保留，
 * **不改任何判定逻辑**——判定仍走 error.kind / error.code。
 *
 * @param {unknown} error
 * @returns {string}
 */
export function humanError(error) {
  const text = String(describeError(error) || '操作失败');
  return text
    .replace(/^Error invoking remote method '[^']*':\s*(?:Error:\s*)?/, '')
    .replace(/^[A-Za-z_$][\w$]*Error:\s*/, '');
}
