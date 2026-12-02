'use strict';

/**
 * 业务内核通道：`core:*`。
 *
 * 渲染层不直接 spawn 内核，统一经主进程转发。
 */

const { ipcMain } = require('electron');

/**
 * 注册内核调用通道。
 *
 * @param {object} deps
 * @param {import('../core/core-client').CoreClient} deps.core 内核客户端
 * @param {string} deps.ROOT 仓库根 / 应用根
 * @param {boolean} deps.isPackaged 是否打包态
 * @param {Function} deps.resourceRoot 随包资源根
 * @param {Function} deps.resolveBuiltinRoot 解析内置模板目录
 */
function registerCoreIpc(deps) {
  const { core, ROOT, isPackaged, resourceRoot, resolveBuiltinRoot } = deps;

  // builtinRoot 只能由主进程注入（docs/模板系统.md 5.0.1）：内置模板目录是
  // 软件安装位置，渲染进程拿不到、也不该拿绝对路径，内核自己也不知道装在哪。
  // 前端只传 templateId，路径在这里补。project.create 走的就是这条透传通道，
  // 不在这里补，用内置模板新建项目就会被内核判为「内置模板路径缺失」——
  // 而模板页却能正常列出内置模板，形成割裂。
  //
  // template.list 也一并处理：模板页走的是 template:list 通道（那边自行注入），
  // 这条是给将来直连 core:invoke 留的保险，两条路径共用同一个 resolveBuiltinRoot。
  ipcMain.handle('core:invoke', async (_event, method, params) => {
    const payload = params || {};
    if (method === 'project.create' || method === 'template.list') {
      // 打包态必须按资源根拼路径：内置模板在 resources/templates，
      // 不在 app.asar 里（Rust 内核读不了 asar 内部）。
      const builtinRoot = resolveBuiltinRoot(ROOT, resourceRoot());
      // 前端显式传了就不覆盖：留出让上层（如自测脚本）指定自定义模板目录的余地。
      // 不存在 templates/ 时不注入，由内核按「内置模板不存在」处理。
      if (builtinRoot && payload.builtinRoot === undefined) {
        payload.builtinRoot = builtinRoot;
      }
    }
    return core.invoke(method, payload);
  });

  ipcMain.handle('core:status', () => ({
    running: core.ready,
    binary: core.resolveBinary(ROOT, isPackaged)
  }));
}

module.exports = { registerCoreIpc };
