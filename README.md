<div align="center">
  <img src="assets/icon.png" width="120" alt="MCDevStudio 图标">
  <h1>MCDevStudio</h1>
  <p>你的最后一个《我的世界》网易基岩版开发工具<strong></strong>
  <p>用 Electron + Rust 构建软件解决《我的世界》网易基岩版ADDON开发中最常用的需求，清新的web界面会令你耳目一新 </p>
  <p>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-yellow.svg" alt="License: MIT"></a>
    <a href="https://github.com/THXE/MCDevStudio/releases"><img src="https://img.shields.io/badge/Release-0.2.0-2ea44f" alt="Release 0.2.0"></a>
    <img src="https://img.shields.io/badge/Electron-45.4.1-47848F?logo=electron&logoColor=white" alt="Electron 45.4.1">
    <img src="https://img.shields.io/badge/Rust-1.97.1-000000?logo=rust&logoColor=white" alt="Rust 1.97.1">
    <img src="https://img.shields.io/badge/Windows-10%20%7C%2011-0078D4?logo=windows&logoColor=white" alt="Windows 10 / 11">
  </p>
  <a href="https://github.com/THXE/MCDevStudio/releases/download/v0.2.0/MCDevStudio-0.2.0-Setup.exe" 
   style="color: #2b8eff; text-align: center; display: block; text-decoration: underline;">
  Windows最新版安装包下载
  </a>
</div>



---

## 目录

