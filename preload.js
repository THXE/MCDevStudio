'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('mcdev', {
  app: {
    info: () => ipcRenderer.invoke('app:info')
  },
  /** 业务内核调用：method 见 IMPLEMENTATION.md §3.4 */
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
    open: () => ipcRenderer.send('log:open'),
    close: () => ipcRenderer.send('log:close')
  }
});
