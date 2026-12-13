# CLI（mcdve）

> 配套：[CLI-PRD](external/CLI-PRD.md)、[项目结构](项目结构.md)、[打包与发行](打包与发行.md)
>
> 本文是 MCDevStudio CLI 的**实现契约**：命令面、输出协议、任务宿主模型、
> 能力边界与验证情况。改动 CLI 必须先改本文。

---

## 一、定位与工程形态

| 项 | 结论 |
| --- | --- |
| 产品名 | `mcdve`（Windows 下 `mcdve.exe`） |
| 工程 | 独立 crate `cli/`（package `mcdve`），**不依赖 Electron / Node / npm** |
| 业务来源 | 全部来自共享内核 `mcdev-core`（`core/` 的 lib 目标） |
| 数据目录 | 与 Desktop 同一个：`%LOCALAPPDATA%\MCDevStudio\`（可用 `--data-dir` 覆盖） |
| AI Skill | 随安装器分发的 `mcne-modsdk-test` 教 AI 用本 CLI，见 [AI Skill](AI-Skill.md) |
| 与 Desktop 的关系 | 平级的第二个产品入口；Desktop **可选**地把 `mcdve.exe` 一起发行，需要时以子进程调用 |
| 版本 | 与 Desktop 独立（PRD 17.1），当前 `1.0.0` |

### 1.1 内核被拆成「库 + sidecar 二进制」

```
core/src/lib.rs        pub mod data / domain / error / io / route / rpc / runtime / transfer
core/src/main.rs       sidecar 入口：stdio + JSON-RPC（行为与拆分前完全一致）
cli/src/main.rs        CLI 入口：clap 解析 → 调用 route::route → 输出
```

**CLI 直接调用 `mcdev_core::route::route`**，也就是 Desktop 通过 stdio + JSON-RPC
打到的那一个函数。这样做的三个后果，全是想要的：

1. 业务规则只有一份，不存在「命令行和界面行为不一致」；
2. CLI 不需要复制任何校验、路径规则、注册表结构；
3. CLI 与 sidecar 的差别只剩「传输层」（同进程直调 vs 序列化成 JSON 行）。

命令层（`cli/src/cmds/`）只做参数校验、上下文补全（缺省值按 PRD 8.4 的优先级补）
和输出；它不判断业务是否合法。

### 1.2 长任务的通知改道

导出、下载校验在内核的**后台线程**里跑，进度通过「通知」上报。sidecar 场景下
通知就是写进 stdout 的 JSON-RPC 通知行；但 CLI 的 stdout 是命令输出协议
（`--format json` 时只能是那一个 JSON 对象）。因此内核增加了可插拔的通知汇聚点：

| 场景 | 汇聚点 | 去向 |
| --- | --- | --- |
| sidecar（未安装汇聚点） | 无 | stdout 的 JSON-RPC 通知行（与拆分前一致） |
| CLI | `out::Notifier` | 记录终态 + 进度重绘到 **stderr**；json 模式绝不碰 stdout |

`runtime/transfer` 里的 `notify()` 一律走 `mcdev_core::emit_notification`，
不允许再直接写 stdout——那是 sidecar 专有的传输方式。

---

## 二、命令面

```
mcdve <COMMAND> [SUBCOMMAND] [OPTIONS]
```

| 域 | 子命令 | 状态 |
| --- | --- | --- |
| `project` | `list` `create` `import` `info` `export` `remove` `pin` `unpin` `open` | ✅ |
| `game` | `list` `info` `import` `remove` `set-default` `refresh` `open` | ✅ |
| `game download` | — | ⛔ 见 §6.1 |
| `world` | `list` `create` `info` `export` | ✅ |
| `dev` | `test` `status` `logs` `stop` | ✅ |
| `dev reload` | — | ✅ 见 §6.2（向游戏窗口投递按键） |
| `config` | `list` `get` `set` `reset` `path` | ✅ |
| `auth` | `status` `logout` | ✅ |
| `auth login` | — | ⛔ 见 §6.3 |
| `template` | `list` `info` `install`（**目录**） `remove` | ✅（zip 见 §6.4） |
| `doctor` | — | ✅ |
| `__session-host` | 隐藏命令，由 `dev test` 自动拉起 | 内部 |

### 2.1 全局参数

| 参数 | 说明 |
| --- | --- |
| `--help` / `-h`、`--version` / `-V` | 任何层级都可用（`propagate_version`） |
| `--data-dir <PATH>` | 指定数据根目录；**进程级覆盖**（见 §5.1） |
| `--format human\|json` | 默认 `human` |
| `--no-color` | 禁用 ANSI；管道/重定向时自动禁用 |
| `--verbose` | 额外诊断写 stderr |
| `--quiet` | 减少非必要输出（进度、提示） |
| `--yes` / `-y` | 危险操作的脚本侧确认，见 §4.3 |

### 2.1.1 `--verbose` 输出什么

`--verbose` 在命令执行前先往 **stderr** 打三行启动诊断：数据根目录、输出形态
（format / 颜色 / 是否跳过确认）、CLI 与内核版本。排「CLI 和 Desktop 读到的
是不是同一份数据」这类问题时，这三行是第一个要看的东西。

### 2.2 位置参数怎么认

项目、游戏、世界都接受「人能写出来的标识」，逐级匹配、命中多个就报冲突：

| 实体 | 匹配顺序 |
| --- | --- |
| 项目 | `id` → 目录名 → 显示名（忽略大小写） |
| 游戏 | `id`（即版本号）→ `version` |
| 世界 | 世界的 `levelId` → 显示名（**必须在 `--project` 范围内**） |

猜错实体等于操作错实体，所以**不做模糊匹配、不做最近优先**；命中多个时列出候选
并提示改用 id（退出码 4）。

---

## 三、输出协议

| 通道 | human | json |
| --- | --- | --- |
| stdout | 人类可读的表格/键值/日志 | **只有一个** `{success,data,error}` 对象 |
| stderr | 进度、提示、警告、诊断 | 同左（绝不混进 stdout） |

```jsonc
// 成功
{ "success": true, "data": { "projects": [] }, "error": null }