- [下载安装](#下载安装)
- [界面](#界面)
- [技术栈](#技术栈)
- [开发依赖](#开发依赖)
- [快速开始](#快速开始)
- [项目结构](#项目结构)
- [CLI](#cli)
- [AI Skill](#ai-skill)
---

## 下载安装

**[ 下载 MCDevStudio 0.2.0（Windows .exe 安装包）](https://github.com/THXE/MCDevStudio/releases/tag/v0.2.0)**

| 项 | 说明 |
| --- | --- |
| 适配系统 | Windows 10 / 11 x64 |
| 安装包 | `MCDevStudio-0.2.0-Setup.exe` |
| 数据目录 | `%LOCALAPPDATA%\MCDevStudio\`（配置、项目、游戏列表、模板、登录凭据、下载缓存） |
| 卸载 | 运行安装目录下的`Uninstall.exe`，**卸载只删程序本体，项目、存档、游戏、登录凭据一律保留**（可以自行删除`%LOCALAPPDATA%\MCDevStudio\`） |

> **Dve**：游戏存档本身在网易版自己的目录（`%APPDATA%\MinecraftPE_Netease\`）， 与本软件无关，卸载程序不会删除。项目目录均为用户手动配置不会删除。

---

## 界面

> **亮色**

<table>
  <tr>
    <td colspan="2" align="center">
      <img src="assets/screenshots/home.png" width="92%" alt="首页"><br>
      <sub><b>首页</b></sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="assets/screenshots/dev.png" alt="开发页"><br>
      <sub><b>开发</b></sub>
    </td>
    <td width="50%" align="center">
      <img src="assets/screenshots/templates.png" alt="模板页"><br>
      <sub><b>模板</b></sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="assets/screenshots/game.png" alt="游戏页"><br>
      <sub><b>游戏</b></sub>
    </td>
    <td width="50%" align="center">
      <img src="assets/screenshots/settings.png" alt="设置页"><br>
      <sub><b>设置</b></sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="assets/screenshots/modal-newproject.png" alt="新建项目弹窗"><br>
      <sub><b>新建项目</b></sub>
    </td>
    <td width="50%" align="center">
      <img src="assets/screenshots/modal-test.png" alt="开发测试弹窗"><br>
      <sub><b>开发测试</b></sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="assets/screenshots/settings-about.png" alt="关于页"><br>
      <sub><b>关于</b></sub>
    </td>
    <td width="50%" align="center">
      <img src="assets/screenshots/log.png" alt="测试日志窗"><br>
      <sub><b>测试日志</b></sub>
    </td>
  </tr>
</table>

---


## 技术栈

| 层 | 技术 | 版本 |
| --- | --- | --- |
| 界面框架 | Electron | ^45.4.1 |
| 前端 | 原生 HTML + CSS + ES Module | — |
| 业务内核 | Rust | 1.97.1（`x86_64-pc-windows-gnu`） |
| 进程通信 | stdio + JSON-RPC 2.0 | — |
| 数据格式 | JSON） / NBT | — |


**Q1 为什么 Rust 编译成sidecar？**

故障隔离、异步、方便打包、便于测试。

**Q2 为什么前端不用框架？**

没必要。

**Q3 为什么不用Cargo包而是自己构建？**

cargo 连不上。

---

## 开发依赖

| 依赖 | 用途 | 验证命令 |
| --- | --- | --- |
| Node.js ≥ 18 | 运行 Electron | `node -v` |
| Rust ≥ 1.70 | 编译业务内核 | `rustc --version` |

**安装依赖**

```powershell
npm install
```

**编译Rust内核**

```powershell
$env:TMP = "$PWD\build\_tmp"
$env:TEMP = $env:TMP
New-Item -ItemType Directory $env:TMP -Force | Out-Null

cargo build --release --manifest-path core\Cargo.toml
```

**运行测试**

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

---

## 快速开始

```powershell
# 装依赖
npm install electron

# 编译内核
$env:TMP = "$PWD\build\_tmp"; $env:TEMP = $env:TMP
New-Item -ItemType Directory $env:TMP -Force | Out-Null
cargo build --release --manifest-path core\Cargo.toml

node node_modules\electron\cli.js .
```

## 项目结构

```
MCDevStudio/
├── main.js                 Electron 主进程入口
├── preload.js              contextBridge 暴露
├── package.json
├── electron-builder.yml    打包配置（唯一来源）
├── assets/                 应用图标与文档素材
├── core/                   核心
│
├── templates/                  内置模板
├── src/
│   ├── main/                   主进程
│   └── renderer/               前端
│
├── docs/                   文档
├── tools/                  开发期自动化脚本（含各模块自测与探针）
└── build/                  构建产物
```

---


---

## CLI

桌面版之外，MCDevStudio 还提供一个**独立的命令行产品 `mcdve`**：Rust 原生单文件，
不需要 Electron / Node.js / 桌面版，和桌面版共享同一套数据目录
（`%LOCALAPPDATA%\MCDevStudio\`：项目、游戏、世界、模板、配置、登录态）。

<br>

**怎么拿到**

| 方式 | 说明 |
| --- | --- |
| 便携包 | 同一 Release 里的 `mcdve-1.0.0-portable.zip`（内含 `mcdve.exe` + `templates/` + 说明），解压即用，**不写任何环境变量** |
| 安装包自带 | `<安装目录>\resources\bin\mcdve.exe`，安装向导可选「加入 PATH」 |
| 自己编译 | `cargo build --release --manifest-path cli\Cargo.toml` |

<br>

**第一次用**

```powershell
.\mcdve.exe doctor      # 环境自检：数据目录 / 注册表 / 账号 / 模板 / 权限 / AI Skill / PATH
.\mcdve.exe --help
```

```
① mcdve project create --name MyAddon --namespace my_addon --template blank
② mcdve dev test MyAddon            # 前台开测，实时打日志；Ctrl+C 停止
③ 改脚本后：mcdve dev reload         # 热重载（结果看日志里 [MCDevHotReload] ok）
④ mcdve dev logs --follow / mcdve dev status / mcdve dev stop
```

<br>

**命令面**

| 域 | 子命令 |
| --- | --- |
| `project` | `list` `create` `import` `info` `export` `remove` `pin` `unpin` `open` |
| `game` | `list` `info` `import` `set-default` `refresh` `remove` `open` |
| `world` | `list` `create` `info` `export`（全部需要 `--project`） |
| `dev` | `test` `status` `logs` `stop` `reload` |
| `config` | `list` `get` `set` `reset` `path` |
| `auth` | `status` `logout` |
| `template` | `list` `info` `install`（目录） `remove` |
| `doctor` | 环境诊断（12 项） |

- **机器可读**：所有命令支持 `--format json`，stdout 只有一个 `{success,data,error}` 对象，诊断信息走 stderr。
- **稳定退出码**：`0` 成功、`1` 通用、`2` 参数、`3` 不存在、`4` 冲突、`5` 权限、`7` 配置、`8` 用户取消、`9` 进程启动失败。
- **隔离**：`--data-dir <目录>` 用一份独立数据，不会碰你真实的项目与存档。
- **明确的不支持**：`game download`（下载在桌面版）、`auth login`（授权链路只在桌面版）、`template install <zip>`（只收已解压目录）。

> 完整契约（命令面、输出协议、任务宿主模型、能力边界、验证记录）见 [docs/CLI.md](docs/CLI.md)。

---

## AI Skill

安装程序可以顺带装一个 **AI 助手用的 skill：`mcne-modsdk-test`**。
它不是给软件用的，而是让 Claude Code / Codex / Pi / ZCode 这类编码助手**知道怎么用 `mcdve`**
把「改代码 → 开测 → 看日志 → 热重载」的闭环跑起来——包括什么时候该用前台、什么时候该看哪条日志、
CLI 哪些事做不到（别让 AI 去瞎试）。

<br>

**安装**

| 方式 | 做法 |
| --- | --- |
| 安装向导 | 「AI 助手扩展」页勾选，并选择要给哪些助手装（Pi / Codex / Claude Code / ZCode / 通用） |
| 静默安装 | `MCDevStudio-0.2.0-Setup.exe /S /SKILL=auto`（还可 `/SKILL=offline|npx|off`、`/SKILLAGENTS=pi,claude-code`、`/PATH=auto|yes|no`） |
| 在线手动 | `npx skills add THXE/MCDevStudio --skill mcne-modsdk-test -g`（需 Node.js 与网络） |
| 离线手动 | 把仓库 `skills\mcne-modsdk-test\` 复制到 `%USERPROFILE%\.agents\skills\`，并把正文里的 `{{MCDVE}}` 换成 `mcdve` 或 CLI 绝对路径 |

安装器的策略是**在线优先、失败自动回退离线**（在线安装永远不阻塞软件安装）；
离线只写 `%USERPROFILE%\.agents\skills\`，勾了 Claude Code / ZCode 时会提示其专属目录需手动复制。

<br>

**各助手读哪里**

| 助手 | 全局 skill 目录 |
| --- | --- |
| Pi / Codex / 通用 | `%USERPROFILE%\.agents\skills\` |
| Claude Code | `%USERPROFILE%\.claude\skills\` |
| ZCode | `%USERPROFILE%\.zcode\skills\` |

<br>

**版本对照**

| 组件 | 版本 | 说明 |
| --- | --- | --- |
| MCDevStudio（桌面 + 安装包） | 0.2.0 | 本 Release |
| mcdve（CLI） | 1.0.0 | 随安装包分发，另有便携包 |
| mcne-modsdk-test（AI skill） | 1.0.0 | `compatibility: 需要 mcdve >= 1.0.0` |

<br>

**验证装好了**

```powershell
mcdve doctor            # 看「AI Skill」一项：显示装了几处、版本多少
npx skills ls -g        # 在线安装方式可直接列出
```

`mcdve doctor` 里「AI Skill」未安装时是 `[SKIP]`（不打扰），装了但版本要求高于本机 CLI 才会 `[WARN]`。

> 实现契约（包结构、两条安装路径、静默参数、doctor 检查、验收边界）见 [docs/AI-Skill.md](docs/AI-Skill.md)。

---

## 许可

[MIT](LICENSE) © 2026 THXE

**字体不随软件分发。** 界面与控制台各自有一套默认回退链，取系统已安装的第一个可用字体；
仓库与安装包均不含字体文件。链上的 JetBrains Mono、Cascadia 系列若在用户机器上存在，
各自受 SIL Open Font License 1.1 约束，与本项目许可相互独立。

| — | 默认回退链 |
| --- | --- |
| 软件字体 | Segoe UI Variable Text → Segoe UI → PingFang SC → Microsoft YaHei UI → Microsoft YaHei → system-ui → sans-serif |
| 控制台字体 | JetBrains Mono → Cascadia Mono → Cascadia Code → Consolas → Courier New → monospace |

两套都可以在「设置 → 外观」里填自己的首选字体名（逗号分隔多个候选），
软件会自动把内置回退链接在后面，因此首选字体没装时界面仍然可读。

**配色方案可以用纯 JSON 自定义**：把文件放进 `%LOCALAPPDATA%\MCDevStudio\themes\`，
文件名即方案 id，只允许覆盖颜色令牌（字号、圆角、阴影、尺寸、字体不在白名单内）。
格式与白名单见 [前端规范 §3.5.3](docs/前端规范.md)。
