# MCDevStudio 实现文档（初版设计）

> 配套文档：[PRD2.md](PRD2.md)、[README](../README.md)

> [!WARNING]
> **本文是立项初期的设计稿，部分内容已被实际实现取代。**
>
> 以下章节的结论已经过时，请以实际实现文档为准：
>
> | 本文内容 | 实际实现 |
> | --- | --- |
> | §7 启动测试（`test.cppconfig`） | 改为 `launch_config.cppconfig` + 世界参数写 `level.dat`，见 [LAUNCH.md](LAUNCH.md) |
> | §6.4 模组注入路径 | 改为 `games\com.netease\`，见 [LAUNCH.md](LAUNCH.md) |
> | §8 日志通道 | 已实现进程管道 + TCP，见 [LAUNCH.md](LAUNCH.md) |
>
> 保留本文是为了记录**当初的设计思路**，其中架构分层、协议约定、存储设计仍然有效。

---

## 0. 关键决策记录

在写代码之前先定下的几件事，后面所有设计都基于此。

| # | 决策 | 理由 |
| --- | --- | --- |
| 1 | Rust 编译成 **sidecar 可执行文件**，Electron 通过 stdio + JSON-RPC 调用 | 职责清晰：Electron 只管界面渲染，Rust 管全部业务逻辑。Rust 崩溃不会拖垮界面，跨语言边界干净 |
| 2 | 热重载键改为**单个 F 键**（默认 F8） | 游戏侧 `OnKeyPressInGame` 只给单个键码，组合键要软件自己维护修饰键状态，且按 R 会同时触发游戏原有 `transform` 功能 |
| 3 | 447 安全验证用**内嵌 BrowserWindow** 加载官方页面 | 网易的实人机验证是滑块/点选图形，无法用输入框替代，纯 HTTP 也过不去 |
| 4 | 热重载提示用 **`NotifyOneMessage`** 发到聊天框 | 服务端 API `server.component.msgCompServer`，可直接指定玩家与颜色 |
| 5 | 测试存档**直接写入真实 `minecraftWorlds`** | PRD 明确要求；代价是要处理多版本串档与污染问题（见 §7.4） |

### 待用户在实施时确认的开放项

以下项 PRD 未定，本文给出建议方案，标 ⚠️ 的需要拍板：

| 项 | 建议 |
| --- | --- |
| ⚠️ 项目「配置」菜单具体配什么 | 见 §6.5，暂定：默认游戏版本、默认世界、默认模组组 |
| ⚠️ 项目「导出」格式 | 建议 zip（保留目录结构），世界导出也用 zip |
| ⚠️ 模板系统 | 未设计，一期只留空下拉框 |
| ⚠️ 模组组（「加载模组」里的"用户配置好的模组项目"） | 需要独立概念，见 §6.4 |

---

## 1. 总体架构

```
┌─────────────────────────────────────────────────────────┐
│  Electron 主进程 (main.js)                               │
│  ├─ 窗口管理、菜单、对话框                                │
│  ├─ BrowserWindow（主窗口 / 日志窗口 / 447 验证窗口）      │
│  └─ SidecarClient ──────────────┐                        │
└──────────────────────────────────┼───────────────────────┘
                                   │ stdio (JSON-RPC 2.0)
┌──────────────────────────────────▼───────────────────────┐
│  mcdev-core.exe (Rust sidecar)                           │
│  ├─ JSON-RPC 服务端                                      │
│  ├─ 业务模块                                             │
│  │   ├─ auth      登录、令牌、447                       │
│  │   ├─ game      游戏版本扫描、导入、校验               │
│  │   ├─ download  版本清单、下载、解压、安装             │
│  │   ├─ project   项目管理、模板                         │
│  │   ├─ world     世界注册表、导出                       │
│  │   ├─ launch    启动测试、配置生成                     │
│  │   ├─ log       日志服务器、过滤                       │
│  │   └─ reload    热重载桥接                             │
│  └─ 状态存储 %LOCALAPPDATA%\MCDevStudio\                │
└──────────────────────────────────────────────────────────┘
                                   │ 子进程 + TCP
┌──────────────────────────────────▼───────────────────────┐
│  Minecraft.Windows.exe（测试游戏）                        │
└──────────────────────────────────────────────────────────┘
```

### 为什么用 sidecar 而不是 napi-rs

- Rust 进程所有业务状态都在自己内存里，Electron 重载/崩溃不影响正在跑的游戏
- 调用是异步的，不会阻塞 Electron 主线程
- 打包简单：`extraResources` 放一个 exe 就行
- 代价：每次调用有 JSON 序列化开销，但这个量级（毫秒）对业务完全够用

### 进程生命周期

```
Electron 启动
  → fork mcdev-core.exe
  → 等待 core 发送 { method: "ready" }
  → 界面可用

Electron 退出
  → 发送 { method: "shutdown" }
  → 等 3 秒
  → 若未退出则 kill
  → 同时确保已启动的游戏进程被清理
