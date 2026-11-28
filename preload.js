'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('mcdev', {
  app: {
    info: () => ipcRenderer.invoke('app:info')
  },
  /** 业务内核调用：method 见 docs/项目结构.md 模块职责表 */
  invoke: (method, params) => ipcRenderer.invoke('core:invoke', method, params),
  coreStatus: () => ipcRenderer.invoke('core:status'),
  onCoreEvent: (handler) => {
    const listener = (_event, payload) => handler(payload);
    ipcRenderer.on('core:event', listener);
    return () => ipcRenderer.removeListener('core:event', listener);
  },
  appearance: {
    get: () => ipcRenderer.invoke('appearance:get'),
    set: (payload) => ipcRenderer.invoke('appearance:set', payload),
    onChange: (handler) => {
      const listener = (_event, payload) => handler(payload);
      ipcRenderer.on('appearance:changed', listener);
      return () => ipcRenderer.removeListener('appearance:changed', listener);
    }
  },
  window: {
    minimize: () => ipcRenderer.send('win:minimize'),
    toggleMaximize: () => ipcRenderer.send('win:toggle-maximize'),
    close: () => ipcRenderer.send('win:close'),
    isMaximized: () => ipcRenderer.invoke('win:is-maximized'),
    onState: (handler) => {
      const listener = (_event, payload) => handler(payload);
      ipcRenderer.on('win:state', listener);
      return () => ipcRenderer.removeListener('win:state', listener);
    }
  },
  dialog: {
    selectDirectory: (options) => ipcRenderer.invoke('dialog:select-directory', options)
  },
  shell: {
    openPath: (target) => ipcRenderer.invoke('shell:open-path', target),
    openExternal: (url) => ipcRenderer.invoke('shell:open-external', url)
  },
  log: {
    /**
     * 打开测试日志窗口。
     * @param {{ followSession?: boolean }} [options]
     *   followSession —— 是否跟随测试会话存活，游戏退出后自动关窗。
     *   「启动测试」自动打开时传 true；手动翻历史输出时不传。
     */
    open: (options) => ipcRenderer.send('log:open', options),
    close: () => ipcRenderer.send('log:close'),
    /** 本窗口是否跟随测试会话：true 表示游戏退出后会被主进程自动关闭 */
    followsSession: () => ipcRenderer.invoke('log:follows-session')
  }
});
