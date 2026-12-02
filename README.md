<div align="center">
  <img src="assets/icon.png" width="120" alt="MCDevStudio 图标">
  <h1>MCDevStudio</h1>
  <p>《我的世界》网易版的<strong>开发者测试工具</strong> —— 轻量、可控、可预期</p>
  <p>用 Electron + Rust 重做官方 MCStudio 最常用的那部分</p>
  <p>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-yellow.svg" alt="License: MIT"></a>
    <a href="https://github.com/THXE/MCDevStudio/releases"><img src="https://img.shields.io/badge/Release-0.1.0-2ea44f" alt="Release 0.1.0"></a>
    <img src="https://img.shields.io/badge/Electron-45.4.1-47848F?logo=electron&logoColor=white" alt="Electron 45.4.1">
    <img src="https://img.shields.io/badge/Rust-1.97.1-000000?logo=rust&logoColor=white" alt="Rust 1.97.1">
    <img src="https://img.shields.io/badge/Windows-10%20%7C%2011-0078D4?logo=windows&logoColor=white" alt="Windows 10 / 11">
  </p>
</div>

---

## 目录

- [下载安装](#下载安装)
- [界面](#界面)
- [它解决什么问题](#它解决什么问题)
- [技术栈](#技术栈)
- [开发依赖](#开发依赖)
- [快速开始](#快速开始)
- [项目结构](#项目结构)
- [功能清单](#功能清单)
- [软件生命周期](#软件生命周期)
- [打包与发行](#打包与发行)
- [前端规范](#前端规范)
- [核心功能实现](#核心功能实现)
- [文档索引](#文档索引)

---

## 下载安装

**[⬇ 下载 MCDevStudio 0.1.0（Windows .exe 安装包）](https://github.com/THXE/MCDevStudio/releases/tag/v0.1.0)**

| 项 | 说明 |
| --- | --- |
| 适配系统 | Windows 10 / 11 x64 |
| 安装包 | `MCDevStudio-0.1.0-Setup.exe`（NSIS 完整安装向导，约 100 MB） |
| 安装向导 | 选安装范围（当前用户 / 所有用户）→ **自选安装目录** → 开始安装 → 完成 |
| 默认目录 | `%LOCALAPPDATA%\Programs\MCDevStudio`，可在向导里直接改，也能用「浏览」另选 |
| 数据目录 | `%LOCALAPPDATA%\MCDevStudio\`（配置、项目、游戏列表、模板、登录凭据、下载缓存） |
| 卸载 | 「设置 → 应用」里卸载即可。**卸载只删程序本体，用户的项目、存档、游戏列表、登录凭据一律保留** |

> 安装向导是完整的多步向导，不是双击即装：装之前你能看清装到哪、装多大、给谁装。

<table>
  <tr>
    <td width="50%" align="center">
      <img src="assets/screenshots/installer-options.png" alt="安装向导：安装选项"><br>
      <sub><b>安装选项</b> —— 仅为当前用户安装（默认），或为所有用户安装</sub>
    </td>
    <td width="50%" align="center">
      <img src="assets/screenshots/installer-directory.png" alt="安装向导：选定安装位置"><br>
      <sub><b>选定安装位置</b> —— 路径可直接改，也可「浏览」另选目录</sub>
    </td>
  </tr>
</table>

> **给开发者的补充**：游戏存档本身在网易版自己的目录（`%APPDATA%\MinecraftPE_Netease\`），
> 与本软件无关，卸载不会碰它。项目目录默认在你自己的文件系统里，更不会被碰。

---

## 界面

> 全部为**亮色**界面，截图里的项目名、存档名与安装路径都是示例数据。

<table>
  <tr>
    <td colspan="2" align="center">
      <img src="assets/screenshots/home.png" width="92%" alt="首页"><br>
      <sub><b>首页</b> —— 状态条、开发者数据概览、环境异常提示、最近编辑与最近测试</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="assets/screenshots/dev.png" alt="开发页"><br>
      <sub><b>开发</b> —— 项目卡片、筛选搜索、右键菜单</sub>
    </td>
    <td width="50%" align="center">
      <img src="assets/screenshots/templates.png" alt="模板页"><br>
      <sub><b>模板</b> —— 内置三项、导入包、从已有项目生成</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="assets/screenshots/game.png" alt="游戏页"><br>
      <sub><b>游戏</b> —— 版本扫描、状态判定、设默认、导入下载</sub>
    </td>
    <td width="50%" align="center">
      <img src="assets/screenshots/settings.png" alt="设置页"><br>
      <sub><b>设置</b> —— 账号与安全、游戏、开发测试、外观</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="assets/screenshots/modal-newproject.png" alt="新建项目弹窗"><br>
      <sub><b>新建项目</b> —— 从模板实例化，占位符与 UUID 自动替换</sub>
    </td>
    <td width="50%" align="center">
      <img src="assets/screenshots/modal-test.png" alt="开发测试弹窗"><br>
      <sub><b>开发测试</b> —— 选版本、选世界、追加模组、渲染引擎</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="assets/screenshots/settings-about.png" alt="关于页"><br>
      <sub><b>关于</b> —— 版本、运行时、数据目录、许可</sub>
    </td>
    <td width="50%" align="center">
      <img src="assets/screenshots/log.png" alt="测试日志窗"><br>
      <sub><b>测试日志</b> —— 通道分流、噪音过滤、搜索三选项、字号缩放</sub>
    </td>
  </tr>
</table>

---

## 它解决什么问题

官方 MCStudio 体积大、启动慢、行为不可预期。而对大多数模组开发者来说，日常真正需要的只有几件事：

1. 管好几个自己的项目
2. 挑一个游戏版本
3. 把改动跑进测试世界
4. 看日志

MCDevStudio 只做这四件事，并且把每个动作都做成**可预期**的：界面上的每个状态都来自真实文件系统，不做假装。

---

## 技术栈

| 层 | 技术 | 版本 |
| --- | --- | --- |
| 界面框架 | Electron | ^45.4.1 |
| 前端 | 原生 HTML + CSS + ES Module | 无框架、无构建 |
| 业务内核 | Rust | 1.97.1（`x86_64-pc-windows-gnu`） |
| 进程通信 | stdio + JSON-RPC 2.0 | — |
| 数据格式 | JSON（原子写） / NBT（level.dat） | — |

### 关键选型

**为什么 Rust 编译成独立进程（sidecar），而不是 N-API 原生模块**

| 理由 | 说明 |
| --- | --- |
| 故障隔离 | Rust 崩溃不会拖垮界面，界面可降级运行 |
| 不阻塞 | 调用全程异步，UI 线程不受影响 |
| 打包简单 | 附带一个 exe 即可 |
| 便于测试 | `echo '{"method":"..."}' \| mcdev-core.exe` 就能验证 |

**为什么前端不用框架**

界面只有 4 个页面、6 个弹窗。引入 React/Vue 需要构建链、需要处理依赖，收益不足以抵消成本。原生 ES Module 直接加载，改完重启即生效。

**为什么只依赖 `serde` / `serde_json`**

本机没有 MSVC，任何触发 `cc-rs` 的 crate 都会编译失败；而 cargo 构建环境**完全断网**，取不到新 crate。因此 MD5、BASE64、UUID、ISO8601、NBT 读写全部自己实现，零 C 依赖。

同一个约束也决定了**导出功能的 zip 是自己手写的**（`core/src/data/zipwriter.rs`，store 模式不压缩）：引 `zip`/`flate2` 不可行，而手写 DEFLATE 的代码量与风险远超「省点体积」的收益。详见 **[导出功能](docs/导出功能.md)** 第二节。

---

## 开发依赖

### 必需

| 依赖 | 用途 | 验证命令 |
| --- | --- | --- |
| Node.js ≥ 18 | 运行 Electron | `node -v` |
| Rust ≥ 1.70 | 编译业务内核 | `rustc --version` |
| Windows 10/11 | 目标平台 | — |
| 网易版《我的世界》 | 被测游戏 | — |

### 可选

| 依赖 | 用途 |
| --- | --- |
| Git | 版本管理 |
| VSCode | 编辑 Rust / JS |

### 安装依赖

```powershell
npm install
```

只需要 Electron 一个包。

### 编译内核

```powershell
$env:TMP = "$PWD\build\_tmp"
$env:TEMP = $env:TMP
New-Item -ItemType Directory $env:TMP -Force | Out-Null

cargo build --release --manifest-path core\Cargo.toml
```

> **必须设置 `TMP`**。裸 GNU 工具链下，任何 C 编译依赖写系统临时目录会被拒绝（`Access Denied`）。项目已刻意约束为零 C 依赖，但这个设置仍建议保留以防万一。

产物：`core/target/release/mcdev-core.exe`（约 614 KB）

### 运行测试

```powershell
# 内核：全套单测（项数以 cargo test 实际输出为准）
cargo test --release --manifest-path core\Cargo.toml

# 登录密码学与协议：66 项
node tools\test\test-login-crypto.js

# SM4 国标向量：15 项
node tools\test\test-sm4.js

# 447 回环服务与窗口（需 Electron）：70 项
$env:MCDEV_CAPTCHA_STUB='1'; node node_modules\electron\cli.js tools\test\test-captcha.js

# 下载链路：152 项
node tools\test\test-download.js

# 端到端安装（假 CDN + 真实内核）：41 项
node tools\test\test-install-flow.js

# 热重载生成物自检（含 Python 2.7 解析）：24 项
node tools\test\test-hotreload.js

# 热重载按键：前端键码表与内核校验器一致性：13 项
node tools\test\test-hotreload-keys.js

# 热重载启动链路（假游戏 + 真内核 + 真 junction）：23 项
node tools\test\test-hotreload-launch.js

# 开发者数据：URL/状态映射/字段解析/错误分支：78 项
node tools\test\test-devstats.js

# 模板系统端到端：包校验/占位符/UUID/生成/删除/回滚：86 项
node tools\test\test-templates.js

# 模板系统真实链路：渲染进程→preload→主进程→内核→磁盘：25 项
node tools\test\test-templates-live.js

# 主进程装配自检（含 src/main 全树相对路径可解析性）
node tools\probe\probe-main-wiring.js

# 品牌图：自然尺寸 63×63、渲染 21×21、深浅色与折叠态
node node_modules\electron\cli.js . --eval=home --eval-file=probe/probe-brand.js
```

当前可跑部分**全部通过**：内核单测全套 + Node 自测 500+ 项。

> **项数不恒定，不做合计承诺**。任何写死的合计（无论 677、678 还是别的）迟早会过期——原因有四：
> ① `test-hotreload.js` 的项数随被测 `.py` 文件数变化；② `test-hotreload-launch.js` 在桩不驻留时会跳过 3 项；
> ③ `test-captcha.js` / `test-templates-live.js` 需要 Electron 图形环境，无 GUI 的机器上跑不了；
> ④ 内核单测随功能改造持续增长（新增路由通常自带新测试）。
> 以各脚本自己打印的输出为准，不要拿上面任何一个数字当回归门禁。

> `test-hotreload-launch.js` 曾有一项断言**硬编码**期望热重载按键为 F8（`RELOAD_KEY = 119`），
> 设置里改过按键时会假失败（本机实测：`hotReloadKey` 改成 `72` 后 23 项里只过 22 项）。
> **已修复**：断言改为从 `test.start` 返回的 `hotReloadKey` 动态读取，任意按键配置下 23 项全绿。

> **并行跑 `cargo test` 会产生假失败**：`template` 的测试夹具用 `std::env::temp_dir()` + **固定名目录**，
> 开头会 `remove_dir_all` 同名目录。多个进程共用同一个 `%TMP%` 并行跑测试时会互相删夹具，
> 表现为 template 测试莫名其妙失败——代码没坏，是测试互踩。
> **对策：各进程用独立 `TMP`/`TEMP`，或串行跑。**

> `test-install-flow.js` **在沙箱内跑**：隔离 `LOCALAPPDATA` / `APPDATA`，并用真实 `games.json`
> 的指纹断言保证不触碰你本机的游戏列表。

---

## 快速开始

```powershell
# 1. 装依赖
npm install

# 2. 编译内核
$env:TMP = "$PWD\build\_tmp"; $env:TEMP = $env:TMP
New-Item -ItemType Directory $env:TMP -Force | Out-Null
cargo build --release --manifest-path core\Cargo.toml

# 3. 启动
node node_modules\electron\cli.js .
```

> 若 PowerShell 拦 `npx.ps1`，用上面的 `node node_modules\electron\cli.js` 直接调用。

### 首次使用流程

```
① 游戏页 → 导入游戏（选择游戏安装根目录）
② 模板页 → 选一个内置模板，或导入自己的模板包 / 从已有项目生成
③ 开发页 → 新建项目时选模板（任何项目都基于模板创建）
④ 项目卡片 → 开发测试
⑤ 选测试版本 + 选世界（或新建世界）
⑥ 开始测试
```

游戏会带着你选的模组进入测试世界。日志窗口自动弹出。

---

## 项目结构

```
MCDevStudio/
├── main.js                 Electron 主进程入口
├── preload.js              contextBridge 暴露
├── package.json
├── electron-builder.yml    打包配置（唯一来源）
├── LICENSE                 MIT 许可全文
│
├── assets/                 应用图标与文档素材
│   ├── source-icon.png     图标源图（1254×1254，唯一权威来源）
│   ├── icon.ico            16/24/32/48/64/128/256，窗口与任务栏
│   ├── icon.png            512×512，窗口与 README 头部
│   └── screenshots/        README 界面截图（示例数据，不含个人信息）
│       ├── home.png            首页
│       ├── dev.png             开发页
│       ├── templates.png       模板页
│       ├── game.png            游戏页
│       ├── settings.png        设置
│       ├── settings-about.png  关于
│       ├── modal-newproject.png 新建项目
│       ├── modal-test.png      开发测试
│       └── log.png             测试日志窗
│
├── core/                   Rust 业务内核
│   ├── Cargo.toml
│   └── src/
│       ├── main.rs         stdio 主循环
│       ├── rpc.rs          JSON-RPC 2.0
│       ├── error.rs        错误码
│       ├── route.rs        方法路由
│       ├── io/             底层原语
│       │   ├── atomic_io.rs  原子写（临时文件 + rename）
│       │   └── hash.rs        MD5（增量接口）
│       ├── data/           数据格式与持久化
│       │   ├── config.rs      路径与配置
│       │   ├── leveldata.rs   NBT 读写
│       │   ├── gitignore.rs   .gitignore 解析与匹配（导出排除规则）
│       │   └── zipwriter.rs   手写 store 模式 zip 写入（零依赖）
│       ├── domain/         领域模型与注册表
│       │   ├── auth.rs        登录态落盘
│       │   ├── game.rs        游戏版本扫描
│       │   ├── project.rs     项目注册表与结构识别
│       │   ├── template.rs    模板识别、导入、生成与实例化
│       │   └── world.rs       存档扫描与导出（world.export）
│       ├── runtime/        运行时与测试会话
│       │   ├── launch.rs      启动测试
│       │   ├── session.rs     运行态与会话
│       │   ├── logserver.rs   模组日志 TCP
│       │   ├── launcher_server.rs  启动器 RPC
│       │   ├── logbuf.rs      按会话分桶的日志缓冲
│       │   └── hotreload.rs   热重载辅助包生成、部署与回收
│       └── transfer/       传输与安装
│           ├── download.rs    清单校验与原子安装
│           └── export.rs      导出编排（扫清单 → .part → rename，独立线程）
│
├── templates/                  内置模板（只读，随软件分发）
│   ├── blank/                  空白模组
│   ├── item/                   物品扩展
│   └── block/                  方块包
│
├── src/
│   ├── main/                   主进程
│   │   ├── app/                应用外壳
│   │   │   ├── windows.js          窗口创建与生命周期
│   │   │   ├── appearance.js       跨窗口外观状态（主题、动效）
│   │   │   ├── menu.js             应用菜单（隐藏但保留加速键）
│   │   │   └── session-watch.js    日志窗跟随测试会话
│   │   ├── ipc/                IPC 通道（按前缀分文件）
│   │   │   ├── app-ipc.js          app:info
│   │   │   ├── appearance-ipc.js   appearance:*
│   │   │   ├── window-ipc.js       win:*
│   │   │   ├── dialog-ipc.js       dialog:* / file:write-text
│   │   │   ├── shell-ipc.js        shell:*（含 VS Code 查找全链路）
│   │   │   ├── core-ipc.js         core:*
│   │   │   ├── log-ipc.js          log:*
│   │   │   ├── theme-ipc.js        theme:*（用户配色方案）
│   │   │   ├── icons-ipc.js        icons:load（读 icons/*.svg）
│   │   │   └── export-ipc.js       export:*
│   │   ├── automation/         开发期自动化
│   │   │   └── devtools.js         截图 / 阴影审计 / DOM 探针 / 菜单检查
│   │   ├── auth/               登录与凭据
│   │   │   ├── ipc-auth.js         登录/下载/开发者数据的接线与状态机
│   │   │   ├── login.js            登录时序
│   │   │   ├── urs.js              URS 信封与六端点
│   │   │   ├── session-store.js    DPAPI 加密凭据
│   │   │   ├── captcha.js          447 回环 HTTP 服务
│   │   │   └── captcha-window.js   447 内嵌验证窗口
│   │   ├── crypto/             密码学
│   │   │   ├── crypto.js           RSA / MD5 / MurmurHash3 / VDF
│   │   │   └── sm4.js              SM4 纯 JS 实现（Electron 无 SM4）
│   │   ├── download/           下载与安装
│   │   │   ├── downloader.js       断点续传下载
│   │   │   ├── installer.js        解压与安装编排
│   │   │   └── mcs.js              MCS 令牌 / 清单 / CDN 签名
│   │   ├── core/               内核客户端
│   │   │   └── core-client.js      sidecar 管理
│   │   ├── template/           模板接线
│   │   │   └── template-ipc.js     模板 IPC：解压、对话框、六个通道
│   │   └── devstats/           开发者数据
│   │       └── devstats.js         开发者平台数据概览拉取
│   └── renderer/               前端
│       ├── index.html
│       ├── app.js              **纯装配入口**：注册模块 → 调 boot()
│       ├── icons/              41 个独立 svg（一图标一文件，两窗口共用）
│       ├── core/               公共能力
│       │   ├── context.js          全局 state + 跨模块调用表（ctx.call）
│       │   ├── appearance.js       主题与动效（多主题扩展点）
│       │   ├── errors.js           用户可读错误文案
│       │   └── validation.js       目录名 / 命名空间校验规则
│       ├── pages/              页面模块（22 个，按功能分文件）
│       │   ├── 外壳：sidebar / window / navigation
│       │   ├── 主页面：home / dev / templates / game
│       │   ├── 弹窗：testModal / worldModal / exportModal /
│       │   │        newProject / projectConfig / importGame
│       │   ├── 下载：download / downloadOrb
│       │   ├── 账号：login / settings
│       │   └── 运行时：testSession / globalEvents / boot /
│       │                loadCore / probeState
│       ├── api.js              内核调用封装
│       ├── ui.js               DOM 工具
│       ├── keys.js             键码表
│       ├── data.js             示例数据
│       ├── styles/             设计令牌与样式
│       └── log/                日志子窗口
│
│   页面模块之间**不互相 import**，跨模块调用走 `ctx.call(模块名, 方法名, ...)`。
│   这样即使 A 调用 B、B 又调用 A，也不会形成 ES Module 循环依赖。
│
│   通用 IPC：dialog:select-directory / dialog:save-file / file:write-text
│             （选路径与写文本分开，日志保存与世界导出共用）
│             shell:open-code —— 拉起 VS Code 打开项目目录
│             export:project / export:world / export:cancel + export:event 推送
│
├── docs/                   文档
├── tools/                  开发期自动化脚本（含各模块自测与探针）
│   ├── test/                自测脚本
│   ├── probe/               DOM 探针与自检
│   ├── prep/                截图前预处理（含 README 用的虚构数据）
│   ├── build/               图标生成、截图批量采集、打包卸载宏
│   └── audit/               验收审计
└── build/                  构建产物（不入库）
```

完整说明见 **[项目结构](docs/项目结构.md)**。

---

## 功能清单

### 已完成

| 模块 | 内容 |
| --- | --- |
| 界面框架 | 无边框窗口、可收起侧边栏、拖拽调宽、日志子窗口 |
| **外观** | **配色方案**（内置浅色/深色 + 用户 JSON 自定义方案，只覆盖颜色令牌）、**软件字体**、**控制台字体**（自定义字体名 + 自动回退链）、减弱动效；均跨窗口同步 |
| **首页** | 四项状态条、最近编辑/测试、环境异常提示、**开发者数据**（今日新增收益与下载、本月与上月、昨日与 14 日均） |
| 开发页 | 项目卡片、筛选搜索、新建/导入（**支持批量导入上级目录下的全部项目，已导入的自动跳过**）/配置/置顶/移除、右键菜单（含「通过 VSCode 打开」） |
| **模板页** | **内置模板（空白/物品/方块）、导入 zip 模板包、从已有项目生成、删除；新建项目改为从模板实例化** |
| 游戏页 | 版本扫描、状态判定、导入、设默认、移除、重新检查 |
| 开发测试 | 世界选择、新建世界、模组加载、启动游戏、单测试运行态互斥、停止 |
| 日志 | 进程管道日志、**按测试会话独立加载**（会话下拉、暂停/继续、流式窗口化）、噪音过滤、搜索（大小写 / 全字 / 正则三选项）、字体缩放 |
| 设置 | 账号、游戏、开发测试、外观、关于 |
| **登录** | 网易 URS 账号登录（SM4 信封 + RSA 密码 + VDF 证明）、447 风控内嵌验证窗口、DPAPI 加密保存登录凭据 |
| **下载游戏** | 服务发现、Cookie 换 MCS 令牌、版本清单、CDN 签名、Range 续传下载、解压、逐文件 MD5 校验、原子安装 |
| **模组热重载** | 游戏内按键（默认 F8）重载 MODSDK 脚本，物品栏 tip + 聊天框提示；辅助行为包随测试会话自动生成与回收 |
| **模板系统** | 项目统一从模板创建：内置三项 + 单 zip 导入 + 从已有项目反向生成；占位符替换覆盖目录名/文件名/文本内容，UUID 每次重生成 |
| **导出** | **项目导出**（行为包/资源包打成 zip）与**世界导出**（存档 zip，可选内嵌绑定项目的两个包）；共用弹窗、进度与排除范式，支持按 `.gitignore` 排除；日志保存走 `dialog.save-file` + `file:write-text` |
| **用 VS Code 打开项目** | 右键菜单一项：主进程 `shell:open-code` 拉起 VS Code。PATH 里没有 `code` 时查注册表找安装位置，仍失败则提示加 PATH / 更新 VS Code |

### 未实现

| 优先级 | 功能 | 阻塞点 |
| --- | --- | --- |
| P1 | 复制项目 | **菜单项已整项移除**，需 `project.duplicate` + manifest UUID 重写 |
| P2 | 多开与联机 | 需完整 RPC 协议 |
| P2 | 深度文件校验 | 安装期逐文件 MD5 已实现；缺「对已装版本重校验」入口 |

> 项目右键菜单现在**没有禁用项**了：「导出」本轮已实现，「复制」已整项移除。
> 「复制」则直接删掉了——与其留一个点不动的灰条，不如把这项从菜单里拿掉。

完整清单见 **[功能清单](docs/功能清单.md)**，登录与下载的实现契约与验证边界见 **[登录与下载](docs/登录与下载.md)**。

> **模组热重载**走的是「内核生成辅助行为包 + 游戏内执行 + 引擎内部接口」这条路线，而非最初规划的文件哈希轮询。生成、部署、注入、世界清单、回收已全链路验证；**游戏内按键的实际效果尚未实机验收**。实现见 **[热重载](docs/热重载.md)**，参考项目分析见 **[热重载实现分析](docs/MCDevHelper热重载实现分析.md)**。

> 登录与下载**尚未用真实开发者账号实机验收**：协议层已用假账号验证到「服务端返回业务错误而非协议错误」，447 验证窗口与下载安装链路已自测；**真实开发者账号的实机验收未留档、不可复现**，不计为已验收。详见上述文档第六节。

> **登录态已进内核，但没进游戏本体**：内核现在会把国内会话（`S_INFO`/`P_INFO` cookies）正确判为 `signed`，并在启动测试时往测试日志写一条「登录态：已使用账号 X 的凭据」或「登录态：未登录，测试使用本地占位凭据」，凭据来源从此**可观测**。但 token **尚未**写进 cppconfig 下发给游戏——`player_info.user_id` 仍是 0、`urs` 仍是空、`room_info` 仍是空对象，所以「游戏内是否用到账号身份」**未验证**。这是有意留白而非漏做：`room_info` 非空会让游戏走多人房间初始化并崩溃，接真凭据必须与联机功能一起设计。详见 [登录与下载](docs/登录与下载.md) 4.2.1。

> **首页开发者数据**复用登录态调用开发者平台数据概览接口。端点、尾斜杠行为、未登录响应形态、状态判定与 14 个字段名均已对齐真实接口探测与参考实现源码，并有 78 项纯 Node 自测；**同样待真实开发者账号实机验收**（依赖上述登录链路）。缺字段时显示「数据不可用」而不是填 0，避免把接口改版伪装成「收益为 0」。契约见 **[开发者数据](docs/开发者数据.md)**。
>
> **曾出现过「开发者数据模块不可用」**：`src/main` 按功能分目录后，接线层里的相对路径仍指向重构前的根目录，`loadOptional` 吞掉 `require` 失败并降级，于是功能整块失效而不崩溃。路径已改回真实目录（下载与开发者数据同属一处），并由 `tools/probe/probe-main-wiring.js` 把 `src/main` 全树的相对路径逐个解析一遍——路径写错现在在探针阶段就暴露成硬失败。详见 [开发者数据](docs/开发者数据.md) 3.3 节。

---

## 软件生命周期

三层进程，链式启动、各自管理退出：

```
Electron 主进程  ──spawn──▶  mcdev-core.exe  ──spawn──▶  Minecraft.Windows.exe
```

| 阶段 | 关键行为 |
| --- | --- |
| 应用启动 | 挂隐藏菜单 → 注册 IPC → 建窗口 → spawn 内核 → 等 `core.ready` → 拉取真实数据 |
| 内核未就绪 | 界面**降级运行**，不白屏，提示「业务内核未就绪」 |
| 单次调用 | 30 秒超时，超时 reject，前端弹提示 |
| 测试会话 | 起两个 TCP 服务 → 注入包 → 写 level.dat → 生成配置 → spawn 游戏 |
| 测试互斥 | 全局只允许一个会话；运行中开测弹窗锁表单、只留停止入口 |
| 测试停止 | 先关服务 → 等 3 秒让游戏自己退 → 超时才强杀 |
| 应用退出 | 拦下默认退出 → 关内核 stdin 让其停掉测试 → 等内核退出（最多 6 秒）→ 退出 |

完整说明见 **[软件生命周期](docs/生命周期.md)**。

---

## 打包与发行

### 工具选型

| 工具 | 结论 |
| --- | --- |
| **electron-builder**（采用） | NSIS 完整安装向导（可选安装目录）、免管理员、可控的 `extraResources` 与自定义卸载宏；`electronLanguages` 能直接砍掉 48.8 MB 的多余语言包 |
| electron-forge | Squirrel 走的是「装到用户目录 + 后台更新」的路子，卸载行为不够干净，且体积控制项少 |
| @electron/packager | 只产出目录，不做安装包与卸载器；NSIS 得另接一套 |

### 打包配置

配置写在 `electron-builder.yml`（单一来源，`package.json` 里不再放 `build` 段）：

| 项 | 值 | 为什么 |
| --- | --- | --- |
| 目标 | `nsis` / x64 / `oneClick: false` / `perMachine: false` | 完整安装向导（选范围、选目录）；每用户安装，免管理员 |
| `asar` + `compression: maximum` | — | 应用代码压进单文件，压缩等级拉满 |
| `electronLanguages` | `zh-CN` + `en-US` | Electron dist 带 55 个语言包共 48.8 MB，只留两个 |
| `files` | 显式白名单 | `docs/` `tools/` `core/src/` `build/` 一律不进安装包 |
| `extraResources` | `core/mcdev-core.exe` → `resources/core/`；`templates/` → `resources/templates/` | Rust 内核与模板都要**真实磁盘路径**：内核读不了 asar 内部 |
| `nsis.deleteAppDataOnUninstall` | **`false`**（显式） | 某些版本默认会删 AppData，必须覆盖 |
| `nsis.include` | `tools/build/uninstaller.nsh` | 卸载时只清 Electron 纯缓存目录 |

### 卸载行为

**会删**：安装目录、桌面与开始菜单快捷方式、卸载注册表项、`%APPDATA%\MCDevStudio\` 下的 Electron 纯缓存（`Cache`、`Code Cache`、`GPUCache`、`DawnCache`、`Crashpad` 等）。

**不会删**：用户的全部数据——项目、游戏列表、存档、登录凭据、模板、下载缓存、配置。

| 位置 | 内容 |
| --- | --- |
| `%LOCALAPPDATA%\MCDevStudio\` | `projects.json`、`games.json`、`worlds.json`、`templates.json`、`auth/`、`templates/`、`downloads/`、`config.json` |
| `%APPDATA%\MinecraftPE_Netease\` | 网易版自己的存档目录 |
| `%APPDATA%\MCDevStudio\` 下的 `Local Storage` / `Session Storage` / `Preferences` / `Local State` | 界面偏好等用户数据 |

卸载宏只删一张白名单里的缓存子目录，逐个判存在再删，任何一步失败都不阻断卸载；
最后那个 `RMDir "$APPDATA\MCDevStudio"` **不带 `/r`**，只在目录已空时才生效——
所以它不可能带走任何用户数据。

### 本地构建发行版

```powershell
# 1. 编译 Rust 内核（产物：core\target\release\mcdev-core.exe）
$env:TMP = "$PWD\build\_tmp"; $env:TEMP = $env:TMP
cargo build --release --manifest-path core\Cargo.toml

# 2. 打安装包
npx electron-builder --win --x64 --publish never

# 产物：build\dist\MCDevStudio-0.1.0-Setup.exe
```

完整说明见 **[打包与发行](docs/打包与发行.md)**。

---

## 前端规范

前端遵循桌面应用规范，核心约束：

| 约束 | 说明 |
| --- | --- |
| 字号阶梯 | 严格 4 种：12 / 13 / 15 / 20px，最小 12px |
| 描边 | 统一 0.5px |
| 强调色 | 全界面仅一种（松绿 `#2f6b52`） |
| 阴影 | 面板一律纯平，大阴影只给浮层 |
| 圆角 | 嵌套时按 `R_inner = max(0, R_outer - padding)` |
| 分隔符 | 禁用中点「·」，改用留白或 0.5px 细线（日志窗会话文案例外，见前端规范 §8.2） |
| 主题 | 深色模式字重下调一档（抵消光晕发胖） |
| 日志区 | 强制 LTR，等宽数字 |
| 应用图标 | 多尺度 ICO（7 个尺度）+ 标题栏品牌图，由 `tools/build/build-icons.py` 生成 |

### 验收门禁

| 检查 | 标准 | 工具 |
| --- | --- | --- |
| 阴影裁切 | `cut === 0` | `tools/audit/clip-audit.js` |
| 字号阶梯 | 只允许 12/13/15/20 | `tools/probe/probe-typography.js` |
| 无中点分隔符 | 全文无 `·` | 同上 |
| 横向溢出 | `overflowX === 0` | 同上 |
| 品牌图加载 | 63×63 自然尺寸、渲染 21×21 | `tools/probe/probe-brand.js` |

完整说明见 **[前端规范](docs/前端规范.md)**。

---

## 核心功能实现

只写结论，不写试错过程。

### 启动测试

**这是整个项目最复杂的部分**，分七步：

| 步骤 | 做什么 | 关键点 |
| --- | --- | --- |
| ① 起服务 | 日志 TCP + 启动器 RPC | **必须先监听再启动游戏**，否则游戏连不上会崩 |
| ② 注入包 | junction 到 `games\com.netease\` | 不是 `MinecraftPE_Netease\behavior_packs\` |
| ③ 写 level.dat | 世界参数进 NBT | 不是写 cppconfig |
| ④ 写包清单 | `world_behavior_packs.json` | **无 `netease_` 前缀** |
| ⑤ 生成配置 | 极简四段结构 | `room_info` 必须是空对象 |
| ⑥ 启动游戏 | 只传 `config=` / `loggingIP` / `loggingPort` | 不传 `dc_tag1`、不传 `errorlog` |
| ⑦ 清理 | 配置保留 30 秒后删除 | 游戏在启动约 13 秒后才读它 |

完整实现见 **[启动测试实现](docs/启动测试.md)**。

### 三条容易踩的规则

**1. 世界参数写 `level.dat`，不是 cppconfig**

cppconfig 里只放 `level_id` 指路，世界名、种子、游戏模式、作弊开关全部写进 `level.dat` 的 NBT。写错位置游戏会读到无效内存。

**2. 包目录是 `games\com.netease\`**

`%APPDATA%\MinecraftPE_Netease\behavior_packs\` 是**普通玩家**导入包的目录，开发者测试不读那里。

**3. `room_info` 必须是空对象**

`"room_info": {}` 可以，往里填内容（token / room_id / 任何字段）都会让游戏走多人房间初始化，然后崩。

### 应用图标

窗口与任务栏图标是**多尺度位图 ICO**，与界面内那套内联 SVG sprite 是两回事。

| 资产 | 路径 | 规格 |
| --- | --- | --- |
| 源图 | `assets/source-icon.png` | 1254×1254，**唯一权威来源**，随仓库入库 |
| ICO | `assets/icon.ico` | 16 / 24 / 32 / 48 / 64 / 128 / 256，RGBA，圆角透明 |
| 大图 | `assets/icon.png` | 512×512，圆角透明 |
| 品牌图 | `src/renderer/assets/brand.png` | 63×63（标题栏显示 21px），直角 |

换图：把新图存成 `assets/source-icon.png`，然后重跑脚本（要求源图为正方形）：

```powershell
python tools\build\build-icons.py
```

三个尺度层面的取舍：

- **源图必须入库**：源图原先只放在 Blender 工程目录，该目录被改过一次名（`MCDS图标` → `29 MCDS图标`），脚本默认路径当场失效。图片只存在仓库外，换机器或整理目录就会让资产生成断链。
- **七个尺度而不是一张**：Windows 在不同位置取不同尺度（16 任务栏、32 资源管理器、256 大图标视图），只给一张让系统自己缩，小尺寸会糊成色块。
- **圆角由脚本切，不是让系统加**：ICO 的 alpha 通道就是图标形状，Windows 不会替直角位图补圆角。不切的话任务栏上就是个生硬直角方块。半径还得分尺寸取（16px 取 19%），否则小图标上圆角看不出来。
- **品牌图不切圆角**：它放在已有 `border-radius` 的 21px 容器里，位图再切会叠出双重圆角。

完整规范见 **[前端规范](docs/前端规范.md)** 11.1 节。

---

## 文档索引

| 文档 | 内容 |
| --- | --- |
| [PRD2.md](docs/PRD2.md) | 产品需求 |
| [前端规范](docs/前端规范.md) | 前端规范、设计系统、验收记录 |
| [启动测试](docs/启动测试.md) | **启动测试完整实现** |
| [登录与下载](docs/登录与下载.md) | **P0 实现契约**：登录协议（SM4/RSA/VDF/447）与下载游戏（清单/签名/续传/校验/安装） |
| [开发者数据](docs/开发者数据.md) | **首页开发者数据**：接口契约、字段口径、验证边界 |
| [热重载](docs/热重载.md) | **模组热重载实现**：辅助行为包生成、按键链路、提示双通道、技术边界与验证情况 |
| [模板系统](docs/模板系统.md) | **模板系统实现契约**：包规范、占位符、UUID 重生成、内核 RPC、IPC 通道、前端形态与验证边界 |
| [导出功能](docs/导出功能.md) | **项目/世界导出实现契约**：手写 store 模式 zip、`.gitignore` 排除、`.part` → rename、进度与取消、验收边界 |
| [登录与下载实现分析](docs/mcdev_income登录与下载实现分析.md) | 参考项目 mcdev_income 的登录与下载实现分析 |
| [热重载实现分析](docs/MCDevHelper热重载实现分析.md) | **参考项目 MCDevHelper 的游戏内热重载完整实现**（三层架构、按键、IPC、五类资源） |
| [功能清单](docs/功能清单.md) | 功能清单与待办 |
| [项目结构](docs/项目结构.md) | 项目结构与模块职责 |
| [生命周期](docs/生命周期.md) | 进程生命周期 |
| [开发进度](docs/开发进度.md) | 当前进度摘要 |

---

## 许可

[MIT](LICENSE) © 2026 THXE

**字体不随软件分发。** 界面与控制台各自有一套默认回退链，取系统已安装的第一个可用字体；
仓库与安装包均不含字体文件。链上的 JetBrains Mono、Cascadia 系列若在用户机器上存在，
各自受 SIL Open Font License 1.1 约束，与本项目许可相互独立。

| 用途 | 默认回退链 |
| --- | --- |
| 软件字体 | Segoe UI Variable Text → Segoe UI → PingFang SC → Microsoft YaHei UI → Microsoft YaHei → system-ui → sans-serif |
| 控制台字体 | JetBrains Mono → Cascadia Mono → Cascadia Code → Consolas → Courier New → monospace |

两套都可以在「设置 → 外观」里填自己的首选字体名（逗号分隔多个候选），
软件会自动把内置回退链接在后面，因此首选字体没装时界面仍然可读。

**配色方案可以用纯 JSON 自定义**：把文件放进 `%LOCALAPPDATA%\MCDevStudio\themes\`，
文件名即方案 id，只允许覆盖颜色令牌（字号、圆角、阴影、尺寸、字体不在白名单内）。
格式与白名单见 [前端规范 §3.5.3](docs/前端规范.md)。