```

---

## 2. 目录结构

```
MCDevStudio/
├── package.json
├── main.js                      Electron 主进程入口
├── preload.js                   contextBridge 暴露 API
├── index.html                   主窗口界面
│
├── src/                         Electron 侧
│   ├── main/
│   │   ├── window.js            主窗口创建
│   │   ├── logWindow.js         日志子窗口
│   │   ├── captchaWindow.js     447 验证窗口
│   │   ├── sidecar.js           sidecar 进程管理与 JSON-RPC 客户端
│   │   ├── ipc.js               渲染进程 ↔ sidecar 的转发
│   │   └── dialog.js            文件/目录选择
│   ├── renderer/
│   │   ├── app.js               界面路由与状态
│   │   ├── api.js               对 window.mcdev 的封装
│   │   ├── pages/
│   │   │   ├── home.js
│   │   │   ├── develop.js
│   │   │   ├── game.js
│   │   │   └── settings.js
│   │   ├── modals/
│   │   │   ├── login.js
│   │   │   ├── newProject.js
│   │   │   ├── devTest.js
│   │   │   ├── newWorld.js
│   │   │   ├── importGame.js
│   │   │   └── downloadGame.js
│   │   └── components/          卡片、表单、Tooltip 等
│   └── shared/
│       └── protocol.js          JSON-RPC 方法名常量
│
├── core/                        Rust sidecar
│   ├── Cargo.toml
│   ├── src/
│   │   ├── main.rs              stdio 循环
│   │   ├── rpc/                 JSON-RPC 分发
│   │   ├── config.rs            配置与路径
│   │   ├── error.rs
│   │   ├── auth/                登录
│   │   ├── game/                游戏版本
│   │   ├── download/            下载安装
│   │   ├── project/             项目
│   │   ├── world/               世界
│   │   ├── launch/              启动测试
│   │   ├── log/                 日志
│   │   └── reload/              热重载
│   └── res/
│       ├── py_reload/           热重载辅助包（Python）
│       └── log_capture/         日志插桩（Python）
│
└── build/                       构建产物（不入库）
    ├── debug/
    └── release/
```

---

## 3. 通信协议

### 3.1 传输层

**stdio + 按行分隔的 JSON-RPC 2.0**。

```
Electron → core:  { "jsonrpc": "2.0", "id": 1, "method": "game.list", "params": {} }\n
core → Electron:  { "jsonrpc": "2.0", "id": 1, "result": {...} }\n
```

**为什么不用 HTTP**：sidecar 是本机临时进程，开端口要处理防火墙、端口冲突、被扫描。stdio 零配置。

**为什么按行分隔**：JSON 本身不含裸换行，按 `\n` 切分最省事。

### 3.2 消息类型

| 类型 | 方向 | 格式 |
| --- | --- | --- |
| 请求 | Electron → core | 带 `id`，等响应 |
| 响应 | core → Electron | 带相同 `id` |
| 通知 | core → Electron | 无 `id`，单向推送 |

### 3.3 错误约定

```json
{
  "jsonrpc": "2.0", "id": 1,
  "error": { "code": 1, "message": "面向用户的中文提示", "data": { "kind": "AuthExpired" } }
}
```

`code` 用固定枚举，`message` 直接给用户看，`data.kind` 给前端做分支判断。

| code | kind | 含义 |
| --- | --- | --- |
| 1 | `InvalidParam` | 参数错误 |
| 2 | `NotFound` | 资源不存在 |
| 3 | `Conflict` | 状态冲突 |
| 4 | `AuthRequired` | 需要登录 |
| 5 | `AuthExpired` | 登录过期 |
| 6 | `AuthChallenge` | 需要 447 验证 |
| 7 | `Network` | 网络错误 |
| 8 | `Io` | 文件系统错误 |
| 9 | `Unsupported` | 环境不支持 |
| 10 | `Internal` | 内部错误 |

### 3.4 方法清单（完整）

```
── 系统 ──
core.ready            (通知) core 启动完成
core.shutdown         请求退出
core.status           获取运行时状态（是否在测试、是否在下载）

── 登录 ──
auth.status           当前登录态
auth.login            账号密码登录  ← 可能返回 AuthChallenge
auth.challenge.submit 提交 447 验证结果
auth.refresh          手动刷新
auth.logout           退出登录
auth.user             获取用户信息（头像、昵称、开发者 ID）

── 游戏 ──
game.list             列出已配置游戏
game.import           导入已有目录
game.remove           移除配置（不删文件）
game.setDefault       设置默认版本
game.refresh          重新检查完整性
game.openFolder       打开目录
game.config           读取/设置全局游戏配置

── 下载 ──
download.versions     获取可下载版本列表
download.start        开始下载
download.cancel       取消
download.status       当前进度（也通过通知推送）

── 项目 ──
project.list          项目列表
project.create        新建
project.import        导入
project.remove        移除
project.delete        删除
project.pin           置顶/取消
project.duplicate     复制
project.export        导出
project.openFolder    打开目录
project.openVSCode    用 VSCode 打开

── 世界 ──
world.list            某项目绑定的世界
world.create          新建世界
world.export          导出世界
world.remove          从绑定列表移除

── 测试 ──
test.launch           启动测试
test.stop             停止测试
test.status           运行状态

── 日志 ──
log.subscribe         开始接收日志（通知推送）
log.unsubscribe
log.history           历史日志
log.save              保存到文件

── 热重载 ──
reload.trigger        手动触发
reload.status         桥接状态
```

---

## 4. 存储设计

### 4.1 目录布局

```
%LOCALAPPDATA%\MCDevStudio\
├── config.json                 全局配置
├── auth\
│   ├── credentials.dat         DPAPI 加密的凭据
│   └── session.json            会话信息（不含密码）
├── projects.json               项目注册表
├── worlds.json                 世界注册表
├── modgroups.json              模组组
└── logs\
    └── core-YYYYMMDD.log       sidecar 自身日志