// 失败
{ "success": false, "data": null,
  "error": { "code": "RESOURCE_NOT_FOUND", "message": "找不到项目：x" } }
```

- `data` 在失败时通常是 `null`；`doctor` 是例外（诊断清单要能机器读，
  所以失败也把清单放进 `data`）。
- `error.code` 是稳定枚举（下表左列），`message` 是可直接展示的中文。
- `doctor` 的失败项可带 `hint`（处理建议）：human 模式缩进打印在检查项下方，
  JSON 里是 `checks[].hint`，可能为 `null`。
- **参数解析错误也走 JSON 协议**：`--format json project list --bogus` 输出
  `INVALID_ARGUMENT` 而不是 clap 的英文文本。中文环境里 clap 的
  `error: unexpected argument ...` 会被翻成一句中文再说。

### 3.1 退出码

| 退出码 | 含义 | 触发它的 `error.code` |
| --- | --- | --- |
| 0 | 成功 | — |
| 1 | 通用错误 | `IO_ERROR` `INTERNAL_ERROR` `NOT_SUPPORTED` |
| 2 | 命令参数错误 | `INVALID_ARGUMENT` |
| 3 | 资源不存在 | `RESOURCE_NOT_FOUND` |
| 4 | 资源冲突 | `RESOURCE_CONFLICT` |
| 5 | 权限不足 | `PERMISSION_DENIED` |
| 6 | 网络错误 | 预留（下载能力接入后使用） |
| 7 | 配置错误 | `CONFIG_ERROR` |
| 8 | 用户取消 | `USER_CANCELLED` |
| 9 | 外部进程启动失败 | `PROCESS_LAUNCH_FAILED` |

内核的 `ErrorKind`（6 个业务语义）由 `error.rs` 的 `From<AppError>` 映射到上表；
`config` 域的错误**整域改判为 `CONFIG_ERROR`**（退出码 7）——既包括内核报的
`InvalidParam`，也包括 CLI 侧先做的值域校验（`config set dev.default-renderer 9`）。
理由一致：对用户来说那是「这个键不能写这个值」，不是「命令用错了」。

### 3.2 人类可读格式的两个细节

- **表格按显示宽度对齐**：中日韩全角字符按 2 列计（`out::width`），
  否则中文列的表格必然错位。
- **进度行只在 stderr 是终端时绘制**（`\r` 原地刷新）。重定向时不打，
  免得多行 `\r` 塞满日志文件。

---

## 四、交互与安全

### 4.1 交互式 vs 非交互式

- 只有 **stdin 是终端且非 json 模式**才允许追问；
- 非交互模式下缺参数：有默认值就用默认值，没默认值就报 `INVALID_ARGUMENT`，
  **不得挂起等输入**（PRD 5.3）。
- `--format json` 一律视为非交互。

### 4.2 危险操作的确认

| 操作 | 默认行为 | 额外确认 |
| --- | --- | --- |
| `project remove` | 只删登记，不动文件 | 需确认 |
| `project remove --delete-files` | 递归删目录（不可逆） | 需确认 |
| `game remove` | 只删登记，不动文件 | 需确认 |
| `game remove`（仍被项目引用） | 内核返回冲突并列出项目名 | 先打印被引用的项目，**再**确认后带 `force` 重试 |
| `template remove` | 只删模板，不影响已建项目 | 需确认；内置模板直接拒绝 |
| `auth logout` | 删除本地凭据 | 需确认 |

`--yes` 是脚本的代理确认；两者都没有时，非交互环境**拒绝执行**（退出码 2），
不会默认同意。

### 4.3 外部进程

- 打开目录用 `%SystemRoot%\explorer.exe` 的**绝对路径 + 参数数组**，
  不经过 `cmd /c`（PRD 16.8）。
- 后台宿主用 `CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW` 启动：
  父终端的 Ctrl+C 不会连带打死它。

---

## 五、数据共享与并发

### 5.1 `--data-dir` 是进程级覆盖

`data::config::set_data_root_override()` 在 `main` 里、任何业务调用之前安装，
所有注册表/缓存路径随之改变。做成了全局静态而不是逐层透传参数：
`data_root()` 被几十处业务代码调用，加参数会把内部接口改得面目全非，
而「一个进程只处理一个数据根目录」本来就是既有前提。

`--data-dir` 会**显式下发**给后台宿主，避免父进程与宿主看到两份数据。

### 5.2 跨进程互斥的现状

| 边界 | 现状 |
| --- | --- |
| 同一数据目录下的多个 CLI 测试任务 | **互斥**：`dev test` 启动前扫描任务表，发现 `running` 就报冲突（退出码 4） |
| CLI 与 Desktop | **无共同锁**：内核的运行态互斥是进程内 Mutex。这与「开两个 Desktop 实例」的现状一致，属已知边界 |
| 注册表并发写 | 沿用内核的原子写（临时文件 + rename）；跨文件事务仍按 PRD 13.3 由 Core 负责，CLI 不额外加锁 |

---

## 六、能力边界（明确做不到的事）

**这一节是「不假装成功」的清单。** 任何一条将来被接通，都要连同本文一起改。

### 6.1 `game download` —— 未提供

下载链路依赖主进程：MCS 令牌、CDN 签名、SM4/RSA、zip 解压全在 Electron 侧
（`src/main/download/`）。Rust 侧没有 HTTPS 客户端也没有 zip 库（内核零依赖，
见 [项目结构](项目结构.md) 三层架构），因此 `game download` 直接返回
`NOT_SUPPORTED`（退出码 1），并提示「用 Desktop 下载」或 `game import <目录>`。

### 6.2 `dev reload` —— 用窗口消息投递热重载按键

重载的**执行体只能在游戏进程内**：辅助包的客户端系统监听 `OnKeyPressInGame`，
在游戏主线程调 `common.utils.xupdate` 重载模块（见 [热重载](热重载.md)）。
内核在另一个进程，拿不到 `xupdate`，所以「命令行直接调重载」不存在。

可用的办法是**替玩家按那一下键**，`dev reload` 就是这么实现的：

| 步骤 | 实现 |
| --- | --- |
| 1. 认准实例 | 只取**本任务** `task.json` 里记录的 `gamePid`，绝不按窗口标题猜 |
| 2. 找窗口 | `EnumWindows` + `GetWindowThreadProcessId` 按 pid 匹配；只接受**可见且有标题**的顶层窗口，无 owner 优先 |
| 3. 前置 | 窗口不在前台时尝试 `ShowWindow(SW_RESTORE)` + `SetForegroundWindow`，**失败如实上报**（引擎普遍过滤后台按键） |
| 4. 投递 | `PostMessageW(WM_KEYDOWN/WM_KEYUP, <热重载键>)`，lParam 带**真实扫描码**（`MapVirtualKeyW`）——很多引擎按扫描码判键，填 0 会被丢弃 |

**为什么用 `PostMessageW` 而不是 `SendInput`**：`SendInput` 打到**当前前台窗口**，
无法保证是我们的游戏，可能把按键灌进用户的编辑器。`PostMessage` 带明确句柄，
而句柄是「按本任务 pid 反查」出来的——这正是 PRD 8.9 要求的「明确识别的运行实例」。

**能力边界（必须说清楚）**：投递成功 ≠ 重载成功。

| 情况 | 行为 |
| --- | --- |
| 完全没有测试任务 | 资源不存在（退出码 3）——没有可操作的对象 |
| 有任务但不在运行 / 已停止 | 冲突（退出码 4） |
| 辅助包未就位 | 冲突（退出码 4），提示重新 `dev test` |
| 老任务没有 `gamePid` | 冲突（退出码 4），提示重启测试 |
| 找不到该 pid 的窗口 | 冲突（退出码 4），提示可能仍在初始化或已最小化 |
| 窗口不在前台且置前失败 | **照常投递** + 提示「请先点一下游戏窗口」 |
| 投递成功但游戏没反应 | 返回 `delivered: true`，**不谎报 reloaded**；游戏需在主界面（HUD） |

JSON 返回形如 `{taskId, mode:"window-message", virtualKey, gamePid, windowTitle, windowHandle, foreground, delivered}`。

**证据**：lParam 位布局与「按 pid 找窗口 + 投递」已用 WinForms 探针窗口在本机实测——
探针收到 `down:119 / up:119`（默认热重载键 F8）。参考项目 MCDK 的 UI 热重载同样用
`PostMessageW` 模拟 Ctrl+R。**已在真实游戏内验收**（2026-12-12，3.10.0.448891 / haldra）：
`dev reload` 后游戏日志出现 `[MCDevHotReload] nochange`；给 `modMain.py` 加一行模块级
`print` 再触发，日志出现 `[MCDevProbe] modMain reloaded v2` + `[MCDevHotReload] ok`——
模块确实被重新加载，`updata_all` 检测到变化。细节见 [热重载](热重载.md)。

#### 更正统的替代方案（未实现）

在「游戏内 Python ↔ 内核」之间加一条控制通道（辅助包主动连 `localhost:<port>`，
MCDK 的私有 IPC 就是这套），好处是能**拿回结果**（`ok/nochange/unsupported`）、
不必抢焦点、也能支撑「文件变化自动重载」。未做的原因：它依赖「游戏内 Python 能
`import socket` / `threading` / `os`」，而本仓两份文档对此**结论相反**
（[热重载](热重载.md) 记的是模块白名单无 `os/sys/socket`，
[MCDevHelper 实现分析](external/MCDevHelper热重载实现分析.md) 却显示调试 Mod 在用它们）。
要落地必须先实机确认一次，再按 §6.2 的实现方式补一条通道；届时 `dev reload` 应优先走
通道、通道不通再退回窗口消息。

### 6.3 `auth login` —— 未提供

官方授权链路（VDF、SM4、RSA、447 回环验证、DPAPI 落盘）只在主进程实现；
PRD 10.3 也禁止自行假设或模拟登录协议。`auth status` / `auth logout` 可用：

- `auth status` 读内核侧 `auth/session.json`（主进程同步下来的明文会话）；
- `auth logout` 删 `auth/session.json` **和** `auth/session.bin`——只删前者时
  Desktop 下次启动会从 DPAPI 那份把登录态恢复回来，等于没退出。

### 6.4 `template install` 只收目录

模板包是 zip，解压在主进程（Node zlib）。传 zip 会返回 `NOT_SUPPORTED` 并给出
两条替代路径（Desktop 导入 / 先解压再 install）。目录形态走内核的
`template.probe` + `template.import`，与 Desktop 同一套校验。

### 6.5 内置模板从哪来

`project create --template blank` 需要内置模板目录。查找顺序：

1. 环境变量 `MCDVE_TEMPLATES`；
2. 可执行文件同级 `templates\`；
3. 向上最多三级的 `templates\`（覆盖 `resources/bin/mcdve.exe` 与
   `cli/target/release/mcdve.exe` 两种布局）。

都找不到时**只在真正用到内置模板时报错**（`project list` 这类命令不受影响），
并提示把 `templates\` 放到 exe 同级或设 `MCDVE_TEMPLATES`。

---

## 七、开发测试的进程模型

游戏进程是测试会话的子进程，运行态（`runtime::session`）与日志缓冲
（`runtime::logbuf`）都是**进程内内存状态**。命令行要做到「命令返回后游戏继续跑、
之后还能查状态/读日志」，唯一的自洽解法是让持有会话的进程独立存在。

```
mcdve dev test            mcdve __session-host           游戏进程
      │                         │                          │
      ├─ 建任务目录 ───────────► │                          │
      │  request.json           ├─ route("test.start") ───►├─ spawn ──► Minecraft.Windows.exe
      ├─ 拉起宿主（脱附） ─────► │                          │
      ├─ 等 task.json ◄─────────┤ task.json（pid+创建时间） │
      ├─（前台）tail log.txt ◄──┤ log.txt ◄── logbuf.since ─┤ 日志通道 / 管道
      └─ Ctrl+C → stop.flag ───►└─ 看到 flag → session::stop()
