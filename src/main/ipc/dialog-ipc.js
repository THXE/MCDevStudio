'use strict';

/**
 * 对话框与文件写入通道：`dialog:*`、`file:*`。
 *
 * 关键设计：「选路径」与「写内容」分成两条通道。
 *   - `dialog:save-file` 只负责让用户选一个落点，返回绝对路径
 *   - `file:write-text` 负责写盘，但**只接受本窗口最近一次 save-file
 *     选定的那个路径**，且用掉即失效
 *
 * 为什么要白名单：IPC 入参来自渲染进程，属明确的不可信边界。
 * 只校验「路径是绝对的」等于允许主进程往用户任意文件写内容——
 * 用户的 .bat、别处的配置都���。一次对话框授权只能换一次写入。
 */

const path = require('node:path');
const fs = require('node:fs');
const { BrowserWindow, dialog, ipcMain } = require('electron');

/**
 * 「保存对话框 → 写盘」的落点白名单。
 *
 * 键是 webContents.id：日志窗与主窗口各自一套，互不串用。
 * 值是**一次性**的路径：用掉即删（见 file:write-text），
 * 这样一次对话框授权只能换一次写入，不能反复往同一路径写。
 *
 * 不做过期时间：对话框后紧接着写是唯一正常路径，靠「用后即失效」
 * 已经足够收口，再加定时器只会引入清理负担而无实际收益。
 * @type {Map<number, string>}
 */
const saveTargetAllowlist = new Map();

/**
 * 注册对话框与文件写入通道。
 */
function registerDialogIpc() {
  ipcMain.handle('dialog:select-directory', async (event, options) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const result = await dialog.showOpenDialog(win, {
      title: (options && options.title) || '选择目录',
      defaultPath: (options && options.defaultPath) || undefined,
      buttonLabel: '选择',
      properties: ['openDirectory', 'createDirectory']
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    return result.filePaths[0];
  });

  /**
   * 保存文件对话框：只负责「让用户选一个落点」，返回绝对路径或 null。
   *
   * 为什么只返回路径、不在这里写内容：
   *   主进程不知道要写什么（日志文本由日志窗自己拼、世界导出由内核产出），
   *   把「选路径」与「写内容」分开，通道不必为每种产物各定义一个方法。
   *   日志窗是独立窗口，用的是同一个 preload.js，因此这条通道对它同样可用。
   *   写盘能力见紧随其后的 file:write-text。
   *
   * 参数来自渲染进程（外部输入），只取需要的字段：
   *   defaultName —— 预填的文件名
   *   filters     —— Electron 的 filters 格式 [{ name, extensions }]
   *   title       —— 对话框标题
   */
  ipcMain.handle('dialog:save-file', async (event, options) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const opts = options || {};
    const result = await dialog.showSaveDialog(win, {
      title: opts.title || '保存文件',
      defaultPath: opts.defaultName || undefined,
      filters: Array.isArray(opts.filters) && opts.filters.length > 0 ? opts.filters : undefined,
      buttonLabel: '保存'
    });
    if (result.canceled || !result.filePath) return null;

    // 记住这次用户亲手选定的落点，供紧接着的 file:write-text 使用。
    // 用 resolve 归一化：后续比较按同一形式进行，避免 `C:\a\b` 与 `C:\a\.\b`
    // 这类写法差异被当成不同路径。
    saveTargetAllowlist.set(event.sender.id, path.resolve(result.filePath));
    return result.filePath;
  });

  /**
   * 把文本写到用户已选定的路径。
   *
   * 为什么必须有这条通道：渲染进程开着 contextIsolation、没有 fs，
   * 只给它一个「保存对话框返回的路径」是写不出文件的——留着那个缺口，
   * 「保存日志」就只能继续弹 toast，等于没做。
   *
   * 安全边界（I5）：只接受**本窗口最近一次 save-file 选定的那个路径**，
   * 且用掉即失效。这不是多余的防御——IPC 入参来自渲染进程，属不可信数据，
   * 只校验「绝对路径」等于允许往用户任意文件写内容。
   */
  ipcMain.handle('file:write-text', async (event, payload = {}) => {
    const target = typeof payload.path === 'string' ? payload.path : '';
    const content = typeof payload.content === 'string' ? payload.content : null;
    if (!target || !path.isAbsolute(target)) throw new Error('保存路径必须是绝对路径');
    if (content === null) throw new Error('缺少要写入的内容');

    const senderId = event.sender.id;
    const allowed = saveTargetAllowlist.get(senderId);
    const resolved = path.resolve(target);
    if (!allowed || allowed !== resolved) {
      throw new Error('保存路径未经保存对话框确认，请重新选择保存位置');
    }
    // 一次性：取用后立刻失效，避免同一次授权被反复用来覆盖该文件
    saveTargetAllowlist.delete(senderId);

    await fs.promises.writeFile(resolved, content, 'utf8');
    return { ok: true, path: resolved, bytes: Buffer.byteLength(content, 'utf8') };
  });
}

module.exports = { registerDialogIpc, saveTargetAllowlist };