```

**PRD 要求「仅操作单一目录」**：这里只有软件自己的状态。用户的游戏文件在用户配置的目录，游戏运行数据在游戏的固定位置——这两处是业务必需，不属于"软件数据"。

### 4.2 全局配置

```jsonc
{
  "version": 1,
  "gameInstallRoot": "D:\\MinecraftPE_Netease",   // 下载根目录
  "defaultGameId": "3.10.0.448891",               // 默认游戏版本
  "autoCheckGames": true,
  "hotReloadKey": 119,                            // F8
  "theme": "light"
}
```

### 4.3 项目注册表

```jsonc
{
  "version": 1,
  "projects": [
    {
      "id": "2597ddc9-4f03-4434-ae05-246f2d48837c",
      "displayName": "显示名字",
      "folderName": "项目名字",
      "namespace": "th",
      "path": "C:\\Users\\Administrator\\Desktop\\项目名字",
      "type": "mod",                    // mod | map
      "template": "",                   // blank | item | block
      "pinned": false,
      "updatedAt": "2026-11-25T05:29:56Z",
      "packs": [
        {
          "kind": "resource",           // modules[0].type === 'resources' → resource
          "uuid": "资源包 header.uuid"
        },
        {
          "kind": "behavior",           // modules[0].type === 'data' | 'script' → behavior
          "uuid": "行为包 header.uuid"
        }
      ],
      "gameId": null,                   // null 表示用全局默认
      "lastWorldId": "mcdev_test_04664c9dedd8b8a8987f6f3a24000f92"
    }
  ]
}
```

**`packs` 只记录 `kind` 与 `uuid`**：类型由 `manifest.json` 的 `modules[0].type` 判定，uuid 取 `header.uuid`。目录名不入库——注入时按 uuid 反查目录，用户重命名包目录也不会让注册表失配。

**同类包只允许一个**：项目目录下出现两个及以上行为包或两个及以上资源包时，导入直接失败并报出数量与 uuid，不做「挑一个」的静默兜底。`modules[0].type` 不属于 `data`/`script`/`javascript`/`resources`/`resource` 的目录不算包，也不参与计数。

**为什么注册表单独存而不写进项目目录**：项目目录可能是用户从别处拷来的、可能只读、可能被 git 管理。软件状态不该污染用户代码。

### 4.4 世界注册表

```jsonc
{
  "version": 1,
  "worlds": [
    {
      "levelId": "mcdev_test_a1b2c3...",
      "projectId": "uuid",              // 属于哪个项目
      "displayName": "螃蟹开发测试",
      "gameId": "3.10.0.448891",        // 创建时的游戏版本
      "createdAt": "2026-11-22T...",
      "lastPlayedAt": "2026-11-22T...",
      "worldType": 1,                   // 1 无限 2 超平坦
      "seed": ""
    }
  ]
}
```

**注意**：世界文件实际在 `%APPDATA%\MinecraftPE_Netease\minecraftWorlds\<levelId>\`，注册表只记录元信息。

### 4.5 模组组

PRD 说「加载模组」里可以选「用户配置好的模组项目」。这是一个需要独立建模的概念。

```jsonc
{
  "version": 1,
  "groups": [
    {
      "id": "uuid",
      "name": "常用组合",
      "packs": [
        { "name": "OtherMod", "path": "D:\\MCProjects\\OtherMod" }
      ]
    }
  ]
}
```

**语义**：一个"模组组"是若干**外部模组项目**的集合，测试当前项目时一起加载。

---

## 5. 登录实现

### 5.1 三段流程

```
① URS 账号登录
   POST https://dl.reg.163.com/dl/zj/mail/l
   密码处理：RSA 公钥加密 → SM4 加密 → pow 签名
   返回：Set-Cookie 若干

② 换取游戏令牌
   POST https://mc-launcher.webapp.163.com/users/refresh_mcs_user_token
   Header: Cookie（第①步的结果）
   返回：user_id / token / expired_at

③ 447 安全验证（条件触发）
   第①步返回 ret=447 时进入
   打开 BrowserWindow 加载官方验证码页面
   用户在窗口内完成验证
   拦截 Cookie 写回
```

### 5.2 447 验证窗口

```
Electron 主进程
  → new BrowserWindow({ width: 480, height: 640, webPreferences: { partition: 'persist:captcha' } })
  → 加载官方验证页面
  → 监听 session.cookies 变化
  → 检测到目标 Cookie（如 NTES_SESS / P_INFO）后：
      1. 收集该 partition 的全部 Cookie
      2. 关闭窗口
      3. 通过 IPC 把 Cookie 交给 sidecar
      4. sidecar 继续登录