```

任务目录：`<数据目录>\cli\tasks\<taskId>\`

| 文件 | 写入方 | 内容 |
| --- | --- | --- |
| `request.json` | 父命令 | 项目/游戏/世界/玩家/渲染引擎/皮肤/首启世界参数/附加项目 |
| `task.json` | 宿主 | `pid` + **进程创建时间** + 项目/游戏/世界 + 日志路径 |
| `log.txt` | 宿主 | 按 `[HH:MM:SS] [source] text` 追加 |
| `stop.flag` | 父命令 / `dev stop` | 出现即请求停止（跨进程最小的信号） |
| `result.json` | 宿主 | `exited` / `stopped` / `failed` + 结束时间 + 说明 |

### 7.1 为什么不只看 PID

PID 会被系统复用。只比 PID 会出现：用户看到早已消失的任务显示「运行中」，
`dev stop` 打死别人的进程。所以 `task.json` 记录**进程创建时间**
（`GetProcessTimes` 的 FILETIME），判定存活时两者都要匹配
（PRD 8.7「需要保留任务身份信息」）。

### 7.2 状态判定顺序

1. `result.json` 存在 → 直接取终态（`exited` / `stopped` / `failed`，
   未知值按 `lost` 处理）；
2. 否则 `task.json` 有身份 → 校验进程身份：匹配则 `running`，否则 `lost`；
3. 否则 → `starting`（`dev status` 里超过 60 秒仍是 `starting` 视为 `lost`）。

### 7.3 前台与后台

| 模式 | 行为 |
| --- | --- |
| 前台（默认） | 打印启动摘要 → 跟随 `log.txt` → 游戏退出时收尾；`Ctrl+C` 写 `stop.flag` 并等待退出（30 秒超时，第二次 Ctrl+C 可强制中断本命令） |
| 后台（`--background`） | 打印任务 id / PID / 日志路径后立即返回 |
| `--format json` | **自动按后台语义**返回（json 消费者要的是「已启动」这个事实，不是日志流） |

`dev status` / `dev logs` / `dev stop` 三者都作用于**同一份落盘状态**，
因此不存在「前台模式查不到」的分裂。

**拉起宿主时必须清掉标准句柄的继承位**（`StdioInheritGuard`）。Windows 上
`CreateProcessW` 只要有一个 stdio 被重定向就传 `bInheritHandles=TRUE`，此时
**所有带继承位的句柄**都会漏给子进程——包括父进程的 stdout 管道。被 detach 的
宿主会一直攥着那个写端，于是：

```bash
out=$(mcdve dev test MyAddon --background)   # 修复前要等到游戏退出才返回
mcdve --format json dev test MyAddon | jq     # 同理，自动化直接被拖住
```

实测差异：同一命令重定向到文件 0.24s 返回，在管道里 16.5s（= 游戏时长）。
现在只在 spawn 那一瞬间清继承位、spawn 返回即恢复，四种写法都在 0.26s 内返回。

### 7.4 启动参数的缺省与回退

`dev test` 的每个参数都是「显式 > 项目保存 > 全局默认」三级（PRD 8.4）。只有一处
**回退**需要记住：

| 参数 | 显式给了但不被支持 | 来自全局默认但不被支持 |
| --- | --- | --- |
| `--renderer` | **报错**（退出码 2） | 退回该环境支持的引擎 + stderr 提示，继续启动 |

理由：`--renderer renderdragon` 是用户明确要的东西，给不了必须报错；而
`dev.default-renderer` 只是「我通常用这个」的偏好，换个只支持 OpenGL 的环境就
完全不能开测是不合理的（Desktop 的开测弹窗同理：只列当前环境支持的引擎）。
显式给了但环境不支持时**不偷偷换**——那会让「我明明选了 RD，怎么跑的是 OpenGL」
变成无法解释的现象。

### 7.5 世界创建的特殊性

存档目录只能由游戏在首次启动时创建，命令行造不出合法存档。所以：

- `world create` = 登记注册表 + 记住**首启参数**（`worlds.json` 的 `options` 字段）；
- 参数只在存档**尚未生成**时下发给 `test.start`，已生成的存档不再下发；
- `dev test` 不带 `--world` 时：项目最近世界 → 项目第一个世界 → 自动登记一个新的。

---

## 八、Desktop 集成

发行形态（`electron-builder.yml` 的 `extraResources`）：

```
MCDevStudio.exe
resources/
  app.asar
  core/mcdev-core.exe
  bin/mcdve.exe          ← CLI，独立构建产物
  templates/             ← 内置模板（CLI 向上查找时正好命中这份）
