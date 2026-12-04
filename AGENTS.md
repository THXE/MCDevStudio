# AGENTS.md

## 开发规范

1. **文档目录**
   - 项目文档统一写入 `docs/` 目录。
   - 文档应使用 Markdown 格式编写。

2. **文档同步**
   - 文档必须保持最新状态。
   - 修改代码时必须同步修改相关文档。
   - 也可以在完成开发目标后统一更新文档，但不得长期遗留过期文档。

3. **开发前阅读规范**
   - 开发前必须先阅读根目录下的 `README.md`。
   - 根据本次开发内容，阅读 `docs/` 中对应的规范文件。
   - 例如：涉及 UI 开发时，必须先阅读 `docs/前端规范.md`。

4. **修改前检查仓库状态**
   - 修改代码前务必检查仓库状态，确认当前工作区变更情况，避免覆盖或误提交他人修改。

5. **优先复用已有实现**
   - 实现代码前，先根据本次要实现的具体内容，检查项目中是否已有相关实现。
   - 如果已有相关实现，应优先直接复用。
   - 如需调整，应在原有实现基础上进行改造，使其符合接口规范后再引用。

## 动手前必读

MCDevStudio 是一款专为《我的世界》网易版开发者打造的轻量级工具

技术栈：Rust + Electron + HTML、CSS、JS

设计理念：

简单
低开销
可控、可预期
软件自身的状态（配置、注册表、登录凭据、下载缓存、模板）仅写入单一目录 %LOCALAPPDATA%\MCDevStudio\；临时文件仅写入系统临时目录 %Temp%，遵循最小权限与安全的软件设计原则。

一处必要的例外：下载安装的暂存区必须与目标游戏目录同卷，否则无法用 rename 保证「要么全装好、要么完全没装」的原子性（跨卷 rename 会退化成复制+删除，中途失败会留下半装状态）。因此暂存区落在用户选择的游戏安装根目录下（`.game-install-*` 前缀），而非 %LOCALAPPDATA%\MCDevStudio\ 内——这是安装流程的原子性要求，属于业务写入而非软件状态。启动测试对游戏目录的写入（level.dat、包清单、辅助包）同理，是游戏只认这些位置的业务必需，不计入软件状态的写入范围。系统临时目录只用于一次性、无需原子的中间产物。

不要读.temp这个目录，其是与本项目无关的其它项目

## 文档索引

| 文档 | 内容 |
| --- | --- |
| [PRD2.md](docs/external/PRD2.md) | 产品需求 |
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


> README.md是给人读的不要乱动，开发相关就写AGENTS.md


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


## 打包与发行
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