```

**超时**：3 分钟未完成则关闭窗口并报错（对齐原项目行为）。

**为什么用独立 partition**：隔离 Cookie，不污染主窗口。

### 5.3 凭据存储

**密码不保存**（PRD 13.2 明确要求）。保存的是：

```
credentials.dat  =  DPAPI 加密的 { cookie, token, userId, expiresAt }
```

DPAPI 用 Rust 的 `windows` crate 调 `CryptProtectData`，绑定当前用户账户。

**刷新策略**：会话在到期前 12 小时自动刷新。刷新失败转「登录过期」态，不删本地数据。

---

## 6. 业务模块实现

### 6.1 游戏版本扫描

**扫描逻辑**：

```
输入：游戏安装根目录（用户配置）或单个版本目录（导入）
对每个子目录：
  1. 目录名必须是版本号格式 ^\d+(\.\d+){1,5}$
  2. 必须存在 Minecraft.Windows.exe
  3. 必须存在 patch.json
  4. 读取 patch.json 的 md5 字段数，作为文件数参考
→ 判定为「可用」
```

**状态判定**：

| 状态 | 条件 |
| --- | --- |
| 可用 | 三项齐全 |
| 缺失文件 | 目录存在但缺 exe 或 patch.json |
| 配置异常 | 目录不存在或无权限 |

**完整性检查分级**：

- **快速检查**（默认）：只验 exe 和 patch.json 存在 + exe 大小
- **深度校验**（手动触发）：逐文件 MD5，15 GB 需要数分钟，必须有进度条

PRD 说「启动软件时检查」，默认走快速检查。深度校验由用户点「刷新」时选择。

**客户端类型识别**：

```rust
// 用于限制渲染引擎下拉框
enum ClientType { OpenGl, Haldra }

// 判定依据（按优先级）
1. patch.json 里的 url 含 "haldra" / "renderdragon" → Haldra
2. 版本号在官方清单里标记为 *_haldra_x64 → Haldra
3. 否则 OpenGl
```

**关键**：PRD 6.2 的「渲染引擎」下拉框，如果游戏是 OpenGL 客户端，选渲染龙会起不来。**UI 上要按 clientType 禁用选项**。

### 6.2 下载与安装

**九步流程**（与之前调研一致）：

```
① 检查登录态
② 检查目录权限 + 磁盘剩余空间（需 ≥ 包大小 × 2.2）
③ 下载 patch.json（带 MD5 校验）      → %Temp%\mcdev-dl\
④ 解析清单，确认含 Minecraft.Windows.exe
⑤ 下载 ZIP（断点续传）                → %Temp%\mcdev-dl\
⑥ 解压到 %Temp%\mcdev-stage-<rand>\
   剥掉外层构建目录
⑦ 逐文件 MD5 校验 + 白名单删多余文件
⑧ 写 patch.json + .mcdev-game.json
⑨ 移动到 <安装根>\<版本号>\
   目标已存在 → 报错，不覆盖
```

**为什么临时文件在 %Temp%**：PRD 11 明确要求。而且解压在 temp 里失败不会留下半个安装。

**原子性**：

```
%Temp%\mcdev-stage-xxx\  完整校验后
  → rename 到 <根>\<版本>\

同一卷 rename 是原子的。跨卷（temp 在 C，安装目录在 D）要：
  1. 复制到 <根>\.mcdev-tmp-<rand>\
  2. 校验通过后 rename
  3. 失败则删掉临时目录
```

**取消**：设置取消标志，下载循环与解压循环每 N 次检查一次，抛错后清理。

### 6.3 项目扫描与识别

**项目目录结构**（网易 ModSDK 标准）：

```
<项目>/
├── behavior_pack/            或任意名字
│   ├── manifest.json         ← 识别依据
│   ├── pack_icon.png
│   └── <脚本目录>/
│       ├── __init__.py
│       └── modMain.py
└── resource_pack/
    ├── manifest.json
    └── pack_icon.png
```

**识别方式**：递归找 `manifest.json`，读 `header.uuid` 和 `header.name`。

**一个项目可能有多个包**（行为包 + 资源包，或多组）。分组规则：

```
按 manifest 所在目录的父目录分组
若两个包在同一父目录下 → 同一项目
```

**新建项目**：按模板生成骨架。

```
模组模板（basic）
├── behavior_pack/
│   ├── manifest.json          uuid 随机生成，name = 作品名称
│   └── <namespace>Script/
│       ├── __init__.py        空
│       └── modMain.py         最小可运行骨架
└── resource_pack/
    └── manifest.json
```

### 6.4 模组组

「加载模组」子表单的语义：

- **当前项目**：不可取消勾选（PRD 明确）
- **其它模组**：从「模组组」里选，多选

实现：

```
启动测试时
  行为包列表 = [当前项目的行为包] + [选中模组组里各项目的行为包]
  资源包列表 = [当前项目的资源包] + [选中模组组里各项目的资源包]
