# 软件生命周期

> 本文描述 MCDevStudio 自身三个进程的生命周期，以及它们之间的启停关系。
> 配套：[README](../README.md)、[项目结构](STRUCTURE.md)

---

## 一、三层进程

```
Electron 主进程  ──spawn──▶  mcdev-core.exe  ──spawn──▶  Minecraft.Windows.exe
（界面 + 窗口）              （业务内核）                  （被测试的游戏）
```

三个进程的存活关系是**链式**的，但退出策略各不相同：

| 进程 | 谁启动 | 谁结束 | 崩溃影响 |
| --- | --- | --- | --- |
| Electron 主进程 | 用户 | 用户关窗 | — |
| mcdev-core | Electron | Electron 退出时 | 界面仍在，功能降级 |
| Minecraft | mcdev-core | 用户关游戏 / 主动停止 | 内核对局记录清理 |

---

## 二、应用启动

```
用户双击 MCDevStudio.exe
  │
  ├─ Electron 主进程启动
  │    ├─ installHiddenMenu()        挂不可见菜单（保留快捷键）
  │    ├─ registerIpc()              注册所有 IPC 通道
  │    └─ createMainWindow()         创建无边框主窗口
  │
  ├─ core.resolveBinary()            查找 mcdev-core.exe
  │    └─ 不存在 → 界面降级运行，提示「业务内核未就绪」
  │
  ├─ core.start(binary)              spawn 内核进程
  │    └─ 等待 core.ready 通知（最多 5 秒）
  │
  └─ 渲染进程加载完成
       ├─ 先用占位数据渲染一次（避免白屏）
       └─ loadFromCore()            拉取 config / games / projects / worlds
```

### 就绪判定

内核启动后立刻向 stdout 写一行：

```json
{"jsonrpc":"2.0","method":"core.ready","params":{"version":"0.1.0"}}
```

Electron 收到这条才认为就绪。超时 5 秒后不再等待，界面继续可用，但业务调用会失败。

### 界面降级

内核起不来时：

- 界面正常打开，不白屏
- 卡片列表为空
- 顶部提示「业务内核未就绪：<原因>」
- 所有业务按钮点击后报错

---

## 三、单次调用的生命周期

以「新建项目」为例：

```
① 用户点「创建」
② app.js 调 api.createProject(payload)
③ preload 转发 ipcRenderer.invoke('core:invoke', 'project.create', payload)
④ 主进程 ipcMain 收到，调 core.invoke()
⑤ CoreClient 分配自增 id，写一行 JSON 到内核 stdin
⑥ 内核解析、执行、读写真实文件
⑦ 内核把结果写一行 JSON 到 stdout
⑧ CoreClient 按 \n 切分，按 id 匹配到挂起请求，resolve
⑨ 前端更新 state，重新渲染
```

超时 30 秒。超时后请求被 reject，前端弹提示。

---

## 四、测试会话生命周期

每次「开发测试」创建一个会话：

```
test.start
  ├─ 校验（项目 / 游戏 / 引擎 / 无冲突）
  ├─ 起 logserver（日志 TCP）        ← 必须先监听
  ├─ 起 launcher_server（RPC）      ← 必须先监听
  ├─ inject_packs()                 junction 到 games\com.netease\
  ├─ 改写 level.dat                 世界参数
  ├─ 写 world_*_packs.json          加载清单
  ├─ 生成 launch_config.cppconfig
  ├─ spawn 游戏进程
  ├─ 起两个线程持续读 stdout/stderr
  ├─ 记录配置到 PENDING_CLEANUP     30 秒后删除
  └─ 存 Session 到全局 Mutex

test.stop
  ├─ 关 logserver
  ├─ 关 launcher_server
  ├─ 等游戏退出（最多 3 秒）
  └─ 超时才 kill

游戏自行退出
  └─ 下次任何访问前 reap() 会：
       ├─ try_wait 检测到已退出
       ├─ 删除配置文件
       └─ 清空 Session
```

### 互斥

同一时间只允许一个会话。`SESSION` 是 `Mutex<Option<Session>>`，已存在时 `test.start` 返回 `Conflict`，并把当前会话的 `pid` / `levelId` / `startedAt` 一并带回。

前端据此把开测弹窗切成「运行中」：显示运行条、开始按钮锁成「已有测试在运行」、旁边给停止入口。运行态一律以 `test.status` 为准，不在本地猜测。

### 配置文件的删除时机

不能启动即删——游戏在 `launchWorld` 阶段才读它（实测约 13 秒）。所以：

```
启动 → 保留 30 秒 → 自动删除
```

由 `PENDING_CLEANUP` 记录时间，在后续请求中执行。同时扫描存档目录清理超期孤立文件，保证进程重启后也能清掉上次残留。

---

## 五、应用退出

```
用户关闭主窗口
  │
  ├─ window-all-closed → app.quit()
  │
  └─ before-quit（拦下默认退出）
       ├─ core.stop()
       │    ├─ 关闭内核 stdin（EOF）
       │    ├─ 内核调 session::stop() 停掉测试
       │    └─ 等内核退出，最多 6 秒
       └─ app.exit(0)
```

### 退出必须先停测试

关闭 stdin 后**不能立刻退出 Electron**：内核需要一点时间把游戏收掉。所以 `before-quit` 里 `preventDefault()`，等 `core.stop()` 完成再 `app.exit(0)`。

理由还是会话记录只在内存里：

```
Electron 直接退 → 内核被 kill → 游戏成孤儿继续跑
                              → 会话记录随内存消失
                              → 下次启动看到「没有测试」
                              → 又能再开一个，互斥失效
```

### 孤儿进程防护

| 情况 | 处理 |
| --- | --- |
| 正常退出 | 关 stdin → 内核停测试 → 等内核退出 → 退出 |
| 内核 6 秒内没退 | 才 kill |
| 内核崩溃 | 监听到 `exit`，向界面推 `CoreExited`，清理挂起请求 |
| 内核被强杀 | 游戏会失去 RPC 连接自行退出；配置由下次启动的孤立扫描清理 |

> 正常退出路径下游戏是被主动停掉的，不会留下继续运行的游戏进程。

---

## 六、异常与恢复

| 场景 | 表现 | 恢复方式 |
| --- | --- | --- |
| 内核未启动 | 界面可用但无数据 | 重启应用 |
| 内核崩溃 | 通知推送到界面，挂起请求全部 reject | 自动重启（3 秒后） |
| 调用超时 | 30 秒后 reject | 重试 |
| 游戏崩溃 | `reap()` 清理会话，配置删除 | 重新启动测试 |
| 存档被外部删除 | 状态变 `broken`，禁止启动 | 重新导入 |

---

## 七、数据持久化

| 数据 | 何时写 | 何时读 |
| --- | --- | --- |
| `config.json` | 设置变更时 | 启动、每次业务调用前 |
| `games.json` | 导入 / 移除 / 刷新 | 启动 |
| `projects.json` | 增删改置顶 | 启动 |
| `worlds.json` | 绑定 / 解绑 | 启动 |

全部用**原子写**：

```rust
写 .json.tmp → 删目标 → rename
```

Windows 上 `rename` 不覆盖已存在文件，所以必须先删。这样避免断电留下半个 JSON。

### 外部状态同步

软件不缓存游戏状态，每次 `game.list` 都重新扫盘：

- 目录被删 → `broken`
- 缺 exe / patch.json → `missing`
- 齐全 → `ok`

这样用户手动改动游戏目录后，界面能及时反映。
