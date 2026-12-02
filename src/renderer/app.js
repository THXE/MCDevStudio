/**
 * 主窗口装配入口。
 *
 * 本文件只做**装配**：注册各页面模块，然后调用 `boot.boot()` 启动。
 *
 * 页面逻辑在 `pages/` 下按功能分文件：
 *   sidebar / window / navigation            外壳与导航
 *   home / dev / templates / game            四个主页面
 *   testModal / worldModal / exportModal     开测、新建世界、导出
 *   download / downloadOrb / importGame      下载、悬浮球、导入游戏
 *   login / settings / projectConfig         账号、设置、项目配置
 *   newProject / testSession / globalEvents  新建项目、测试运行态、全局事件
 *   boot / loadCore / probeState             启动、内核数据、探针态
 *
 * 公共能力在 `core/` 下：
 *   context     全局状态与跨模块调用
 *   appearance  主题与动效（多主题扩展点）
 *   errors      用户可读错误文案
 *   validation  目录名 / 命名空间校验规则
 *
 * 模块之间**不互相 import**，跨模块调用一律走 `ctx.call(模块名, 方法名, ...)`。
 * 这样即使 A 调用 B、B 又调用 A，也不会形成 ES Module 循环依赖
 * （拆分时实测存在 download ↔ downloadOrb、probeState ↔ loadCore 等双向调用）。
 */

import { state, ctx } from './core/context.js';
import { PROJECTS, GAME_VERSIONS, WORLDS, CONFIG } from './data.js';

import * as sidebar from './pages/sidebar.js';
import * as windowControls from './pages/window.js';
import * as navigation from './pages/navigation.js';
import * as home from './pages/home.js';
import * as templates from './pages/templates.js';
import * as dev from './pages/dev.js';
import * as game from './pages/game.js';
import * as testModal from './pages/testModal.js';
import * as exportModal from './pages/exportModal.js';
import * as testSession from './pages/testSession.js';
import * as worldModal from './pages/worldModal.js';
import * as importGame from './pages/importGame.js';
import * as download from './pages/download.js';
import * as downloadOrb from './pages/downloadOrb.js';
import * as login from './pages/login.js';
import * as projectConfig from './pages/projectConfig.js';
import * as newProject from './pages/newProject.js';
import * as settings from './pages/settings.js';
import * as globalEvents from './pages/globalEvents.js';
import * as boot from './pages/boot.js';
import * as loadCore from './pages/loadCore.js';
import * as probeState from './pages/probeState.js';

/* ============================================================
   模块注册
   ------------------------------------------------------------
   ctx 保存每个模块的方法表，供其它模块通过 ctx.call 调用。
   必须在任何 init 之前完成注册：boot 过程中就会发生跨模块调用。
   ============================================================ */

const MODULES = {
  sidebar,
  window: windowControls,
  navigation,
  home,
  templates,
  dev,
  game,
  testModal,
  exportModal,
  testSession,
  worldModal,
  importGame,
  download,
  downloadOrb,
  login,
  projectConfig,
  newProject,
  settings,
  globalEvents,
  boot,
  loadCore,
  probeState
};

for (const [name, methods] of Object.entries(MODULES)) {
  ctx.register(name, methods);
}

/* ============================================================
   用示例数据填充初始状态
   ------------------------------------------------------------
   data.js 提供的是「内核未就绪时的占位数据」，让首屏不空白。
   真实数据由 loadCore.loadFromCore() 覆盖。
   ============================================================ */

state.projects = PROJECTS.map((item) => ({ ...item }));
state.games = GAME_VERSIONS.map((item) => ({ ...item }));
state.worlds = WORLDS.map((item) => ({ ...item }));
state.config = { ...CONFIG };

/* ============================================================
   启动
   ============================================================ */

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', boot.boot);
} else {
  boot.boot();
}