```

### 6.5 项目「配置」菜单

PRD 只列了菜单项没写内容，建议定义：

| 配置项 | 类型 | 说明 |
| --- | --- | --- |
| 默认游戏版本 | 下拉框 | 该项目默认用哪个游戏版本 |
| 默认世界 | 下拉框 | 打开开发测试时默认选哪个世界 |
| 默认模组组 | 下拉框 | 默认勾选哪些其它模组 |
| 命名空间 | 输入框 | 项目的 namespace |

存进项目注册表对应字段。

---

## 7. 启动测试（核心）

### 7.1 启动前检查清单

```
□ 已登录（否则没有 token）
□ 游戏版本存在且状态可用
□ 游戏客户端类型与所选渲染引擎兼容
□ 世界已选定或需新建
□ 玩家名称合法（≤16 字节 UTF-8，无控制字符）
□ 当前没有正在运行的测试
```

### 7.2 启动流程

```
① 生成 level_id（新世界）或复用（已有世界）
② 注册/更新世界记录到注册表
③ 装配模组包 → 复制到 Roaming 下的 pak 目录
④ 写 options.txt（合并，只改需要的键）
⑤ 写 netease_data.json 到游戏目录
⑥ 启动日志服务器，拿到端口
⑦ 生成 test.cppconfig
⑧ 处理热重载键位冲突（见 §7.5）
⑨ 启动游戏进程
⑩ 订阅日志、等待世界加载
```

### 7.3 test.cppconfig 生成规则

字段映射自 PRD 7.2，转换规则：

| 表单值 | JSON 值 |
| --- | --- |
| 游戏模式 = 创造 | `game_type: 1` |
| 游戏模式 = 生存 | `game_type: 0` |
| 难度 = 和平/简单/普通/困难 | `difficulty: 0/1/2/3` |
| 权限 = 成员/访客/操作员 | `permission_level: 1/2/3` |
| 权限 = 自定义 | `permission_level: 4` |
| 世界类型 = 无限 | `world_type: 1` |
| 世界类型 = 超平坦 | `world_type: 2` |
| 作弊总开关 | `cheat: true/false` |
| 初始地图 | `start_with_map: true/false` |
| 奖励物品 | `bonus_items: true/false` |
| 种子留空 | `seed: ""` |

**固定字段**（不暴露给用户）：

```jsonc
{
  "permission_level": 1,
  "cheat_info": { /* 14 项全 true */ },
  "room_info": {
    "in_webrtc_gray": false,       // 关 P2P
    "ip": "", "port": 19132,
    "muiltClient": false,          // 官方拼写
    "token": "<base64(md5(token))>",
    "room_id": <userId|0x80000000>
  },
  "misc": { "multiplayer_game_type": 0, "launcher_port": <port> },
  "skin_info": { "skin": "steve", "in_package": true }   // 不传 skin_iid
}
```

**渲染引擎**：

```jsonc
{
  "render_engine": 0,   // OpenGL
  "client_type": 0
}
// 或
{
  "render_engine": 1,   // RenderDragon
  "client_type": 1
}
```

### 7.4 世界管理

**世界文件位置**：`%APPDATA%\MinecraftPE_Netease\minecraftWorlds\<levelId>\`

**level_id 生成**：

```
mcdev_test_<32位随机hex>
```

理由：可识别、不会与用户已有世界冲突、符合游戏对目录名的宽容度。

**多版本串档问题** ⚠️：

不同游戏版本共用同一个 `minecraftWorlds`。用 3.10 建的世界用 3.9 打开可能崩。

处理：

```
启动前比对：world.gameId 与 本次选择的 gameId
  相同 → 直接启动
  不同 → 弹窗警告
    "该世界由 <旧版本> 创建，用 <新版本> 打开可能损坏存档"
    [取消] [仍然继续（建议先备份）]
```

**污染问题**：测试会把模组包列表写进世界目录的 `netease_world_behavior_packs.json`。这是预期行为，因为测试就是要让世界加载指定模组。但如果用户拿正式存档来测，会被改。

处理：软件创建的世界都带 `mcdev_test_` 前缀，注册表里也有记录。如果检测到 `lastWorldId` 不在注册表里（说明是外部世界），启动前额外警告。

### 7.5 热重载键位冲突处理

**问题**：游戏里 R（82）默认绑定 `transform`，F5（116）绑定 `togglePerspective`，F2（113）绑定 `screenshot`。

**方案**（决策 2）：默认用 **F8（119）**，实测未绑定。

**保险措施**：启动前扫描 `options.txt`，若 F8 已被占用，按顺序尝试 F9 → F7 → F6，取第一个空闲的。若全被占用，回退到「软件界面按钮触发」。

写回 `options.txt` 时只增加一项：

```
keyboard_type_0_key.<custom> = 119
```

不动用户原有绑定，测试结束后也不清理（避免频繁改写）。

### 7.6 配置文件生成示例

启动游戏时的命令行：

```
Minecraft.Windows.exe
  dc_tag1=studio_no_launcher
  config=X:\...\test.cppconfig      ← 游戏视角路径
  errorlog=X:\...\game-<stamp>.log
  loggingIP=127.0.0.1
  loggingPort=<端口>
```

**注意**：PRD 选了"直接放真实存档目录"，所以**不使用虚拟盘符**。所有路径用真实绝对路径。

---

## 8. 日志系统

### 8.1 四条通道

| 通道 | 实现 |
| --- | --- |
| A. 进程管道 | `Stdio::piped()` + 两个后台线程持续读 |
| B. TCP 服务器 | `TcpListener::bind("127.0.0.1:0")`，端口传给游戏 |
| C. Python 插桩 | 改写 `__init__.py` 加来源标记 |
| D. mcp.log | 定时轮询，Base64 解码 |

### 8.2 通道 B 的接收细节

**必须按字节先切 0xFF**，再解码 UTF-8：

```
逐字节扫描
  遇到 0xFF → 切换 inCommand 状态
  inCommand = false 的区间 → 送进增量 UTF-8 解码器
  inCommand = true 的区间 → 丢弃（控制帧）
