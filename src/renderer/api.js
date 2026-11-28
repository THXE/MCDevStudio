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
  removeGame: (id) => call('game.remove', { id }),
  setDefaultGame: (id) => call('game.setDefault', { id }),
  refreshGames: () => call('game.refresh'),

  // ── 项目 ──
  listProjects: () => call('project.list'),
  createProject: (payload) => call('project.create', payload),
  importProject: (payload) => call('project.import', payload),
  probeImportProject: (path) => call('project.probe', { path }),
  removeProject: (id) => call('project.remove', { id }),
  deleteProject: (id) => call('project.delete', { id }),
  pinProject: (id, pinned) => call('project.pin', { id, pinned }),
  updateProject: (payload) => call('project.update', payload),

  // ── 世界 ──
  listWorlds: () => call('world.list'),
  bindWorld: (payload) => call('world.bind', payload),
  unbindWorld: (levelId) => call('world.unbind', { levelId }),
  newLevelId: () => call('world.newLevelId'),

  // ── 测试 ──
  startTest: (payload) => call('test.start', payload),
  stopTest: () => call('test.stop'),
  testStatus: () => call('test.status'),

  // ── 日志 ──
  logHistory: () => call('log.history'),
  logSince: (seq) => call('log.since', { seq }),
  logClear: () => call('log.clear'),
  logCount: () => call('log.count')
};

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
