# MCDevHelper 游戏内热重载实现分析

> 分析对象：[xiaobo121388/MCDevHelper](https://github.com/xiaobo121388/MCDevHelper)（Tauri + Rust + React）
> 上游依赖：[GitHub-Zero123/MCDevTool](https://github.com/GitHub-Zero123/MCDevTool)（C++，MCDK 运行包）
> 用途：为 MCDevStudio 的 P1 待办「模组热重载」提供可直接参考的实现路径。
> 配套：[功能清单](功能清单.md)、[启动测试](启动测试.md)、[mcdev_income 登录与下载实现分析](mcdev_income登录与下载实现分析.md)

## 阅读约定

- 所有结论标注 `文件:行号`。MCDevHelper 行号基于 `main` 分支 commit `1929884621b42b9a509440e9a42583e5c3f04839`；MCDevTool 行号基于 commit `b2c02a4c84eef3f5a077fa7e7246ec4fc0611efc`（`docs/mcdk-editor.md:11` 引用的固定提交，与本仓库一致）。
- 路径若无前缀，均相对各仓库根目录。
- 证据强度分三级：**源码直读**（默认可信）、**仓库自带说明**（`docs/`，未独立复核）、**官方文档查证**（ModSDK 3.10 快照，见 `modsdk-hot-reload.md`）。
- 本文只做静态分析，**未运行该程序、未实机热重载**。涉及「运行时实际表现」的判断均属推断，已显式标注。

---

## 零、先说结论

**MCDevHelper 自身不实现热重载。** 它只做三件事：

1. 用 `.mcdev.json` 保存五类自动热重载开关与四个热重载按键；
2. 在启动 MCDK 时按条件追加 `--hot-reload` 参数；
3. 校验、安装、升级 MCDK 二进制。

真正的热重载引擎在**上游 MCDK**（`mcdk.exe`，C++），分三层：

```
┌─ 层 1：MCDK 主进程（C++，跑在游戏外部）
│   文件监听 ReadDirectoryChangesW → 100ms 防抖 → 前台门控 → 触发
│   IPC 服务端（TCP）
│
├─ 层 2：游戏内注入的「调试 Mod」（Python 2.7，跑在游戏内）
│   OnKeyPressInGame 按键监听 + IPC 客户端（主动连 localhost）
│
└─ 层 3：游戏引擎内部模块（不公开）
    clientlevel.reload_one_shader / reload_one_material_file /
    _particle_system.load / refresh_addons / restart_local_game
```

一句话概括机制：**MCDK 在外面盯文件，文件变化（或玩家按键）触发后，通过一条本地 TCP 把「要重载谁」告诉游戏里的调试 Mod，调试 Mod 再调引擎内部接口完成重载。**

五类资源的重载路径各不相同，其中 **UI 重载是唯一一条不走 Python 的路**——它靠 PostMessage 模拟 Ctrl+R。

---

## 一、MCDevHelper 承担的部分

### 1.1 配置面：坐落在 `.mcdev.json`

热重载相关字段全部位于组件根目录的 `.mcdev.json`（JSONC 格式）。

| 字段 | 类型 | 含义 | 代码位置 |
| --- | --- | --- | --- |
| `auto_hot_reload_mods` | bool | Python / Mod 脚本自动热重载 | `crates/mcdh-core/src/mcdk_config.rs:217` |
| `auto_hot_reload_ui` | bool | JSON UI 自动热重载 | `mcdk_config.rs:218` |
| `auto_hot_reload_shaders` | bool | Shader 自动热重载 | `mcdk_config.rs:219` |
| `auto_hot_reload_materials` | bool | 材质自动热重载 | `mcdk_config.rs:220` |
| `auto_hot_reload_particles` | bool | 粒子自动热重载 | `mcdk_config.rs:221` |
| `included_mod_dirs[].hot_reload` | bool | 该 Mod 目录是否参与热重载 | `mcdk_config.rs:257-259` |
| `debug_options.reload_key` | 数字字符串 | 脚本重载键码 | `mcdk_config.rs:235-240` |
| `debug_options.reload_world_key` | 数字字符串 | 世界重载键码 | 同上 |
| `debug_options.reload_addon_key` | 数字字符串 | Addon 重载键码 | 同上 |
| `debug_options.reload_shaders_key` | 数字字符串 | Shader 重载键码 | 同上 |
| `debug_options.reload_key_global` | bool | 全局重载按键（任意界面生效） | `mcdk_config.rs:228` |
| `include_debug_mod` | bool | 是否加载调试 Mod | `mcdk_config.rs:214` |

键码校验规则（`mcdk_config.rs:238-240`）：必须是能 `parse::<u16>()` 且 `<= 255` 的字符串，或空字符串（表示未绑定）。这与 Win32 虚拟键码值域一致。

`included_mod_dirs` 支持两种写法（`mcdk_config.rs:247-261`）：纯字符串，或 `{path, enabled, hot_reload}` 对象。上限 128 项。

> **关键点**：MCDevHelper 对 `debug_options` 只做**透传校验**，不解释其中任何语义。字段白名单在 `mcdk_config.rs:196-268` 的 `validate_edit` 里，除此之外一律拒绝写入（返回「不支持的配置字段或无效值」）。

### 1.2 编辑器：按键捕获与「仅单键」约束

前端在「调试」页提供四个按键绑定控件（`src/McdkConfigFields.tsx:82-83`）：

```tsx
{[["reload_key", "脚本重载"], ["reload_world_key", "世界重载"],
  ["reload_addon_key", "Addon 重载"], ["reload_shaders_key", "Shader 重载"]]
  .map(([key, label]) => (/* McdkKeyBinding valueAt(data, "debug_options." + key) */))}
```

录入逻辑（`src/McdkKeyBinding.tsx:11-24`）：

| 行为 | 实现 |
| --- | --- |
| 只响应抬起 | 修饰键在 `onKeyUp` 时才 `finish()`（`:29`），普通键在 `onKeyDown` 立即 `finish()`（`:23`） |
| 拒绝组合键 | `modifierCount > (isModifier ? 1 : 0)` 时报错「MCDK 仅支持单个按键」（`:20`） |
| 忽略长按重复 | `if (event.repeat) return;`（`:16`） |
| 忽略输入法组字 | `virtualKey()` 里 `event.isComposing \|\| keyCode === 229` 返回 `undefined`（`src/mcdkKeys.ts:32`） |
| Tab / Escape | 取消录入态，Escape 额外 `preventDefault`（`:14`） |

键码映射（`src/mcdkKeys.ts:31-39`）优先用 WebView2 的 `event.keyCode`（保留 Num Lock 与键盘布局语义），退化时按 `event.code` 反推：`KeyA-Z` → 65-90，`Digit0-9` → 48-57，`Numpad0-9` → 96-105，`F1-F24` → 112-135。

反向显示（`src/mcdkKeys.ts:11-19`）：字母数字直接显示字符，F 键显示 `F<n>`，小键盘显示 `Num <n>`，其余查表，未知显示 `VK 0x??`。

> 注意 `mcdkKeys.ts:16` 的 F 键区间是 `112..135`，即 F1~F24；而 ModSDK 文档侧 `KeyBoardType` 只定义到 `KEY_F13 = 124`。使用 F14~F24 时游戏内是否识别**无文档依据**。

### 1.3 启动参数：`--hot-reload` 的追加条件

MCDevHelper 在组装 `mcdk.exe` 命令行时，**只有以组件为目标的隔离会话**才追加 `--hot-reload`（`src-tauri/src/mcdk_launch.rs:181-199`）：

```rust
let mut args: Vec<OsString> = ["run", "--session", &slot, "--lane", level, "--lane-root"]
    .into_iter().map(Into::into).collect();
args.push(profile.join("data").into_os_string());
if component_id.is_some() {
    args.push("--hot-reload".into());     // ← 仅组件会话
}
if let Some(config) = config {
    // 写 profile/launch.json 后追加 --config <path>
}
```

由此可推出两条边界：

- **空白游戏（`LaunchTarget::Blank`）永不带 `--hot-reload`**。它的 `config` 也把 `include_debug_mod` 显式置 `false`（`mcdk_launch.rs:147`），即空白会话完全没有调试能力。
- 非隔离会话（MCDK < 1.6.5，无 `--lane` 支持）直接 `return`（`mcdk_launch.rs:164-171`），参数为空——即老版本 MCDK 下热重载同样不可用。

`--hot-reload` 在 MCDK 侧是**放行开关**：它不打开任何功能，只是不否决配置里的开关（见 2.1）。

### 1.4 会话与互斥

热重载与「会话」强绑定：

| 机制 | 位置 | 说明 |
| --- | --- | --- |
| 会话记录 | `crates/mcdh-core/src/mcdk_session.rs:9-19` | `McdkSession` 含 `lane`、`component_path`、`pid`、`created_at` |
| 存活校验 | `mcdk_session.rs:68-72` | 比对 `created_at` + 可执行路径，防 PID 复用误判 |
| 运行中禁改 | `mcdk_session.rs:99-117` | `assert_component_idle`：组件在跑时，配置保存一律报错「组件正在 MCDK 中运行，请先退出游戏再修改或移动组件」 |
| 启动/退出刷新 | `mcdk_launch.rs:62-83`、`mcdk_launch.rs:241-259` | 起进程后挂线程等退出；另有 1 秒轮询 `monitor` |

**这意味着改热重载开关必须退出游戏。** 这是产品取舍：避免运行中改配置导致 watcher 集合与磁盘配置不一致。

### 1.5 MCDK 二进制管理

不是本文重点，但与热重载能否启用直接相关：`--hot-reload` 只在 `supports_lanes()` 为真时才有意义，而它要求版本 `>= 1.6.5` 且发行包含 `mcdev-lane-shim.dll`（`crates/mcdh-core/src/mcdk.rs:77-81`）。

发行包三个成员（`mcdk.rs:20`）：`mcdk.exe`、`mcdev-lane-shim.dll`、`mcdev-tracy-bridge.dll`。校验时逐成员比对 SHA-256，并对 `mcdk.exe` 额外做 PE x64 头校验（`mcdk.rs:351-403`）。

---

## 二、MCDK 侧：热重载引擎（源码直读）

### 2.1 `--hot-reload` 的真实语义：否决权，不是开关

`tools/mcdk/src/cli.cpp:112-135` 的帮助原文：

> `mcdk call reload_scripts` 同步重载改过的 py，返回重载与失败的模块
> （自动热更新默认关闭，需要时 run 加 `--hot-reload`）

但代码实现与这句措辞有微妙差异，必须说清。`--hot-reload` **本身不打开任何开关**，它只是「不否决」配置（`cli.cpp:363-370`）：

```cpp
// 自动化默认不自动热更新：代码何时生效由 reload_scripts 决定，
// 同一工程的多个会话也不会被一次保存一起带动。
if (!options.hotReload) {
    config.hotReload.mods      = false;
    config.hotReload.ui        = false;
    config.hotReload.shaders   = false;
    config.hotReload.materials = false;
    config.hotReload.particles = false;
}
```

而配置的**默认值**是（`tools/mcdk/include/mcdk/settings.hpp:29-35`）：

```cpp
struct HotReloadConfig {
    bool mods      = true;    // 默认开
    bool ui        = false;   // 默认关
    bool shaders   = false;   // 默认关
    bool materials = false;   // 默认关
    bool particles = false;   // 默认关
};
```

两者组合后的真实行为：

| 场景 | `mods` | `ui` / `shaders` / `materials` / `particles` |
| --- | --- | --- |
| 不传 `--hot-reload` | **强制 false** | 强制 false |
| 传 `--hot-reload`，`.mcdev.json` 未写这些字段 | **true**（走默认值） | false |
| 传 `--hot-reload`，`.mcdev.json` 显式写了 | 按配置 | 按配置 |

**结论：`--hot-reload` 是「允许热重载生效」的放行开关，不是「开启热重载」的开关。** 传了它，`.mcdev.json` 的 `auto_hot_reload_*` 才被尊重；不传则五类全部作废，无论配置怎么写。

这解释了 MCDevHelper 为什么必须显式追加 `--hot-reload`——`src-tauri/src/mcdk_launch.rs:187` 那一行不是可选优化，而是让用户在可视化编辑器里配的开关能真正生效的前提。

> 设计意图：自动化场景下「保存即重载」会让同一工程的多会话被一次保存同时带动，因此默认否决，改为显式调用 `mcdk call reload_scripts`。这也解释了为什么 `mods` 默认 `true` 而其余四项 `false`：Python 脚本热重载是最高频需求；UI/资源类副作用大（编译耗时、可能报依赖错误），默认保守。

### 2.2 三层监听原语

公共层 `include/mcdevtool/reload.h` + `src/reload.cpp` 只提供「监听 + 防抖 + 回调」，不含任何重载语义。

`src/reload.cpp` 的关键常量与行为：

| 项 | 值 | 位置 |
| --- | --- | --- |
| 监听 API | `ReadDirectoryChangesW` | `startWatch()` |
| 递归 | `TRUE`（`bWatchSubtree`） | 同上 |
| 过滤器 | `FILE_NOTIFY_CHANGE_LAST_WRITE` | `WATCH_FILTER` |
| 防抖窗口 | `100` ms | `DEBOUNCE_MS` |
| 缓冲区 | `64 KiB` | `BUFFER_SIZE` |
| 只处理的动作 | `FILE_ACTION_MODIFIED` | 事件循环 |

源码注释明确（`reload.cpp`）：

> 仅监听文件内容修改，不监听新增/删除/重命名

**这是一个重要限制**：新建 `.py` 文件、删除文件、重命名文件都**不会**触发重载。而这恰好对应 ModSDK 官方文档的说法——「涉及全局变量、新增类/文件等可能无法生效」（见 4.2）。两者互相印证。

目录句柄以 `FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OVERLAPPED` 打开，用 `WaitForMultipleObjects` 同时等多个目录事件与停止事件。

另一个原语 `watchProcessForegroundWindow`（`reload.cpp`）每 **80ms** 轮询一次 `GetForegroundWindow()` + `GetWindowThreadProcessId()`，比对目标 pid，变化时回调 `onFocusChanged(bool)`。

### 2.3 前台门控状态机

`HotReloadWatcherTask`（`include/mcdevtool/debug.h`，实现 `src/debug.cpp:631-749`）把两个原语组合成一个状态机：

```cpp
// src/debug.cpp:659-680
fileWatcherThread = watchAndReloadFiles(mModDirs,
    [this](const path& p) {
        this->onFileChanged(p);
        bool shouldReload = false;
        { std::lock_guard lock(mStateMutex);
          mNeedUpdate = true;                  // 先记「待重载」
          if (mIsForeground) { mNeedUpdate = false; shouldReload = true; } }
        if (shouldReload) this->onHotReloadTriggered();
    },
    [this](const path& p) { return this->shouldWatchFile(p); },
    &mStopFlag);
```

```cpp
// src/debug.cpp:689-706
processWatcherThread = watchProcessForegroundWindow(mProcessId,
    [this](bool isForeground) {
        bool shouldReload = false;
        { std::lock_guard lock(mStateMutex);
          mIsForeground = isForeground;
          if (isForeground && mNeedUpdate) { mNeedUpdate = false; shouldReload = true; } }
        if (shouldReload) this->onHotReloadTriggered();
    },
    &mStopFlag);
```

语义：**文件改了但游戏不在前台，就只标记 `mNeedUpdate`；等玩家切回游戏那一瞬间才真正执行重载。**

这条设计对付的是「编辑器保存后焦点在 IDE，重载会打断玩家」的问题。也解释了 `docs/shader-reload.md` 的措辞「**在回到游戏前台时**调用底层单文件 Shader 重载接口」。

`setRequireForeground(false)` 可关闭该门控（注释：「关闭后文件一变就触发，不等游戏窗口回到前台」）。MCDK 在自动化会话下会关掉它（`tools/mcdk/src/game_process.cpp:1251`）：

```cpp
// 自动化会话的窗口多半不在前台，等焦点就永远不会重载。
const bool requireForeground = userConfig.automation.sessionName.empty();
```

### 2.4 五个 watcher 的过滤与去重

五类资源各有一个 `HotReloadWatcherTask` 子类（`tools/mcdk/include/mcdk/hotreload.hpp`，实现 `tools/mcdk/src/hotreload.cpp`）：

| Watcher | 监听文件 | 去重键 | 触发消息 |
| --- | --- | --- | --- |
| `PyReloadWatcherTask` | `.py`，且必须位于含 `manifest.json` 的包目录内（`hotreload.cpp:74-86`） | 模块名 `a.b.c`（`pyPathToModuleName`，`:120-161`） | 「检测到修改，已触发热更新。」 |
| `UiReloadWatcherTask` | `.json` | 仅一个 `mDirty` 布尔位（`:173-195`） | 「Detected JSON UI changes」 |
| `ShaderReloadWatcherTask` | 任意常规文件（`:288-290`） | 相对 `shaders` 的路径 | 「Detected shader changes」 |
| `MaterialReloadWatcherTask` | `.json` + 前缀 `materials/`（`:312`） | 相对路径 | 「Detected material changes」 |
| `ParticleReloadWatcherTask` | `.json` + 前缀 `particles/`（`:334`） | 相对路径 | 「Detected particle changes」 |

两种去重策略：

- **脚本**：`mCachedPyModulePaths` 累积路径 → `onHotReloadTriggered` 时 `swap` 出来转成模块名列表（`:94-118`）。注释明说 `swap` 是为了「让文件系统遍历永远不阻塞生产者」。
- **UI / Shader / Material / Particle**：`IncrementalReloadWatcherTask` 基类用 `mCachedReloadNames` 集合累积，触发时整体取出并清空（`:228-242`）。

**Py 的模块名推导**（`hotreload.cpp:120-161`）是理解「哪些文件改动能生效」的关键：

1. 从变更文件向上找，直到遇到含 `manifest.json` 的目录；
2. 若先撞到 Mod 根目录（`mModRootDirectoryPaths`）则放弃；
3. 取相对路径，去掉 `.py` 后缀，用 `.` 连接。

例：`<包>/Scripts/foo/bar.py` → `Scripts.foo.bar`。这也说明**为什么新建文件无效**：`updata_all` / `update` 都只处理已在 `sys.modules` 里的模块。

JSON 类 watcher 会先做语法校验（`isValidHotReloadJsonFile`，`:29-44`）：JSON 不合法时输出警告并**跳过**本次重载，不会把非法 JSON 塞进引擎。

> Material 与 Particle 的产物在 Python 侧还会再做一次 `startswith` 补前缀（见 3.4），属于双保险。

### 2.5 监听目录的来源

`tools/mcdk/src/game_process.cpp:180-232`：

```cpp
const bool autoHotReload          = userConfig.hotReload.mods;
const bool autoHotReloadUi        = userConfig.hotReload.ui;
const bool autoHotReloadShaders   = userConfig.hotReload.shaders;
const bool autoHotReloadMaterials = userConfig.hotReload.materials;
const bool autoHotReloadParticles = userConfig.hotReload.particles;
```

五类目录的收集路径各不相同：

| 类别 | 目录来源 | 代码 |
| --- | --- | --- |
| `mods` | `.mcdev.json` 里 `enabled && hot_reload` 的 Mod 目录**原始路径** | `mod_dir_config.cpp:56-65`（`toPathList`） |
| `ui` | 资源包根下的 `ui/` 子目录 | `game_process.cpp:214-216` |
| `shaders` | 资源包根下的 `shaders/` 子目录 | `:217-219` |
| `materials` | 资源包根下的 `materials/` 子目录 | `:220-222` |
| `particles` | 资源包根下的 `particles/` 子目录 | `:223-225` |

**「资源包」的筛选条件**（`mod_dir_config.cpp:67-86`）：只取 `PackType::RESOURCE`、且**真实源路径位于某个热重载 Mod 根目录之内**的包。也就是说，只有被标记 `hot_reload: true` 的那些 Mod 目录对应的资源包才会被监听，不是全盘扫描。

子目录收集用的是**直接拼接 + 必须存在**（`mod_dir_config.cpp:88-106`）：`resourcePackPath / "ui"` 之类，`is_directory` 为假则跳过。因此**资源包里没有 `shaders/` 目录时，该类热重载静默不启用**——不会报错，也没有提示。

两条启用条件（`game_process.cpp:226-232`）：

```cpp
bool enablePyHotReload = autoHotReload && !hotReloadDirs.empty();   // 开关 && 目录非空
bool enableAnyHotReload = enablePyHotReload || enableUiHotReload || ...;
bool enableIPC = mcpServerConfig.enabled || enableAnyHotReload || hostBridgeConfig.enabled;
```

**注意最后一行**：`enableAnyHotReload` 会反过来开启 IPC。这形成一个隐含依赖——**自动热重载开着，IPC 服务就一定起**。

但「IPC 服务起来」不等于「游戏内有人在听」。IPC 的另一端是调试 Mod（3.3 的 TCP 客户端），它只在 `include_debug_mod: true` 时才会被注册进游戏（3.1）。所以 `include_debug_mod: false` 时会出现这种组合：

- watcher 正常启动，文件变化被正常检测到；
- MCDK 侧 `ipcServer->getClientCount() == 0`（没有客户端连上来）；
- 每个 action 都会命中「IPC is not connected」分支，输出黄色提示并跳过（`game_process.cpp:740-746`、`:789-795` 等）。

也就是说，**热重载能否工作 = `--hot-reload`（放行） && `auto_hot_reload_*`（开关） && `include_debug_mod`（执行体）**，三个条件全部成立才有效。缺任何一个都不会报错崩溃，只会静默降级——这是这套设计的一个 usability 陷阱。

每个 watcher 仅在对应 `enable*HotReload` 为真时才 `start()`（`:1265-1305`），启动时会把实际监听的目录清单打印到控制台。

---

## 三、游戏内：被注入的调试 Mod（Python 2.7）

这一层是热重载真正的执行体，也是整个设计里最容易被忽略的部分。

### 3.1 调试 Mod 从哪来

源码在 `mods/INCLUDE_TEST_MOD/`，由 `mods/generate.py` 在构建期用 `EmbedResGenerator` 转成 C++ 字节数组（`generate.py:191-201`，输出 `mods/Resource/INCLUDE_MOD.cpp`，命名空间 `INCLUDE_MOD_RES`），**编译进 `mcdk.exe`**。

运行时由 `tools/mcdk/src/mod_register.cpp:13-46` 落地：

```cpp
const auto manifest = INCLUDE_MOD_RES::resourceMap.at("manifest.json");
// 解析 uuid 与 PackType，决定落到 behavior 还是 resource 根
auto uuidWithoutDashes = info.uuid;
std::erase(uuidWithoutDashes, '-');
const auto target = outputDirectory / uuidWithoutDashes;
// 逐文件写出 resourceMap 的每个条目
```

即：**每次启动都把内置调试 Mod 解包到运行时包目录 `games/com.netease/<uuid无横线>/`**，游戏按正常 Addon 加载它。

注册的触发点在 `tools/mcdk/src/application.cpp:128-137`：

```cpp
std::vector<MCDevTool::Addon::PackInfo> linkedPacks;
const auto linkPacks = [&](const MCDevTool::RuntimePackRoots& roots) {
    std::cout << "[MCDK] Addons\n";
    if (config.includeDebugMod) {
        auto debugMod = mcdk::registerDebugMod(roots);
        std::cout << "  Debug    UUID=" << debugMod.uuid << "\n";
        linkedPacks.push_back(std::move(debugMod));
    }
    mcdk::linkUserConfigModDirs(modDirConfigs, linkedPacks, roots);
};
```

**即 `include_debug_mod: false` 时调试 Mod 根本不落地**，热重载与 IPC 全部失去执行体。这与是否传 `--hot-reload` 无关——两者是正交的两个条件，缺一不可。

`include_debug_mod` 在 MCDK 侧对应 `userConfig.includeDebugMod`，另控制两件事：

- 调试能力总开关（`game_process.cpp:540`）：`debugCapabilityEnabled = userConfig.includeDebugMod && enableIPC`；
- 日志过滤（`game_process.cpp:1228`）：`bool filterPython = userConfig.includeDebugMod;`

### 3.2 按键监听：走 ModSDK 官方事件

`mods/INCLUDE_TEST_MOD/DEBUG_ENV_SCRIPT/modMain.py:88-103`：

```python
def CLOnKeyPressInGame(args={}):
    if args["isDown"] != "0":          # 只处理抬起
        return
    if args["screenName"] != "hud_screen" and not DEBUG_CONFIG.get("reload_key_global", False):
        return                          # 非 HUD 界面要求开启「全局重载按键」
    key = args["key"]
    if key == str(DEBUG_CONFIG.get("reload_key", "82")):        RELOAD_MOD()
    elif key == str(DEBUG_CONFIG.get("reload_world_key", "")):  RELOAD_WORLD()
    elif key == str(DEBUG_CONFIG.get("reload_addon_key", "")):  RELOAD_ADDON()
    elif key == str(DEBUG_CONFIG.get("reload_shaders_key", "")): RELOAD_SHADERS()
```

注册方式（`modMain.py:124`）：

```python
LoaderSystem.getSystem().nativeStaticListen("OnKeyPressInGame", CLOnKeyPressInGame)
```

四个关键设计点：

1. **只响应抬起**（`isDown != "0"` 就 return）。与 MCDevHelper 前端「修饰键在 onKeyUp 完成」的录入语义一致。
2. **`reload_key` 默认 `"82"`**，即字母 R。其余三个默认空串——空串永不等于任何 `key`，等于禁用。
3. **`screenName != "hud_screen"` 时需 `reload_key_global` 为真**。这正是「全局重载按键」的真实含义：**它不是另一套按键，而是「是否允许在非 HUD 界面也响应这四个键」的开关**。
   > MCDevHelper 的 UI 把它渲染成一个独立 Toggle（`McdkConfigFields.tsx:83`），但语义上它修饰的是那四个已有按键，不引入第五个键。
4. 键码以**字符串**比较，与 ModSDK `OnKeyPressInGame` 的 `key` 参数是「int 转成的 str」完全对应（见 4.1）。

**一条硬证据说明按键完全在游戏内处理**：整个 MCDK C++ 代码里**没有任何一处消费 `reload_key` 等字段的逻辑**。全仓检索 `reload_key` 的 12 处命中只分布在：

- `README.md`（文档说明）；
- `tests/game_environment_test.cpp`（验证环境变量透传的测试）；
- `mods/INCLUDE_TEST_MOD/DEBUG_ENV_SCRIPT/modMain.py`（真正的消费点）。

C++ 侧唯一相关动作是把 `debug_options` 整个对象序列化成 JSON 塞进环境变量（`tools/mcdk/src/config.cpp:82-89`）：

```cpp
void parseDebugOptions(const Json& root, DebugModOptions& options) {
    const auto value = root.find("debug_options");
    if (value == root.end() || !value->is_object()) return;
    // Serialize the README-defined object once; the embedded Python module is the only consumer of this data.
    options.serializedJson = value->dump();
}
```

源码注释直接写明：**「the embedded Python module is the only consumer of this data」**。

这带来一个重要的架构结论：**MCDK 主进程完全不知道按键绑定是什么，它只是把 JSON 转发给游戏**。因此热重载按键的语义（哪个键、是否全局）100% 由 Python 侧决定，C++ 改按键逻辑不影响它。

### 3.3 私有 IPC：MCDK ↔ 游戏内

`Config.py:33-54` 通过环境变量取配置：

```python
DEBUG_CONFIG     = _GET_JSON_ENV("MCDEV_DEBUG_OPTIONS", dict, {})   # debug_options 整体透传
TARGET_MOD_DIRS  = _GET_JSON_ENV("MCDEV_TARGET_MOD_DIRS", list, [])
LOG_PROTOCOL     = os.getenv("MCDEV_LOG_PROTOCOL", "0")
GET_DEBUG_IPC_PORT()  # 读 MCDEV_DEBUG_IPC_PORT
```

`IPCSystem.py:22-23, 517-535` 定义了二进制协议 `[2B TypeID][4B 长度][数据]`，调试 Mod 作为 **TCP 客户端**连 `localhost:<port>`（`:114-120`），MCDK 主进程是服务端（`DebugIPCServer`）。

TypeID 分发表（`IPCSystem.py:517-528`）：

| TypeID | 处理函数 | 实际动作 |
| --- | --- | --- |
| 1 | `AUTO_RELOAD` | `Game.RELOAD_MOD()` → 全量扫描重载 |
| 2 | `FAST_RELOAD` | 按传入的模块名列表逐个重载 |
| 3 | `EXEC_CLIENT_CODE` | 在客户端主线程 `exec` 代码 |
| 4 | `EXEC_SERVER_CODE` | 在服务端主线程 `exec` 代码 |
| 5 | `RELOAD_GAME` | `Game.RELOAD_WORLD()` |
| 6 | `RELOAD_SHADERS` | `Game.RELOAD_SHADERS()` |
| 7 | `RELOAD_ONCE_SHADERS` | `clientApi.ReloadOneShader(name)` |
| 8 | `RELOAD_ADDON_AND_GAME` | `RELOAD_ADDON()` + `RELOAD_WORLD()` |

另有 JSON 方法（`:529-535`）：`ping`、`execute_code`、`reload_scripts`。

**线程约束**：所有游戏 API 调用都必须回到主线程。`CALL_ON_CLIENT_THREAD` / `CALL_ON_SERVER_THREAD`（`:413-458`）用 `AddTimer(0, task)` 把闭包投递到主线程，再用 `threading.Event` 阻塞等待，默认超时 10 秒。这是「网络线程 ↔ 游戏主线程」的标准桥法。

### 3.4 五个动作的真实实现

`mods/INCLUDE_TEST_MOD/DEBUG_ENV_SCRIPT/Game.py`：

```python
def _RELOAD_MOD():                       # 全量重载（对应 auto_hot_reload_mods 与 TypeID 1）
    for rootModDir in TARGET_MOD_DIRS:
        if xupdate.updata_all(rootModDir):
            state = True

def RELOAD_ADDON():                      # Addon 重载（reload_addon_key）
    clientlevel.refresh_addons()

def RELOAD_WORLD():                      # 世界重载（reload_world_key）
    clientlevel.restart_local_game()

def RELOAD_SHADERS():                    # Shader 重载（reload_shaders_key）
    clientApi.ReloadAllShaders()
```

`RELOAD_CHANGED_SCRIPTS()`（`Game.py:28-55`）是增量版：遍历 `sys.modules`，用 `__file__` 反查磁盘路径，比较 `st_mtime > since`，逐个 `xupdate.update(name)`，**每个模块单独捕获异常**（注释：「一个失败不影响其余模块」），返回 `{updated, failed}`。

> 这对应 MCDK 帮助里那句提醒（`cli.cpp:126-129`）：
> 「一次改了很多 py 时，模块逐个重载，可能读到彼此的新旧版本而报错，这不是代码本身的问题。此时重载存档，不要为了让热更新通过往代码里加 getattr、try 之类的兜底。」

Shader / Material / Particle **不走调试 Mod 里的固定函数**，而是由 MCDK 现场**生成 Python 源码字符串**，经 IPC `execute_code` 送进游戏 `exec`（`tools/mcdk/src/reload_code.cpp`）：

| 资源 | 生成的 Python 调用 | 备注 |
| --- | --- | --- |
| Shader | `clientlevel.reload_one_shader(shader_name, check_syntax)` | `:38`，无特性探测 |
| Material | `clientlevel.reload_one_material_file(material_path, check_syntax)` | `:80-83`，先 `hasattr` 探测，缺则返回 `unsupported`，提示「requires MC 3.9 or newer」 |
| Particle | `_particle_system.load(particle_path)` | `:129-132`，先探测，缺则 `ok=False, unsupported=True` |

生成代码内置 `try/except`，统一回传 `{ok, attempted, reloaded, failed[], unsupported}`。Material / Particle 在 Python 侧还会补一次前缀（`:88-89`、`:137-138`）。

**这是整个实现里最取巧的一环**：不写死五个固定 IPC 消息，而是让 C++ 生成 Python 源码动态执行，从而在不重新编译的情况下适配不同游戏版本的内部接口。

### 3.5 Shader 路径规则（上游文档已明确）

`docs/shader-reload.md` 是上游唯一专门讲热重载的文档，明确了 `shaderName` 的构造规则：

- 使用**相对** `shaders` 目录的路径；
- 嵌套目录用 `/`；
- **不要**带 `shaders/` 前缀；
- 底层接口可接受前导 `/`，但工具侧统一不带；
- 建议带扩展名（部分路径不带扩展名也能过，但不作为稳定约定）。

有效示例：

```python
clientlevel.reload_one_shader("entity.fragment", True)
clientlevel.reload_one_shader("effects/bloom.fragment", True)
```

错误示例：

```python
clientlevel.reload_one_shader("shaders/entity.fragment", True)      # 多了 shaders/ 前缀
```

这与 `IncrementalReloadWatcherTask::pathToReloadName`（`tools/mcdk/src/hotreload.cpp:255-268`）的实现一致：取相对监听根目录的路径，`ShaderReloadWatcherTask` 的 `reloadNamePrefix()` 返回空（基类默认，`:248`），而 Material / Particle 分别返回 `"materials/"` 与 `"particles/"`。

文档还提示了性能与副作用（原文）：

> 单文件 Shader 重载仍然可能耗时较长，因为引擎可能会编译并校验相关 Shader 状态。
> 如果修改内容涉及共享 include、材质、渲染管线配置，或多个 Shader 文件之间存在依赖关系，底层引擎仍可能触发相关 Shader 编译或报出依赖错误。

代码侧对此的应对是给 Shader/Material/Particle 的执行超时设为 **60 秒**（`game_process.cpp:800`、`:834`、`:876`），而 UI 快照与代码执行是 10 秒。

### 3.6 UI 重载：唯一不走 Python 的一条路

UI 重载（`game_process.cpp:739-787`）流程与其余四类完全不同：

1. 先判定 IPC 已连接（否则提示「The player may not be in game」）；
2. 通过 IPC 执行 `buildPreparePreserveModUiPythonCode()`，**冻结 ModSDK 侧 UI 快照**（10 秒超时）；
3. 调 `MCDevTool::Style::triggerMinecraftUiReloadShortcut(pid)`；
4. 失败则执行 `buildRestorePreservedModUiPythonCode()` 回滚。

第 2 步的「冻结」具体做了什么（`tools/mcdk/src/jsonui_reload_support.cpp:240-266`）：

```python
state = _state()
listener = _McdkUiReloadAfter()
state['records'] = records                        # 记录当前 UI 栈
state['user_screen_defs'] = user_screen_defs      # 记录 ModSDK 自定义界面定义
eventUtil.instance.ListenForEngineClient(
    'UIDefReloadSceneStackAfter', listener, listener.UIDefReloadSceneStackAfter)
clear_stack_ok = _safe_call(lambda: mgr.clear_stack(), None)
uninit_ok = True
try:
    mgr.uninit()                                  # 卸载 ModSDK UI 管理器
except Exception as exc:
    uninit_ok = False
```

返回体里的注释直说了意图：

> Frozen a temporary ModSDK user UI snapshot. Ctrl+R must be triggered after this returns; restore runs after `UIDefReloadSceneStackAfter`.

第 3 步的实现（`src/style.cpp:326-355`）是**向游戏窗口投递模拟 Ctrl+R**：

```cpp
const bool ok = PostMessageW(hwnd, WM_KEYDOWN, VK_CONTROL, makeKeyLParam(VK_CONTROL, false))
             && PostMessageW(hwnd, WM_KEYDOWN, 'R',           makeKeyLParam('R', false))
             && PostMessageW(hwnd, WM_KEYUP,   'R',           makeKeyLParam('R', true))
             && PostMessageW(hwnd, WM_KEYUP,   VK_CONTROL,    makeKeyLParam(VK_CONTROL, true));
```

前置条件：能找到游戏窗口（`findMinecraftWindow(pid)`）且窗口未最小化（`IsIconic`）。

第 4 步的恢复靠监听引擎事件 `UIDefReloadSceneStackAfter`——**等引擎把 UI 定义重载完之后**，再把 ModSDK 的界面栈重新装回去。

为什么必须这样？因为 JSON UI 的重载能力不在 Python 侧暴露，官方 ModSDK 文档也没有「重载 UI 定义」的 API（见 4.3），只能借用游戏自带的开发者快捷键。**先冻结 ModSDK 自有 UI 快照，是为了防止 Ctrl+R 把动态创建的 ModSDK 界面一起清掉**——这是该方案最关键的防护，也说明这条路径本质上是「借用 + 补偿」而非原生支持。

---

## 四、与官方 ModSDK 文档的对照

以下结论来自仓库内 ModSDK 3.10 / BE 1.21.130 文档快照查证。

### 4.1 按键监听：有官方文档支撑

| 项 | 内容 |
| --- | --- |
| 事件 | `OnKeyPressInGame`（**客户端**） |
| 参数 | `screenName`(str)、`key`(str，int 转成的 str)、`isDown`(str，"1" 按下 / "0" 抬起) |
| 返回值 | 无 |
| 键码枚举 | `KeyBoardType`（`mod.common.minecraftEnum`），`KEY_R = 82`、`KEY_F5 = 116` 等 |

调试 Mod 用的正是这个事件，键码用字符串比较，与 `key` 为 str 的契约完全吻合。`hud_screen` 这个 `screenName` 值也来自该事件的运行时常量。

另有自定义映射体系：`RegisterCustomKeyMapping(name, key, category) → bool` 与 `OnCustomKeyPressInGame`。MCDK **未使用**它，直接用通用按键事件——这避免了占用玩家的自定义按键槽位。

### 4.2 脚本重载：官方文档未覆盖，只能靠 `sys.modules` 操作

ModSDK 文档中**不存在**任何「重载脚本 / 重载 Mod」类 API（`get_version_changes` 查 `Reload`、`重载` 均 `total: 0`）。

文档只说明 Studio 侧的自动热更行为（`guide/13-模组SDK编程/2-Python脚本开发/0-脚本开发入门.md`）：

> 自动热更对**函数内实现**具有较好的支持，但涉及到**全局变量，新增类/文件**等可能无法生效。
> 此时可以通过**保存退出到菜单界面**后，再**重新进入存档**以完整加载修改后的MOD。

**这与 MCDK 的实测行为高度吻合**：`reload.cpp` 只监听 `FILE_ACTION_MODIFIED`（不监听新增），`PyReloadWatcherTask` 只处理已在 `sys.modules` 中的模块，`xupdate.update(name)` 也是模块级替换。所以「新增文件无效、全局变量不更新」不是 MCDK 的缺陷，而是这条技术路线的固有边界。

> 由此可推断 MCDK 的脚本热重载实现在官方能力之外，走的是「游戏内 Python 直接操作 `sys.modules`」这条非公开路径。具体 `xupdate` 的源码不在 MCDK 仓库内（`from common.utils import xupdate` 指向游戏自带的 `common.utils`），**未取到实现，无证据**。

### 4.3 UI 重载：官方文档未覆盖

ModSDK 的「自定义UI」全部分类（`通用.md` 22 项、`UI界面.md` 13 项）中**没有任何 reload / refresh-def 类接口**。只有：

- `UpdateScreen(syncRefresh)` —— 重算控件数据，不等于重读 JSON 定义；
- `SetRemove` / `Destroy` / `PopScreen` —— 销毁重建；
- `PushScreen` / `CreateUI` / `RegisterUI` —— 创建。

这印证了 MCDK 为何要用「模拟 Ctrl+R」这条外部路径：游戏内没有可用的脚本接口。

### 4.4 Shader / 材质：官方文档有对应 API

| 官方 API | 端侧 | 签名 | 对应 MCDK 内部调用 |
| --- | --- | --- | --- |
| `ReloadAllShaders` | 客户端 `extraClientApi` | 无参 → `bool` | `Game.RELOAD_SHADERS()`（手动 Shader 重载键） |
| `ReloadOneShader` | 客户端 | `shaderName`(str) → `bool` | `Game.RELOAD_ONCE_SHADERS`（TypeID 7）、`clientlevel.reload_one_shader` |
| `ReloadAllMaterials` | 客户端 | 无参 → `bool` | 未见调用；材质走 `reload_one_material_file` |

文档备注「若修改到材质，建议使用 `ReloadAllMaterials` 方法」，而 MCDK 的材质自动热重载选择了**逐文件** `clientlevel.reload_one_material_file`。后者是引擎内部模块，不在公开 API 中，但由 `hasattr` 探测做了版本兼容。

### 4.5 世界重载与粒子：官方文档未覆盖

- **世界重载**：无 `ReEnterWorld` 类 API。`ChangePlayerDimension` / `ChangeEntityDimension` 只是维度切换，不等于重进存档。MCDK 用的是 `clientlevel.restart_local_game()`（内部模块）。
- **粒子重载**：`特效/粒子`、`特效/微软粒子`、`特效/通用` 全量条目中无 reload，只有 `Replay` 等播放控制。MCDK 用 `_particle_system.load()`（内部模块），并做了 `ImportError` 与 `hasattr` 双重探测。
- **Addon 重载**：无加载/卸载 API，只有 `LoadServerAddonScriptsAfter` / `LoadClientAddonScriptsAfter` / `UnLoadClientAddonScriptsBefore` 三个可观测事件。MCDK 用 `clientlevel.refresh_addons()`。

**这三条是判断 MCDK 实现路线的关键证据**：凡是官方 API 缺失的能力，MCDK 一律转向引擎内部 Python 模块（`clientlevel`、`_particle_system`、`common.utils`），并普遍用 `hasattr` / `ImportError` 做能力探测与降级。

---

## 五、完整触发链路总览

### 5.1 自动热重载（文件变化驱动）

```
① 编辑器保存 .py / .json
      ↓
② MCDK 主进程 ReadDirectoryChangesW 收到 FILE_ACTION_MODIFIED
      ↓
③ 100ms 防抖（同一路径窗口内只触发一次）
      ↓
④ shouldWatchFile 过滤：
      Py  → 只 .py，且必须在含 manifest.json 的包内
      UI  → 只 .json，且 JSON 语法必须合法
      其余 → 按扩展名 / 常规文件判断
      ↓
⑤ onFileChanged：记入去重集合（Py 记路径，其余记重载名 / dirty 位）
      ↓
⑥ 前台门控：游戏在前台 → 立即触发；不在前台 → 只置 mNeedUpdate，等切回
      ↓
⑦ onHotReloadTriggered
      ├─ Py      → IPC sendMessage(2, [模块名...])   （FAST_RELOAD）
      ├─ Shader  → IPC execute_code（生成的 reload_one_shader 循环）
      ├─ Material→ IPC execute_code（生成的 reload_one_material_file 循环）
      ├─ Particle→ IPC execute_code（生成的 _particle_system.load 循环）
      └─ UI      → IPC 冻结 ModSDK UI → PostMessage 模拟 Ctrl+R → 失败则回滚
      ↓
⑧ 游戏内调试 Mod 在主线程执行（AddTimer(0, ...) + Event 等待）
      ↓
⑨ 结果回传，MCDK 控制台按绿/黄/红输出
```

### 5.2 手动热重载（按键驱动）

```
① 玩家在游戏内按 R（默认 reload_key=82）
      ↓
② 游戏派发 OnKeyPressInGame(screenName, key, isDown)
      ↓
③ 调试 Mod 判定：isDown == "0"（抬起）
      且（screenName == "hud_screen" 或 reload_key_global）
      ↓
④ 按 key 匹配四个键码之一
      ↓
⑤ 直接调用 Game.py 的对应函数（不经 IPC，因为本就在游戏进程内）
      ↓
⑥ RELOAD_MOD  → xupdate.updata_all
   RELOAD_WORLD → clientlevel.restart_local_game()
   RELOAD_ADDON → clientlevel.refresh_addons()
   RELOAD_SHADERS → clientApi.ReloadAllShaders()
      ↓
⑦ gui.set_left_corner_notify_msg 显示结果
```

**注意两条链路的差异**：自动重载走「C++ 监听 → IPC → Python」，手动重载走「Python 按键 → Python 直接调用」，完全跳过了 IPC 与前台门控。所以手动重载在游戏不在前台时也能触发（前提是能收到按键事件，而按键事件本身就需要游戏有焦点）。

### 5.3 为什么需要三层

| 层 | 不可替代的原因 |
| --- | --- |
| C++ 主进程 | 只有它能在游戏外稳定监听文件（`ReadDirectoryChangesW`）、判断窗口焦点、发送窗口消息。游戏内 Python 做不到跨进程文件监听。 |
| 注入的调试 Mod | 只有它在游戏进程内，能调 `clientlevel` 等引擎内部模块、能接到 `OnKeyPressInGame`。 |
| 引擎内部模块 | 真正的重载动作只能在引擎内部完成。 |

---

## 六、这套设计的优点与代价

### 优点

| 设计 | 收益 |
| --- | --- |
| 前台门控 | 编辑时不打断，切回游戏瞬间生效，手感接近「无感」 |
| 100ms 防抖 | 编辑器保存常触发多次系统通知，防抖避免重复重载 |
| 增量而非全量 | Py 按模块名、Shader 按文件名精确重载，比全量重载快得多 |
| 生成 Python 源码动态执行 | 不改 C++ 就能适配不同游戏版本的内部接口；能力缺失时可优雅降级 |
| `hasattr` / `ImportError` 探测 | 老版本游戏不崩，只提示 `unsupported` |
| JSON 语法预校验 | 非法 JSON 不进引擎，避免把游戏搞崩 |
| 调试 Mod 内嵌进 exe | 用户无需管理额外文件，版本天然对齐 |
| 单键约束 + 忽略长按 + 忽略输入法 | 按键录入体验稳健，不会误触发或录到组合键 |

### 代价

| 代价 | 说明 |
| --- | --- |
| 强依赖引擎内部接口 | `clientlevel`、`_particle_system`、`common.utils` 均非公开 API，游戏更新随时可能失效 |
| 新增/删除文件不触发 | 受 `FILE_ACTION_MODIFIED` 限制，只能重启或手动全量重载 |
| 全局变量不生效 | Python 模块级重载的固有边界，与官方文档说法一致 |
| UI 重载依赖窗口消息 | 窗口最小化时直接失败；且需先冻结 ModSDK UI 快照兜底 |
| 改配置必须退出游戏 | MCDevHelper 的会话互斥策略 |
| 自动化场景默认关闭 | 需显式 `--hot-reload`，否则 `.mcdev.json` 的开关全部无效 |

---

## 七、对 MCDevStudio 的可借鉴结论

MCDevStudio 当前的热重载规划在 [功能清单](功能清单.md) 里写了两条路线：纯 Python 定时扫描、DLL 注入。MCDevHelper/MCDK 的实际做法是**第三条路**，且比前两条都更现实。

### 可以直接抄的

1. **三层架构**：外部进程监听 + 游戏内 Python 执行 + 引擎内部接口。这是唯一能同时满足「跨进程文件监听」与「调引擎内部接口」的分层。
2. **100ms 防抖 + `FILE_NOTIFY_CHANGE_LAST_WRITE`**：不需要轮询，不需要哈希对比，系统通知足够。这比 MCDevStudio 原规划的「每 0.5 秒比对哈希」更省 CPU 且延迟更低。
3. **前台门控**：文件变了先挂起，等游戏回到前台再执行。这是体验上最关键的一环，实现只有「两个 atomic bool + 一把 mutex」。
4. **`ReadDirectoryChangesW` 递归监听目录**，而不是逐个文件哈希。目录新增文件虽不触发，但改名/删除也不需要。
5. **按键只响应抬起、拒绝组合键、忽略 `event.repeat` 与输入法组字**：一整套已经被验证过的交互约束。
6. **`reload_key_global` 的正确语义**：不是第五个按键，而是「非 HUD 界面是否也响应」的开关。MCDevStudio 若做同类功能，应沿用这个语义。
7. **按键走 `OnKeyPressInGame` 而非自定义映射**：不占用玩家的自定义按键槽位。这是 ModSDK 官方客户端事件，有完整文档支撑。

### 需要谨慎对待的

1. **`clientlevel.*` / `_particle_system` / `common.utils.xupdate` 都是引擎内部模块**，不在 ModSDK 公开 API 中。用在开发工具里可接受（失效只影响工具），但**绝不能写进要发布的模组**。
2. **UI 重载的 Ctrl+R 方案**：依赖窗口消息与特定游戏的开发者快捷键。若 MCDevStudio 要移植，必须先确认目标游戏版本仍响应 Ctrl+R，且必须实现「冻结/恢复 ModSDK UI」的补偿逻辑，否则会清掉玩家自己创建的界面。
3. **改配置需退出游戏**：MCDevHelper 的选择避免了状态不一致，但代价是开发体验略差。如果 MCDevStudio 想支持运行中改开关，需要额外的配置热生效机制，MCDK 没有提供先例。
4. **「新建文件不生效」要写进产品文案**，不要让用户以为是 bug。MCDK 在帮助文档里明确提示了这一点。

### 明确不该抄的

- **不要自己实现 Python 模块重载**。`xupdate` 来自游戏自带的 `common.utils`，自己写 `reload(module)` 无法处理 `sys.modules` 引用链，容易留下一半新一半旧的类。
- **不要试图给热重载加「失败自动重试」**。MCDK 明确提示「模块逐个重载可能读到彼此的新旧版本而报错，这不是代码本身的问题」，重试只会掩盖真实问题。正确做法是提示用户重载存档。

---

## 八、证据边界

### 8.1 属于源码直读、可直接采信的

- MCDevHelper 对热重载的全部作为：字段白名单、按键录入逻辑、`--hot-reload` 追加条件、会话互斥。全部有行号。
- MCDK `/` 侧的 watcher 过滤规则、防抖参数、前台门控状态机、五个 IPC TypeID、五个动作的实现函数名、三个生成 Python 的代码模板、UI 重载的 PostMessage 序列。
- 调试 Mod 被嵌入 exe 并在启动时解包到 `games/com.netease/<uuid>` 的完整链路。

### 8.2 属于文档/说明、未独立复核的

- `docs/shader-reload.md` 的路径规则（来自上游文档，但我未对照引擎行为验证）。
- MCDK 帮助文本里的工作流建议（`cli.cpp:112-135`）。

### 8.3 明确属于推断、无证据的

1. **`xupdate` 的实现**——`from common.utils import xupdate` 指向游戏自带模块，不在 MCDK 仓库，**源码未取到**。只能从调用方式（`updata_all` / `update(name)` / `set_load_time` / `LAST_UP_ALL_TIMESTAMP`）推断它按模块 mtime 做模块级 reload。
2. **`clientlevel` 各函数的确切签名与返回值语义**——只从 MCDK 的调用方式与 `hasattr` 探测反推，未取到引擎侧定义。
3. **`RestartLocalGame`（`restart_local_game`）是否等价于「重进存档」**——从命名与调用位置推断，**未实机验证**。
4. **`triggerMinecraftUiReloadShortcut` 在目标游戏版本上是否真的生效**——源码只保证消息投递成功，不保证游戏响应。
5. **热重载在各游戏版本上的可用性差异**——代码里有 `unsupported` 分支，但具体哪些版本缺哪些能力，**无证据**。
6. **lane（多开隔离）与热重载的交互**——两者共享 `--lane-root`，但热重载目录解析是否受 lane 影响、多会话同时监听同一目录会不会重复重载，**本次未追溯，无证据**。
7. **`reload_key_global` 在非 HUD 界面（如暂停菜单、背包）的实际响应情况**——代码逻辑清楚，但 `screenName` 在各类界面的取值**未穷举验证**。

### 8.4 分析方法与限制

- 全部结论来自静态阅读源码，**未运行 MCDevHelper、未启动游戏、未实机触发任何热重载**。
- MCDevTool 仓库为 `git clone --depth 1` 浅克隆，commit 已核对为 `b2c02a4c84eef3f5a077fa7e7246ec4fc0611efc`。
- ModSDK 官方文档查证使用仓库内 3.10 / BE 1.21.130 快照，`runtime_evidence_status = unreviewed`（无可读运行时源码复核）。因此「文档未覆盖」不能升级为「引擎做不到」——事实也正是如此：MCDK 用引擎内部模块做到了文档没写的事。
- 复现方法：`git clone --depth 1` 克隆两个仓库，检出上述 commit 即可逐行核对本文所有引用。

---

## 九、一页速查

| 问题 | 答案 |
| --- | --- |
| 热重载代码在 MCDevHelper 里吗 | 不在。只在 `.mcdev.json` 配置与启动参数 |
| 真正的引擎在哪 | 上游 `mcdk.exe`（GitHub-Zero123/MCDevTool） |
| 怎么发现文件变化 | `ReadDirectoryChangesW` 递归 + `FILE_NOTIFY_CHANGE_LAST_WRITE` |
| 防抖多少 | 100 ms，同一路径窗口内只触发一次 |
| 新增/删除文件会触发吗 | 不会。只处理 `FILE_ACTION_MODIFIED` |
| 编辑时会不会打断 | 不会。文件变了先挂起，等游戏回前台才执行 |
| 自动与手动重载的区别 | 自动走 IPC，手动在游戏内直接调用，跳过 IPC 与前台门控 |
| 脚本重载靠什么 | `common.utils.xupdate` 操作 `sys.modules`（引擎内部，非公开 API） |
| Shader 重载靠什么 | `clientlevel.reload_one_shader(name, checkSyntax)`（内部模块） |
| UI 重载靠什么 | 冻结 ModSDK UI 快照 → `PostMessage` 模拟 Ctrl+R → 失败回滚 |
| 按键事件有官方文档吗 | 有。客户端 `OnKeyPressInGame`，`key` 是 str |
| `reload_key_global` 是什么 | 不是第五个键，是「非 hud_screen 界面是否也响应那四个键」的开关 |
| `--hot-reload` 是什么 | 放行开关，不是功能开关。不传则五类 `auto_hot_reload_*` 被强制置 false；传了才尊重配置 |
| 五类开关的默认值 | `mods=true`，`ui`/`shaders`/`materials`/`particles`=false |
| 为什么改配置要退游戏 | MCDevHelper 的会话互斥策略，避免运行中配置与监听集合不一致 |