```

**为什么**：0xFF 可能落在汉字中间，先解码会切坏。

### 8.3 噪音过滤

**实测**（原项目日志，6.16 MB）：

```
空行          66%
纹理缺失噪音   33%   "Specified image could not be found"
有效内容        1%
```

**一期过滤规则**（不需要插桩就能砍掉 99%）：

```
丢弃：
  - 空行
  - 含 "Specified image could not be found"
  - 含 "TextureSet"
  - 含 "[mcs_log]"
  - 含 "LoadWindowsAddonPy:"
保留：其余全部
```

**二期**（可选）：Python 插桩做精确归属。见 §8.4。

### 8.4 Python 插桩（二期）

改写每个脚本包的 `__init__.py`：

```python
# -*- coding: utf-8 -*-
# MCDEV_ORIGINAL_INIT_V1 <base64 原始代码>
exec compile(<b64 包装器>, "<mcdev mod logging>", "exec") in {}
exec compile(<b64 原始代码>, "<包/__init__.py>", "exec") in globals()
```

包装器把 `sys.stdout` 换成自定义 Writer，沿调用栈判断「这行是不是我们的包打的」，是就加标记 + Base64。

**三个要点**：

1. 原始代码要用 Base64 存在注释里，便于还原
2. 包装器和原始代码分开 exec，保持行号和编码声明语义
3. 必须删掉同名 `.pyc`

### 8.5 日志窗口

**独立的 BrowserWindow**：

```js
new BrowserWindow({
  width: 900, height: 600,
  webPreferences: { preload, contextIsolation: true }
})
```

**功能**：

| 功能 | 实现 |
| --- | --- |
| 实时显示 | core 通过通知推送，前端 append |
| 搜索 | 前端全文匹配 + 高亮 |
| 跳转 | 搜索命中项间上下跳 |
| 字体 | JetBrains Mono（字体文件随包分发，保留 OFL 许可） |
| 高亮 | 按行首模式匹配：ERROR 红、WARN 黄、INFO 默认 |
| 清屏 | 前端清空（不影响文件） |
| 保存 | 调 `log.save` 写到用户选的位置 |

**性能**：日志可能几万行。用虚拟滚动（只渲染可视区域），或限制内存中最多 10000 行，超出的自动丢弃最早的。

---

## 9. 热重载实现

### 9.1 采用方案：辅助包 + 游戏内按键

不走 DLL 注入（版本不匹配），采用**纯 Python 方案**：

```
辅助行为包 mcdev_hot_reload
├── manifest.json
└── scripts/
    ├── __init__.py
    ├── modMain.py          注册客户端系统，监听按键
    └── reloader.py         核心：换码
```

### 9.2 触发链路

```
用户在游戏内按 F8
  → OnKeyPressInGame 触发（key="119", isDown="1"）
  → 辅助包检测到
  → 扫描所有 .py 的 SHA256，与基线对比
  → 有变化 → 执行换码
  → 成功 → NotifyOneMessage 发聊天提示
```

**注意**：`OnKeyPressInGame` 是客户端事件，拿到的 `key` 是**字符串**（如 `"119"`）。

### 9.3 换码算法

**核心原则：保持对象，只换内部**。

```python
# 对函数
result = old                    # 复用老对象
result.__code__ = new.__code__  # 只换代码
result.__defaults__ = new.__defaults__

# 对类
类对象不动，遍历新类的每个属性逐个替换
静态方法 / 类方法 / 属性描述符分别处理
```

**为什么不能 `importlib.reload`**：会创建新模块对象，已注册的事件回调和系统实例仍指向旧代码。

**跨模块引用两遍处理**：

```
第一遍：换各模块自己的定义，记录 {id(新对象): 老对象}
第二遍：凡是引用新对象的别名，替换成对应的老对象
```

**兼容性预检**（不通过就拒绝并提示重启）：

| 检查 | 原因 |
| --- | --- |
| 闭包自由变量变化 | 闭包结构无法安全转移 |
| 类基类变化 | MRO 失效 |
| `__slots__` 变化 | 对象内存布局变了 |
| 类属性被删 | 已有实例可能依赖 |
| 属性种类变化 | 静态方法/类方法/属性互转 |
| property 结构变化 | 描述符结构变了 |

**在影子空间先跑**：复制模块字典，在副本里执行，检查通过才动真的。

### 9.4 成功提示

PRD 要求「在聊天框提示 `[MCDve] MODSDK脚本已完成热重载！`」。

有两种实现，**优先用第一种**：

**方案 A：客户端左上角通知（推荐）**

`SetLeftCornerNotify` 是**客户端** API，热重载发生在客户端，直接调用即可，不需要绕服务端：

```python
import mod.client.extraClientApi as clientApi

comp = clientApi.GetEngineCompFactory().CreateTextNotifyClient(levelId)
comp.SetLeftCornerNotify("§a[MCDve] MODSDK脚本已完成热重载！")
```

优点：同进程直接调用，无跨端延迟。
缺点：显示在左上角，不是聊天记录里。

**方案 B：真正的聊天框消息（需绕服务端）**

聊天框消息的 API `NotifyOneMessage` 在**服务端**，客户端要发消息必须绕一圈：

```python
# 客户端：发自定义事件给服务端
clientApi.NotifyToServer("McdevReloadDoneEvent", {"playerId": clientApi.GetLocalPlayerId()})

