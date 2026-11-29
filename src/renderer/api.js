/* ============================================================
   api.js — 业务内核调用封装
   所有对 sidecar 的调用都从这里走，便于统一错误处理与降级。
   ============================================================ */

const core = window.mcdev;

function unavailable() {
  const error = new Error('业务内核未启动');
  error.kind = 'Unavailable';
  return error;
}

/** 调用 sidecar；未就绪时抛出可识别错误 */
export async function call(method, params = {}) {
  if (!core || typeof core.invoke !== 'function') throw unavailable();
  return core.invoke(method, params);
}

/** 调用但不抛错，失败返回 fallback（用于界面降级） */
export async function tryCall(method, params = {}, fallback = null) {
  try {
    return await call(method, params);
  } catch (error) {
    console.warn(`[api] ${method} 失败:`, error.message);
    return fallback;
  }
}

export const api = {
  // ── 系统 ──
  status: () => call('core.status'),
  coreStatus: () => core?.coreStatus?.() ?? Promise.resolve({ running: false }),
  getConfig: () => call('core.config.get'),
  setConfig: (config) => call('core.config.set', { config }),

  // ── 游戏 ──
  listGames: () => call('game.list'),
  scanGames: (root) => call('game.scanRoot', { root }),
  importGame: (path) => call('game.import', { path }),
  // force 只在用户已看到「该版本正被哪些项目引用」并确认后才由界面置 true。
  // 默认 false：内核会返回 Conflict（message 列出项目名，data.projects 是数组），
  // 由界面弹二次确认，避免静默清掉项目的版本绑定。
  removeGame: (id, force = false) => call('game.remove', { id, force }),
  setDefaultGame: (id) => call('game.setDefault', { id }),
  refreshGames: () => call('game.refresh'),

  // ── 项目 ──
  listProjects: () => call('project.list'),
  createProject: (payload) => call('project.create', payload),
  importProject: (payload) => call('project.import', payload),
  probeImportProject: (path) => call('project.probe', { path }),
  // 批量导入预检：传**上级目录**，内核逐个一级子目录预检并返回 ImportProbe 数组
  // （结构与 project.probe 一致：path/folderName/displayName/namespace/packs）。
  // 结构不符的子目录由内核跳过；空数组表示没有候选，不是错误。
  scanProjectDirs: (path) => call('project.scanDirs', { path }),
  removeProject: (id) => call('project.remove', { id }),
  deleteProject: (id) => call('project.delete', { id }),
  pinProject: (id, pinned) => call('project.pin', { id, pinned }),
  updateProject: (payload) => call('project.update', payload),

  // ── 世界 ──
  listWorlds: () => call('world.list'),
  bindWorld: (payload) => call('world.bind', payload),
  unbindWorld: (levelId) => call('world.unbind', { levelId }),
  newLevelId: () => call('world.newLevelId'),
  // 世界导出已改走真正的 zip 打包（window.mcdev.export.world → 内核 export.world），
  // 不再经过这里的 world.export「目录副本」链路，故原先的 exportWorld 封装已删除。
  // 内核的 world.export 路由仍保留，供 CLI / 兼容用途，前端不再调用。

  // ── 测试 ──
  startTest: (payload) => call('test.start', payload),
  stopTest: () => call('test.stop'),
  testStatus: () => call('test.status'),

  // ── 热重载 ──
  hotReloadStatus: () => call('hotreload.status'),
  hotReloadCleanup: () => call('hotreload.cleanup'),

  // ── 日志 ──
  logHistory: () => call('log.history'),
  logSince: (seq) => call('log.since', { seq }),
  logClear: () => call('log.clear'),
  logCount: () => call('log.count'),

  // ── 模板 ──
  // 走主进程的 template:* 通道（docs/模板系统.md 第五节），不走 core:invoke：
  // 解压 zip 与文件对话框只有在主进程能做，且项目根目录识别统一归内核，前端不掺和。
  // 这里返回的是结构化结果，不做二次包装。
  listTemplates: () => callTemplate('list'),
  chooseTemplateZip: () => callTemplate('chooseZip'),
  probeTemplate: (path) => callTemplate('probe', { path }),
  importTemplate: (payload) => callTemplate('import', payload),
  createTemplateFromProject: (payload) => callTemplate('fromProject', payload),
  removeTemplate: (id) => callTemplate('remove', { id })
};

/** 主进程模板通道；通道未注入时给出与内核不可用同语义的错误 */
async function callTemplate(method, params) {
  const bridge = window.mcdev && window.mcdev.template;
  if (!bridge) {
    const error = new Error('模板功能不可用：主进程未就绪');
    error.kind = 'Unavailable';
    throw error;
  }
  return bridge[method](params);
}

/** 把内核错误转成用户可读文案 */
export function describeError(error) {
  if (!error) return '未知错误';
  if (error.kind === 'Unavailable') return '业务内核未启动';
  if (error.kind === 'NotFound') return error.message || '资源不存在';
  if (error.kind === 'Conflict') return error.message || '状态冲突';
  if (error.kind === 'InvalidParam') return error.message || '参数不合法';
  if (error.kind === 'Io') return error.message || '文件操作失败';
  return error.message || '操作失败';
}
