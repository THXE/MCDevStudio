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
    selectDirectory: (options) => ipcRenderer.invoke('dialog:select-directory', options),
    /**
     * 保存文件对话框：只弹框让用户选落点，返回绝对路径或 null（取消）。
     * @param {{ title?: string, defaultName?: string, filters?: Array<{name: string, extensions: string[]}> }} [options]
     *   例：{ defaultName: 'mcdev-log-2026-11-29.txt', filters: [{ name: '文本文件', extensions: ['txt'] }] }
     * @returns {Promise<string|null>}
     */
    saveFile: (options) => ipcRenderer.invoke('dialog:save-file', options)
  },
  shell: {
    openPath: (target) => ipcRenderer.invoke('shell:open-path', target),
    openExternal: (url) => ipcRenderer.invoke('shell:open-external', url),
    /**
     * 用 VS Code 打开项目目录。
     * 主进程先试 PATH 里的 code，失败再查注册表找安装位置；
     * 都失败时 reject，message 可直接展示给用户。
     * @param {{ projectDir: string }} payload
     * @returns {Promise<{ ok: true }>}
     */
    openCode: (payload) => ipcRenderer.invoke('shell:open-code', payload)
  },
  /**
   * 文本落盘。渲染进程没有 fs，写文件只能经主进程；
   * path 一般来自 dialog.saveFile() 的返回值。
   * @param {{ path: string, content: string }} payload
   * @returns {Promise<{ ok: true, path: string, bytes: number }>}
   */
  file: {
    writeText: (payload) => ipcRenderer.invoke('file:write-text', payload)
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
  },

  /**
   * 登录。密码只向主进程单向传递，任何返回值都不含凭据。
   * 契约见 docs/登录与下载.md 4.1。
   */
  auth: {
    status: () => ipcRenderer.invoke('auth:status'),
    login: (payload) => ipcRenderer.invoke('auth:login', payload),
    logout: () => ipcRenderer.invoke('auth:logout'),
    cancelChallenge: () => ipcRenderer.invoke('auth:cancelChallenge'),
    onChanged: (handler) => {
      const listener = (_event, payload) => handler(payload);
      ipcRenderer.on('auth:changed', listener);
      return () => ipcRenderer.removeListener('auth:changed', listener);
    }
  },

  /** 下载游戏。进度事件按 stage 字段驱动界面，不读 message 做判断。 */
  download: {
    list: (payload) => ipcRenderer.invoke('download:list', payload),
    start: (payload) => ipcRenderer.invoke('download:start', payload),
    cancel: () => ipcRenderer.invoke('download:cancel'),
    onProgress: (handler) => {
      const listener = (_event, payload) => handler(payload);
      ipcRenderer.on('download:progress', listener);
      return () => ipcRenderer.removeListener('download:progress', listener);
    }
  },

  /**
   * 开发者平台数据概览。契约见 docs/开发者数据.md 3.1。
   * 永不 reject：结果由 state（ok/expired/error）表达，界面不需要 try/catch。
   */
  devstats: {
    overview: () => ipcRenderer.invoke('devstats:overview')
  },

  /**
   * 模板。契约见 docs/模板系统.md 第五节。
   * 除 list/probe 外都 reject 语义：失败时界面需要提示具体原因（例如包结构不合法）。
   * probe 是例外：它永不 reject，失败原因放在 errorMessage 里，供导入前预检直接展示。
   */
  template: {
    list: () => ipcRenderer.invoke('template:list'),
    chooseZip: () => ipcRenderer.invoke('template:chooseZip'),
    probe: (payload) => ipcRenderer.invoke('template:probe', payload),
    import: (payload) => ipcRenderer.invoke('template:import', payload),
    fromProject: (payload) => ipcRenderer.invoke('template:fromProject', payload),
    remove: (payload) => ipcRenderer.invoke('template:remove', payload)
  },

  /**
   * 导出项目 / 世界为 zip。契约见 docs/导出功能.md。
   *
   * project/world/cancel 走 invoke：参数校验与任务启动都是内核的同步判断，
   * 失败会以 reject 形式直接回到渲染层（例如「已有导出任务在进行中」）。
   * 启动成功只代表**任务已排队**，真正的结果由 onEvent 推送。
   *
   * onEvent 收到的事件形如 `{ type: 'progress'|'done'|'failed'|'cancelled', ... }`，
   * 字段含义见该文档 §3.2「四种通知」；返回退订函数，弹窗关闭时务必调用，
   * 否则窗口一生效期内会累积监听器。
   */
  export: {
    project: (payload) => ipcRenderer.invoke('export:project', payload),
    world: (payload) => ipcRenderer.invoke('export:world', payload),
    cancel: () => ipcRenderer.invoke('export:cancel'),
    onEvent: (handler) => {
      const listener = (_event, payload) => handler(payload);
      ipcRenderer.on('export:event', listener);
      return () => ipcRenderer.removeListener('export:event', listener);
    }
  },

  /**
   * 用户配色方案。契约见 docs/前端规范.md 3.5.3 与 docs/项目结构.md。
   *
   * 配色文件由用户放进 `%LOCALAPPDATA%\MCDevStudio\themes\*.json`，
   * 软件扫描该目录列出方案。渲染层只能传 id，路径由内核按 id 拼——
   * 不让渲染层借这条通道读任意文件。
   *
   * list 返回 `{ dir, schemes: [{ id, name, base, colors, ignored }] }`；
   * get 返回单个方案，不存在时 reject（NotFound）。
   */
  theme: {
    list: () => ipcRenderer.invoke('theme:list'),
    get: (payload) => ipcRenderer.invoke('theme:get', payload),
    openDir: (payload) => ipcRenderer.invoke('theme:openDir', payload)
  },

  /**
   * 图标：一次取回 `src/renderer/icons/*.svg` 全部内容。
   *
   * 返回 `{ 名称: svg源码 }`。主窗口与日志窗共用同一批文件，
   * 由渲染层拼成 sprite 注入 DOM（`<use href="#i-xxx">` 照常工作）。
   */
  icons: {
    load: () => ipcRenderer.invoke('icons:load')
  }
});