# 服务端：收到后发聊天消息
@Mod.InitServer()
def InitServer(self):
    serverApi.RegisterSystem(...)

# 在 ServerSystem 里
def OnReloadDone(self, args):
    comp = serverApi.GetEngineCompFactory().CreateMsg(args["playerId"])
    comp.NotifyOneMessage(args["playerId"], "§a[MCDve] MODSDK脚本已完成热重载！", "§a")
```

**实现建议**：`SetLeftCornerNotify` 是 `clientApi`（客户端），`NotifyOneMessage` 是 `serverApi`（服务端）。客户端调不了服务端组件，所以 PRD 的「聊天框」必须走服务端转发 → 但那就不能是客户端行为。

如果只做客户端，只能用 `SetLeftCornerNotify`（左上角提示），不是聊天框。

如果一定要在聊天框显示，就按方案 B 实现：客户端发事件 → 服务端调 `NotifyOneMessage`。代价是：
- 需要同时注册客户端系统和服务端系统
- 有跨端延迟
- 如果游戏是纯客户端（未进世界），服务端可能还没起来

**建议**：实现方案 B 以满足 PRD 的「聊天框」，同时用 `SetLeftCornerNotify` 做备选（服务端不可用时降级）。


### 9.5 换码范围限制

**能热重载的**：

- 改函数体
- 改数值常量
- 改配置
- 改事件处理逻辑

**不能热重载的**（提示用户重启）：

- 新增文件 / 删除文件
- 改 `manifest.json`
- 改闭包结构
- 改类继承关系

### 9.6 基线管理

**基线存放**：`%LOCALAPPDATA%\MCDevStudio\hotreload\<projectId>.json`

```jsonc
{
  "projectId": "uuid",
  "baseLine": {
    "behavior_pack/scripts/modMain.py": "sha256...",
    "behavior_pack/scripts/util.py": "sha256..."
  },
  "updatedAt": "2026-11-22T..."
}
```

**为什么存软件目录而不是项目目录**：不污染用户代码，也不受 git 影响。

---

## 10. Electron 侧实现

### 10.1 主进程

**窗口管理**：

```js
// 主窗口：无边框自定义标题栏（对齐现有 index.html 的设计）
new BrowserWindow({
  width: 1280, height: 800,
  minWidth: 1000, minHeight: 700,
  frame: false,                 // 无边框
  titleBarStyle: 'hidden',
  webPreferences: {
    preload: path.join(__dirname, 'preload.js'),
    contextIsolation: true,
    nodeIntegration: false
  }
})
```

**日志窗口**：按需创建，关闭时只是 hide（不销毁），下次打开更快。

**447 验证窗口**：独立 partition，用完销毁。

### 10.2 preload 与 IPC

```js
// preload.js
contextBridge.exposeInMainWorld('mcdev', {
  // 业务调用
  invoke: (method, params) => ipcRenderer.invoke('core:invoke', method, params),
  // 订阅通知
  on: (event, handler) => ipcRenderer.on(`core:event:${event}`, (_, data) => handler(data)),
  // 系统能力
  dialog: {
    selectDirectory: () => ipcRenderer.invoke('dialog:selectDirectory'),
    selectFile: (opts) => ipcRenderer.invoke('dialog:selectFile', opts)
  },
  window: {
    minimize: () => ipcRenderer.send('window:minimize'),
    toggleMaximize: () => ipcRenderer.send('window:toggleMaximize'),
    close: () => ipcRenderer.send('window:close'),
    openLogWindow: () => ipcRenderer.invoke('window:openLog')
  },
  shell: {
    openPath: (p) => ipcRenderer.invoke('shell:openPath', p),
    openExternal: (url) => ipcRenderer.invoke('shell:openExternal', url)
  }
})
```

**安全基线**：

- `contextIsolation: true`
- `nodeIntegration: false`
- 渲染进程不直接碰 fs / child_process
- 所有文件操作走 sidecar

### 10.3 界面状态管理

不引入框架（PRD 的技术栈写的是 HTML/CSS/JS），用轻量的状态 + 渲染：

```
src/renderer/app.js
  ├─ state       全局状态
  ├─ render()    按 state 渲染当前页
  └─ actions     动作函数，调 api 后更新 state
```

现有 `index.html` 已有完整的设计令牌和样式，直接复用。

---

## 11. 错误处理与降级

### 11.1 分层的错误策略

| 层 | 策略 |
| --- | --- |
| sidecar 内部 | 用 `AppError` 统一包装，转成 JSON-RPC error |
| Electron 主进程 | 捕获 sidecar 崩溃，重启并提示 |
| 渲染进程 | 弹 toast；表单类错误就地提示 |

### 11.2 sidecar 崩溃恢复

```
监听 sidecar 的 exit 事件
  → 若非主动退出：
      1. 向界面推送 { kind: "CoreCrashed" }
      2. 清理可能残留的游戏进程
      3. 3 秒后自动重启 sidecar
      4. 重启后重新拉取状态
```

### 11.3 关键失败场景

| 场景 | 处理 |
| --- | --- |
| 登录态过期 | 提示重新登录，保留表单内容 |
| 游戏文件被外部删除 | 状态改「缺失文件」，禁止启动 |
| 下载中断 | 保留 `.part`，下次续传 |
| 启动失败 | 保留日志，显示最后 20 行错误 |
| 热重载失败 | 聊天框提示，日志窗口显示堆栈，建议重启 |

---

## 12. 构建与打包

### 12.1 开发模式

```powershell
# 终端 A：Rust sidecar（热重载编译）
cd core
cargo watch -x run

