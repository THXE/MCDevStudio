# 项目结构

> 配套：[README](../README.md)

---

## 一、目录总览

```
MCDevStudio/
├── package.json                Electron 配置与启动脚本
├── main.js                     Electron 主进程：窗口、IPC、sidecar 生命周期
├── preload.js                  contextBridge 安全暴露
│
├── core/                       Rust 业务内核（sidecar）
│   ├── Cargo.toml
│   ├── .cargo/config.toml      构建配置
│   └── src/
│       ├── main.rs             stdio 主循环
│       ├── rpc.rs              JSON-RPC 2.0
│       ├── error.rs            错误码
│       ├── route.rs            方法路由表
│       ├── config.rs           路径与配置读写
│       ├── game.rs             游戏版本扫描
│       ├── project.rs          项目脚手架与识别
│       ├── world.rs            存档扫描
│       ├── launch.rs           启动测试（核心）
│       ├── leveldata.rs        level.dat 的 NBT 读写
│       ├── session.rs          运行态与会话
│       ├── logserver.rs        模组日志 TCP 服务
│       ├── launcher_server.rs  启动器 RPC 服务
│       ├── logbuf.rs           日志环形缓冲
│       └── auth.rs             会话凭据（待接入登录）
│
├── src/                        Electron 侧与前端
│   ├── main/
│   │   └── core-client.js      sidecar 进程管理与 RPC 客户端
│   └── renderer/
│       ├── index.html          主窗口 DOM
│       ├── app.js              页面渲染与交互
│       ├── api.js              内核调用封装
│       ├── data.js             界面常量
│       ├── ui.js               DOM / 格式化 / 浮层 / 通知
│       ├── styles/             设计令牌与样式
│       │   ├── tokens.css
│       │   ├── base.css
│       │   ├── layout.css
│       │   ├── components.css
│       │   └── pages.css
│       └── log/                日志子窗口
│           ├── index.html
│           └── log.js
│
├── tools/                      开发期自动化脚本
│   ├── clip-audit.js           阴影裁切审计
│   └── probe-*.js              DOM / 状态探针
│
├── docs/                       文档
│   ├── PRD2.md                 产品需求
│   ├── IMPLEMENTATION.md       实现设计（初版）
│   ├── FRONTEND.md             前端规范与实现
│   ├── LAUNCH.md               启动测试实现
│   ├── FEATURES.md             功能清单
│   ├── STRUCTURE.md            本文
│   └── LIFECYCLE.md            软件生命周期
│
└── build/                      构建产物（不入库）
    ├── shots/                  自动化截图
    └── _tmp/                   构建临时目录
```

---

## 二、三层架构

```
┌─────────────────────────────────────┐
│  渲染进程（src/renderer/）           │
│  HTML + CSS + 原生 JS（ES Module）   │
│  职责：只做界面，不碰文件系统         │
└──────────────┬──────────────────────┘
               │ ipcRenderer.invoke
┌──────────────▼──────────────────────┐
│  主进程（main.js + src/main/）       │
│  职责：窗口、对话框、sidecar 转发     │
└──────────────┬──────────────────────┘
               │ stdio + JSON-RPC 2.0
┌──────────────▼──────────────────────┐
│  业务内核（core/，Rust）             │
│  职责：全部文件操作、进程管理         │
└──────────────┬──────────────────────┘
               │ 子进程 + TCP
┌──────────────▼──────────────────────┐
│  Minecraft.Windows.exe               │
└─────────────────────────────────────┘
```

### 为什么用 sidecar 而不是 napi-rs

| 理由 | 说明 |
| --- | --- |
| 故障隔离 | Rust 崩溃不会拖垮界面 |
| 不阻塞 | 调用异步，UI 线程不受影响 |
| 打包简单 | `extraResources` 放一个 exe |
| 可独立测试 | 直接 `echo '{...}' \| mcdev-core.exe` 验证 |

代价是每次调用有 JSON 序列化开销，但量级在毫秒，对业务无影响。

---

## 三、数据存放位置

| 数据 | 位置 | 说明 |
| --- | --- | --- |
| 软件状态 | `%LOCALAPPDATA%\MCDevStudio\` | config / games / projects / worlds 四个 JSON |
| 游戏本体 | 用户配置的目录 | 各版本独立子目录 |
| 存档 | `%APPDATA%\MinecraftPE_Netease\minecraftWorlds\` | 游戏固定位置 |
| 开发包 | `%APPDATA%\MinecraftPE_Netease\games\com.netease\` | 开发者测试读这里 |
| 临时文件 | `%Temp%` | 下载解压用 |

软件自身只写 `%LOCALAPPDATA%\MCDevStudio\`。游戏相关的写入（`level.dat`、包清单、包目录）是业务必需，因为游戏只认这些位置。

---

## 四、模块职责

### Rust 内核

| 文件 | 职责 | 关键点 |
| --- | --- | --- |
| `main.rs` | stdio 逐行读取，分发后写回 | 启动即发 `core.ready` |
| `rpc.rs` | 请求解析、响应封装 | 错误统一收敛，不让主循环 panic |
| `error.rs` | 10 种错误码 | `message` 直接给用户看，`kind` 给前端分支 |
| `route.rs` | 方法名 → 具体实现 | 未实现返回 `Unsupported` |
| `config.rs` | 路径定位、原子写 JSON | Windows 上 rename 前需先删目标 |
| `game.rs` | 版本扫描、状态判定 | 目录名格式 + exe + patch.json |
| `project.rs` | 脚手架生成、manifest 识别 | 包类型读 `modules[].type` |
| `world.rs` | 存档扫描、有效性判定 | `level.dat` > 8 字节才算有效 |
| `launch.rs` | 启动测试全流程 | 见 [LAUNCH.md](LAUNCH.md) |
| `leveldata.rs` | NBT 读写 | 自己实现，不引第三方 |
| `session.rs` | 运行态互斥、启停 | 全局 Mutex，单会话 |
| `logserver.rs` | 模组日志 TCP | 按字节切 `0xFF` 再解码 |
| `launcher_server.rs` | 启动器 RPC | 保持连接即够用 |
| `logbuf.rs` | 环形缓冲 | 上限 2 万行 |

### Electron 侧

| 文件 | 职责 |
| --- | --- |
| `main.js` | 窗口创建、IPC 注册、sidecar 启动与退出清理、隐藏菜单保留快捷键 |
| `src/main/core-client.js` | 子进程管理、按行切 JSON、请求超时、崩溃时 reject 挂起请求 |
| `preload.js` | 暴露 `mcdev.invoke` / `dialog` / `shell` / `window` / `appearance` |
| `src/renderer/api.js` | 内核调用封装 + 错误文案转换 |
| `src/renderer/app.js` | 状态管理、页面渲染、弹窗交互 |
| `src/renderer/ui.js` | DOM 构造、格式化、浮层、通知、IME 守卫、tooltip |

---

## 五、构建产物

| 产物 | 路径 | 大小 |
| --- | --- | --- |
| 业务内核 | `core/target/release/mcdev-core.exe` | 约 614 KB |
| 前端 | 源文件直接加载，无需构建 | — |

Electron 直接加载 `src/renderer/index.html`，不经过打包步骤。改动前端只需重启应用。