```

子进程调用约定（PRD 14.2 / 14.4）：

```javascript
import { spawn } from "node:child_process";
const child = spawn(cliPath, ["project", "list", "--format", "json"], {
  windowsHide: true,
  stdio: ["ignore", "pipe", "pipe"]
});
```

- **必须用参数数组**，不得拼接 shell 命令字符串；
- stdout 是单一 JSON 对象，stderr 是诊断文本，两者都要消费（否则管道写满会阻塞）；
- 退出码表示结果，**不要**只看 JSON 里的 `success`；
- 兼容性校验：`mcdve --version` 与 Desktop 声明支持的 CLI 范围比对，
  不匹配时给明确错误（PRD 17.3），不得静默降级。

**Desktop 目前没有强制依赖 CLI**：所有界面能力仍走内核 sidecar。CLI 的价值在于
终端 / CI / 自动化，以及将来把批处理类工作交给它。

---

## 九、验证情况（可复现）

| 项 | 方式 | 结果 |
| --- | --- | --- |
| 编译 | `cargo build --release --manifest-path core/Cargo.toml`、`... cli/Cargo.toml` | 通过；`mcdev-core.exe` 约 913 KB，`mcdve.exe` 约 1.52 MB |
| 单元测试 | `cargo test --manifest-path cli/Cargo.toml` | 12 项：参数解码别名表、全角宽度对齐、导出目标路径推导、任务状态机（含 PID 复用、宿主已死、未知终态） |
| 测试可靠性 | 同一套用例在「先 release 构建、再跑测试」的链路上连跑 3 轮 | 3/3 通过。此前偶发 4 连败是**环境写拦截**（见 §9.2），已给涉及文件写入的用例加写权限探测，探测不通则跳过并说明 |
| 内核回归 | `cargo test --manifest-path core/Cargo.toml` | 179 项通过（顺带修掉一个既有的并行测试互相干扰：`launch::remove_link*` 会间接写日志，现与 logbuf 用例共用一把测试锁） |
| sidecar 兼容 | `mcdev-core.exe` stdio 冒烟（`core.status` / `world.listRegistered`） | 与拆分前一致，`core.ready` 仍先发 |
| 项目管理 | `project create/list/info/pin/export/remove`，`--format json` | 通过；注册表里落的是**绝对路径** |
| 配置 | `config list/get/set/reset/path`，非法键与非法值（热重载键码、渲染引擎、布尔） | 通过；配置域一律退出码 7。**本轮修掉一个真 bug**：`config set dev.default-renderer opengl` 曾把别名解成字符串 `"0"` 写入，内核 `as_u64()` 拒绝——现按 u8 数字落盘（见 §9.1）|
| 模板 | `template list/info/install <目录>/remove` | 通过；内置模板 3 个可识别，导入目录后在列表可见 |
| 世界 | `world create/list/info` | 通过；世界归属项目，存档标记「待生成」 |
| 开发测试（失败路径） | 假游戏（非 PE 的 `Minecraft.Windows.exe`）→ `dev test --background` | 通过：内核报「无法启动游戏」，宿主写 `failed` 终态，父命令退出码 9 并给出日志路径 |
| 开发测试（正常路径） | 假游戏（编译出的睡眠程序）→ 前台 / 后台 / `status` / `logs` / `stop` | 通过：日志经 pipe → logbuf → `log.txt` 实时到达前台；`stop` 后终态为 `stopped`；重复 `dev test` 报冲突 |
| 管道/自动化 | `out=$(mcdve …)`、`mcdve … | cat`、`--format json | cat` | 修复后均 0.26s 返回（修复前 16.5s，见 §9.2） |
| `dev reload` 投递链路 | WinForms 探针窗口（进程名无关，只按 pid 找）→ `dev reload` | 通过：探针收到 `down:119 / up:119`；窗口标题、句柄、`foreground` 都正确回显 |
| `dev reload` 失败路径 | 未运行 / 已停止 / 辅助包缺失 / 老任务无 `gamePid` / 找不到窗口 | 全部退出码 4 且提示可操作 |
| `dev reload` 单元测试 | lParam 位布局（重复次数 1、扫描码非 0、抬起置位 30/31）、pid=0 不枚举全系统窗口 | 通过（cli 测试增至 14 项） |
| 诊断 | `doctor`（human / json） | 通过；**12 项**检查（新增 AI Skill 与 PATH），JSON 含逐项 `status` 与汇总 |
| **全命令回归（隔离数据目录）** | `build/_tmp/cli-full/run.sh`：8 个命令域 + 全局参数 + 全部错误码 + 守护性检查 | **241 项断言全部通过**。同时校验：用户真实 `projects/games/worlds/config/templates.json` 的 md5 未变、真实项目目录数未变、注入目录/辅助包/造假存档均已回收 |
| 端到端（第三轮实测） | 全新 `--data-dir` 上跑：建项目 → 导游戏 → 设默认 → 建世界 → `dev test` 前台 → `status` → 导出 → `doctor` | 全链路通过，`doctor` 10/10 项 OK、0 警告 |
| 输出协议 | `--format json` 下 stdout 行数 = 1（纯 JSON）；`--verbose` 三行诊断；`--quiet` 只保留结果行 | 通过 |
| **真机验收（真实游戏 3.10.0.448891 / haldra）** | 隔离数据目录导入真实游戏 → 新建独立项目与世界 → `dev test`（后台）→ `dev logs --follow` → `dev reload`（未改/改脚本各一次）→ `world export` → `dev stop` | 全部通过：日志通道连接、辅助包部署、`LoadWindowsAddonPy: realprobeScript.modMain`、世界由游戏生成、重载 `nochange`→`ok`、真实存档导出 13 条目（含 `db/`、`level.dat`、内嵌包清单）、stop 后游戏 6.7 秒退出且注入目录与辅助包回收 |
| **未验证** | 真实登录态（本次用占位凭据）、真实下载、Desktop 手按按键的聊天框文案 | 依赖真实账号/网络/人工观察，未在本轮留档 |

### 9.1 取值类型必须与内核字段一致

`config` 的每个键都对应 `Config` 的一个字段，**类型写错内核直接拒**：

| 键 | 落盘类型 | 说明 |
| --- | --- | --- |
| `dev.default-renderer` | **数字**（u8） | CLI 侧把 `opengl`/`renderdragon` 归一化成 0/1 再写；写字符串会被 `core.config.set` 的 `as_u64()` 拒掉 |
| `dev.hot-reload-key` | 数字（u16 合法码段） | 修饰键（16/17/18）与鼠标键必须被拒 |
| `game.auto-check` / `dev.reload-notify` / `dev.log-filter` / `auth.keep-login` | 布尔 | 接受 true/false/1/0/yes/no/是/否 |
| `default-game` | 字符串或 `null` | 空值 = 未设置（写 `null`，不是空串） |
| 其余文本键 | 字符串 | 空串保留（语义是「用内置默认」） |

### 9.2 实测暴露并修掉的两个缺陷

| 缺陷 | 表现 | 修法 |
| --- | --- | --- |
| **句柄继承泄漏** | `dev test --background` 在管道/命令替换里要等游戏退出才返回（文件重定向却正常） | spawn 宿主前用 `StdioInheritGuard` 清掉标准句柄的继承位（见 §7.3） |
| **默认渲染引擎不可用时直接失败** | 全局默认是 RenderDragon、换到一个只支持 OpenGL 的环境时，`dev test` 直接报错，完全无法开测 | 显式 `--renderer` 仍报错；来自全局默认时退回该环境支持的引擎并提示（见 §7.4） |

回归断言已固化进 `build/_tmp/cli-full/`（管道内命令 < 2s、RD 回退提示）。

### 9.2.1 doctor 的第 11、12 项

| 检查 | 规则（细节见 [AI Skill](AI-Skill.md) 五） |
| --- | --- |
| AI Skill | 扫 4 个 agent 目录；未装 → SKIP；损坏或要求版本高于本机 → WARN；**永不 FAIL** |
| PATH | PATH 里找不到 `mcdve.exe` → WARN（doctor 自己用绝对路径，找不到属正常） |

### 9.3 环境写拦截：**按 exe 所在路径**，与数据目录无关

本轮测试机上有一类现象容易被误判成「数据目录权限坏了」，实测结论是
**跟 exe 所在路径绑定**——同一份二进制，只换位置结果就反转：

| 运行位置 | `doctor` 的文件权限检查 |
| --- | --- |
| `cli/target/release/mcdve.exe` | ❌ 不可写 |
| `cli/target/release/mcdve-copy.exe`（同目录改名副本） | ❌ 不可写 |
| `build/_tmp/m2/mcdve.exe` | ✅ 可读写 |
| `%USERPROFILE%\Desktop\mcdve-test.exe` | ✅ 可读写 |
| `%LOCALAPPDATA%\Programs\mcdve-test\mcdve.exe` | ✅ 可读写 |
| `%TEMP%\mcdve.exe` | ✅ 可读写 |

同一时刻 `bash` 能写该数据目录、Desktop 一直在写它、`--data-dir` 换成别的目录
一样失败 → **不是数据目录的 ACL 问题**，是这台机器对 `cli/target/release\` 下
进程施加的整体写限制（安全软件/沙箱/受限身份一类）。同代码的内核 sidecar 与
独立诊断程序均无此现象。另有一次观测到「刚链接出来的测试二进制写 `%TEMP%` 被拒
几秒」，属同一机制的时间窗表现。

**产品侧不做规避，只做准确诊断**：`doctor` 的权限检查现在连做两个探针
（数据目录 + 系统临时目录），据此区分两种完全不同的原因，并在 FAIL 后缩进打印
处理建议（JSON 里是 `hint` 字段）：

| 探针结果 | 判定与建议 |
| --- | --- |
| 数据目录失败、临时目录成功 | 只有该目录不可写 → 查它的 ACL / 只读属性（附当前程序路径） |
| 两者都失败 | 本进程被整体限制（安全软件/沙箱/受限身份），不是目录权限问题（附当前程序路径），建议把 exe 复制/安装到普通目录后重试 |

检测用例：涉及文件写入的单测会先探测写权限，探测不通就跳过并打印原因
（不把环境问题算成红灯）。

顺带修掉一处**真的会误导排查**的问题：`atomic_io` 写入失败时原本只打印目标路径
与临时文件路径，丢掉了 OS 错误。现在错误文案带上 `err`，并明确说「写入临时文件出错」。

---

## 十、扩展点

| 想加的东西 | 改哪里 |
| --- | --- |
| 新子命令 | `cli/src/cmds/<域>.rs` 的 `enum` + `run()`，`main.rs` 的 `Command`/`dispatch` 各加一行 |
| 新配置项 | `core` 的 `Config` 字段 + `core.config.set` 分支 + `cli/src/cmds/config.rs` 的 `ITEMS` |
| 新内核能力 | 先加 `core/src/route.rs` 的方法（sidecar 与 CLI 同时获得），再在 CLI 侧薄封装 |
| 下载 / 登录接入 | 需要先有 Rust 侧 HTTPS 与解压能力（或把主进程做成服务），届时同步改 §6 |

`ITEMS` 与 `Config` 字段**必须一一对应**：多一项 = CLI 报「未知配置项」，
少一项 = 用户在命令行改不到。