# 终端 B：Electron
npm start
```

**注意**：cargo 编译时 `TMP`/`TEMP` 要指到项目内可写目录（cc-rs 的问题）。

### 12.2 打包

```powershell
# 1. 构建 sidecar
cd core
cargo build --release
# 产物 core/target/release/mcdev-core.exe

# 2. 复制到 Electron 资源目录
copy core\target\release\mcdev-core.exe build\sidecar\

# 3. 打包 Electron
npx electron-builder --win
```

**electron-builder 配置**：

```json
{
  "build": {
    "extraResources": [
      { "from": "build/sidecar/mcdev-core.exe", "to": "core/mcdev-core.exe" },
      { "from": "core/res", "to": "core/res" }
    ]
  }
}
```

**产物路径**：

```js
const corePath = app.isPackaged
  ? path.join(process.resourcesPath, 'core', 'mcdev-core.exe')
  : path.join(__dirname, '..', 'core', 'target', 'release', 'mcdev-core.exe')
```

### 12.3 字体与许可

JetBrains Mono 为 OFL 许可，可随软件分发，但必须：

- 保留 `OFL.txt`
- 在关于页注明

---

## 13. 实施顺序

按「能最快验证核心风险」排序。

| 阶段 | 内容 | 周期 | 验证什么 |
| --- | --- | --- | --- |
| **P0** | sidecar 骨架 + JSON-RPC + 窗口壳 | 3 天 | 通信链路通 |
| **P1** | 游戏扫描 + 导入 + 列表 | 3 天 | 能识别真实游戏目录 |
| **P2** | **启动测试（最小可用）** | 5 天 | **能进测试世界** ← 最大风险 |
| **P3** | 日志四通道 + 日志窗口 | 4 天 | 能看日志 |
| **P4** | 登录 + 447 | 5 天 | 能登录 |
| **P5** | 下载安装 | 4 天 | 能下载游戏 |
| **P6** | 项目列表 + 新建项目 | 4 天 | 项目管理 |
| **P7** | 新建世界 Modal + 世界注册表 | 3 天 | 世界管理 |
| **P8** | 热重载 | 4 天 | 改代码生效 |
| **P9** | 设置页 + 打包 | 3 天 | 可分发 |

**总计约 38 天。**

### 为什么 P2 这么早

启动测试是整个产品的价值核心。如果 `test.cppconfig` 生成不对、游戏进不去世界，后面所有功能都没有意义。

P2 的建议做法：**先写一个命令行小工具**（不带界面），手写配置启动游戏，确认能进世界。这一步过了再接入界面。

---

## 14. 风险清单

| 风险 | 影响 | 应对 |
| --- | --- | --- |
| `test.cppconfig` 字段不全导致进不去世界 | **致命** | P2 阶段先用最全字段，再逐步删减验证 |
| 渲染引擎与客户端类型不匹配 | 高 | UI 按 clientType 限制选项 |
| 热重载闭包/继承改动失败 | 中 | 预检 + 明确提示重启 |
| 多版本共用存档串档 | 中 | 版本不符时警告 |
| 15 GB 全量校验太慢 | 中 | 默认快速检查，深度校验手动 |
| 447 验证流程不稳定 | 中 | 提供「官网登录后重试」兜底 |
| sidecar 与 Electron 版本不同步 | 低 | 打包时校验版本号 |

---

## 15. 附录：关键常量

```rust
// ── 路径 ──
%LOCALAPPDATA%\MCDevStudio\         软件数据根
%APPDATA%\MinecraftPE_Netease\      游戏运行数据（固定）
<用户配置>\<版本号>\                 游戏安装目录

// ── 游戏相关文件 ──
Minecraft.Windows.exe               主程序
patch.json                          官方文件清单
.mcdev-game.json                    软件安装标记
netease_data.json                   SDK 身份

// ── 世界 ──
minecraftWorlds/<levelId>/          世界目录
level.dat                           存在且 > 8 字节才算有效
levelname.txt                       世界显示名

// ── 启动参数 ──
dc_tag1=studio_no_launcher
config=<cppconfig>
errorlog=<log>
loggingIP=127.0.0.1
loggingPort=<port>

// ── 热重载 ──
默认键 F8 = 119
聊天提示 "§a[MCDve] MODSDK脚本已完成热重载！"

// ── 时间参数 ──
登录刷新提前量        12 小时
447 验证窗口超时      3 分钟
sidecar 关停等待      3 秒
日志窗口最多保留      10000 行
```

---

## 16. 需要补充确认的事项

以下几点 PRD 未覆盖，实施前建议明确：

1. **项目「导出」的具体格式和内容**——是导出整个项目目录，还是只导出 manifest 和脚本？
2. **世界「导出」格式**——zip 打包整个世界目录？
3. **模板系统的数据结构**——模板存哪、包含什么、如何创建
4. **「复制」项目的语义**——复制文件夹并换新 UUID？
5. **首页显示什么**——PRD 只写"欢迎页与状态概览"，需要具体设计
6. **多语言**——只做中文还是预留 i18n
7. **自动更新**——是否需要，如需则要接 electron-updater
