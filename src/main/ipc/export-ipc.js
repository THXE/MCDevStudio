'use strict';

/**
 * 导出通道：`export:*`（契约见 docs/导出功能.md）。
 *
 * 三条通道都是**薄转发**：参数原样交给内核 export.*，主进程不校验、不改写、
 * 不缓存。为什么不在主进程校验 targetZip：契约把「是否绝对路径、
 * 是否以 .zip 结尾、文件名是否含保留字符/保留名」全部定义在内核侧
 * （见该文档 §5.5 与 §6.1 的验收边界），内核是唯一裁判。
 * 主进程再校验一遍等于维护两套规则，一旦口径漂移就会出现
 * 「主进程放行、内核拒绝」或反过来的割裂。
 *
 * 内核的返回值 { started: true } 原样回给渲染层；真正的结果（进度/完成/失败/
 * 取消）走 export.* 通知，由 {@link forwardExportEvent} 转成 export:event 推送。
 */

const { ipcMain } = require('electron');

/**
 * 注册导出通道。
 * @param {object} deps
 * @param {import('../core/core-client').CoreClient} deps.core
 */
function registerExportIpc(deps) {
  const { core } = deps;

  ipcMain.handle('export:project', (_event, payload = {}) =>
    core.invoke('export.project', payload || {})
  );

  ipcMain.handle('export:world', (_event, payload = {}) =>
    core.invoke('export.world', payload || {})
  );

  ipcMain.handle('export:cancel', () => core.invoke('export.cancel', {}));
}

/**
 * 内核导出通知 → 渲染进程的唯一转发点。
 *
 * 内核在独立线程里跑导出，进度/完成/失败/取消都以 JSON-RPC notification
 * （无 id）写回 stdout；core-client 把这些消息 emit 成 'notification' 事件，
 * 这里按 method 前缀分流，转成渲染层统一消费的 'export:event'。
 *
 * 事件名与字段**严格照契约**（见 docs/导出功能.md §3.2「四种通知」）：
 *   core `export.progress` → `{ type: 'progress', kind, percent, currentFile, done, total }`
 *   core `export.done`     → `{ type: 'done', path, entries, bytes }`
 *   core `export.failed`   → `{ type: 'failed', message }`
 *   core `export.cancelled`→ `{ type: 'cancelled' }`
 * 即 type 取 method 去掉 `export.` 前缀，其余 params 原样展开——不增字段、
 * 不改名字，避免主进程和内核各说一套。
 *
 * @param {object} deps
 * @param {Function} deps.getMainWindow 取主窗口
 * @param {string} method 通知方法名
 * @param {object} params 通知参数
 */
function forwardExportEvent(deps, method, params) {
  const { getMainWindow } = deps;

  if (typeof method !== 'string' || !method.startsWith('export.')) return;

  const type = method.slice('export.'.length);
  // 契约只定义了四种；将来内核若加新通知，不该悄悄塞给渲染层一个
  // 渲染层不认识、也不知道怎么处理的 type，先记录下来由人决定怎么接。
  if (type !== 'progress' && type !== 'done' && type !== 'failed' && type !== 'cancelled') {
    console.warn(`[export] 未知的导出通知：${method}`);
    return;
  }

  // 只发给主窗口，且必须判存活：导出要跑几分钟，用户完全可能在导出中途
  // 关窗退出。窗口没了还 send 会抛「Object has been destroyed」，
  // 那是把用户正常关窗变成主进程崩溃。
  const mainWindow = getMainWindow();
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const contents = mainWindow.webContents;
  if (!contents || contents.isDestroyed()) return;

  contents.send('export:event', { type, ...(params || {}) });
}

module.exports = { registerExportIpc, forwardExportEvent };
