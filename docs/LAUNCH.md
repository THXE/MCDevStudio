# 启动测试实现说明

> 本文只写**当前可用实现**。历史试错过程已剔除，避免误导后来者。
> 配套：[README](../README.md)、[功能清单](FEATURES.md)

---

## 一、总体流程

一次「开发测试」由 `test.start` 触发，内核按以下顺序执行：

```
① 校验（项目存在 / 游戏可用 / 渲染引擎匹配）
② 起两个本地服务（日志 TCP + 启动器 RPC），必须先监听
③ 注入模组包（junction 到 games\com.netease\）
④ 改写 level.dat（世界参数写进 NBT）
⑤ 写世界级包清单 world_*_packs.json
⑥ 生成极简 launch_config.cppconfig
⑦ 拉起游戏进程，管道持续读取
⑧ 延迟删除配置文件（游戏读完再删）
```

顺序不能调换。特别是 ② 必须在 ⑦ 之前，④ 必须在 ⑦ 之前。

---

## 二、命令行参数

```
Minecraft.Windows.exe
  config=<存档目录>\launch_config.cppconfig
  loggingIP=127.0.0.1
  loggingPort=<端口>
```

**只传这三个。** 不传 `dc_tag1`——传了会走另一条初始化分支；不传 `errorlog`——游戏自己会写日志，指定反而多余。

---

## 三、`launch_config.cppconfig`

极简四段结构：

```jsonc
{
  "world_info":  { "level_id": "<存档目录名>" },
  "room_info":   {},                        // 空对象，不能省略
  "player_info": { "urs": "", "user_id": 0, "user_name": "<玩家名>" },
  "skin_info":   { "slim": false, "skin": "<游戏目录>/data/skin_packs/vanilla/steve.png" }
}
```

| 要点 | 说明 |
| --- | --- |
| `world_info` 只放 `level_id` | 世界参数全部走 `level.dat`，这里只是指路 |
| `room_info` 必须是空对象 | 缺了它、或往里填内容，都会崩 |
| `skin_info.skin` 是**绝对路径** | 不是 `steve` 这样的标识符 |
| 不写 `cheat_info` / `misc` / `render_engine` | 多写字段会让游戏读到无效数据 |

单元测试 `cppconfig_is_minimal` 断言顶层只允许这 4 个键。

### 配置文件的生命周期

游戏在 `launchWorld` 阶段才读它（实测启动后约 13 秒）。所以：

```
启动游戏 → 保留 30 秒 → 自动删除
```

删除时机由 `PENDING_CLEANUP` 记录，在任意后续请求中执行。同时 `cleanup_pending()` 会扫描存档目录，把超过 30 秒的孤立配置一并清掉——这样进程重启也能清理上次残留。

---

## 四、`level.dat` 改写

**世界参数写在这里，不是 cppconfig。** 这是能否进世界的关键。

文件结构是 8 字节头 + NBT：

```
[4字节 小端 int  version]
[4字节 小端 int  nbt 长度]
[NBT 数据，小端]
```

写入的键：

| NBT 键 | 含义 | 类型 |
| --- | --- | --- |
| `LevelName` | 存档显示名 | String |
| `RandomSeed` | 世界种子 | Long |
| `GameType` | 1=创造 0=生存 | Int |
| `Generator` | 1=无限 2=超平坦 | Int |
| `cheatsEnabled` | 作弊开关 | Byte |
| `keepInventory` | 保留物品栏 | Byte |
| `dodaylightcycle` | 昼夜循环（**全小写**） | Byte |
| `doweathercycle` | 天气循环（**全小写**） | Byte |
| `LastPlayed` | 最后游玩时间戳 | Long |

实现见 [leveldata.rs](../core/src/leveldata.rs)。读写只动指定键，**其余未知字段原样保留**——单元测试 `apply_settings_overwrites_and_keeps_others` 覆盖这一点。

NBT 读写是自己实现的，不引第三方 crate（避开 `cc-rs` 的 C 编译依赖）。

---

## 五、模组注入

### 路径

```
%APPDATA%\MinecraftPE_Netease\games\com.netease\behavior_packs\<包名>
%APPDATA%\MinecraftPE_Netease\games\com.netease\resource_packs\<包名>
```

**不是** `%APPDATA%\MinecraftPE_Netease\behavior_packs\`——那是普通玩家导入包的目录，开发者测试不读那里。网易 MCStudio 自己也是往 `games\com.netease\` 下建链接。

### 方式

用 **junction（目录联接）**：

```rust
cmd /c mklink /J <目标> <项目里的包目录>
```

junction 不需要管理员权限，改代码后游戏立即看到新内容，比复制快得多。

### 保留已有项

注入前会先清掉**另一类**目录里的同名项，避免行为包被错误地链进资源包目录。但不会碰 MCStudio 自己的 `BP` / `RP` 等其它包。

### 包类型判定

读 `manifest.json` 的 `modules[].type`：

| type | 归类 |
| --- | --- |
| `data` / `script` / `javascript` | 行为包 |
| `resources` / `client_data` / `skin_pack` | 资源包 |

**不能靠「有没有 scripts 目录」猜**——纯数据驱动的行为包（只有实体、方块定义）没有该目录。

---

## 六、世界级包清单

写在**存档根目录**：

```
<存档>\world_behavior_packs.json
<存档>\world_resource_packs.json
```

内容格式（与游戏自己写的一致）：

```json
[ { "pack_id": "<header.uuid>", "version": [1, 0, 0] } ]
```

**文件名没有 `netease_` 前缀。** 游戏启动时读这两个文件决定加载哪些包；如果清单里的 uuid 找不到对应包，游戏会把它改写成 `null`——这是「进了存档但模组没加载」的直接表现。

`pack_id` 取的是 `manifest.json` 的 `header.uuid`，不是 `modules[].uuid`。

---

## 七、两个本地服务

启动游戏**之前**必须先监听，否则游戏连不上会崩。

### 日志通道（TCP）

端口写进 `loggingPort`。游戏启动后主动连上来推送模组日志。

接收时**必须先按字节切 `0xFF` 再解码**：数据流里控制帧被 `0xFF` 成对包裹，先做 UTF-8 解码会把多字节汉字切坏。

```rust
for &byte in &raw {
    if byte == 0xFF { in_command = !in_command; continue; }
    if in_command { continue; }        // 控制帧内容丢弃
    pending.push(byte);
}
```

实现见 [logserver.rs](../core/src/logserver.rs)。

### 启动器 RPC（TCP）

端口写进 `misc.launcher_port`。游戏初始化阶段会连上来。

当前只做「接受连接并保持」，完整协议（命令 518 查询游戏端口等）留待联机功能实现。仅保持连接就足以让游戏走完初始化。

实现见 [launcher_server.rs](../core/src/launcher_server.rs)。

---

## 八、进程管理

### 管道必须持续读取

```rust
.stdout(Stdio::piped())
.stderr(Stdio::piped())
```

启动后立刻起后台线程逐行读取，写入 `logbuf` 环形缓冲（上限 2 万行）。

**不读会怎样**：管道缓冲区约 64 KB，写满后游戏阻塞在 `write()` 上，Windows 判定窗口「未响应」。

### 运行态互斥

```rust
static SESSION: Mutex<Option<Session>> = Mutex::new(None);
```

同一时间只允许一个测试。每次访问前先 `reap()` 回收已退出的子进程。

约束分四层，缺任何一层都能跑出两个游戏：

| 层 | 做法 | 不加会怎样 |
| --- | --- | --- |
| 内核 | `start()` 在持锁状态检查 `SESSION`，非空直接返回 `Conflict` | 连点两次就起两个游戏 |
| 内核 | 冲突响应带完整会话信息（`pid`/`levelId`/`startedAt`） | 前端只说"已有测试在运行"，用户不知道是哪个、也没法停 |
| 前端 | 开测弹窗显示运行条，把开始按钮锁成"已有测试在运行"，旁边给停止入口 | 用户只能看着报错，无处操作 |
| 进程 | 内核在 stdin EOF 时调 `session::stop()`；Electron 退出时先关 stdin 等内核收尾再退 | 游戏变孤儿进程，重启后内存里没有会话记录，界面上看似空闲，从而放出第二个 |

最后一条最容易被忽略：**会话记录只在内存里**，进程一退出就没了。孤儿游戏还在跑，但软件认为没有测试，互斥直接失效。

### 停止

先关两个服务 → 等最多 3 秒让游戏自己退出 → 超时才强杀。直接 `kill()` 有损坏存档的风险。

停止入口在开测弹窗的运行条右侧，不需要到日志窗口去找。

### 前端状态来源

界面上的运行态一律以 `test.status` 为准，不在本地猜测：

- 打开开测弹窗时渲染一次已知状态，再异步向内核核对
- 应用启动时核对一次（软件重启后可能仍有游戏在跑）
- `test.start` 被内核以 `Conflict` 拒绝时，用返回的会话数据把界面切换到运行中

不在点击"开始测试"前加本地预检查：内核的持锁检查才是权威，前置检查只会掩盖真实并发窗口，又挡不住竞态。

---

## 九、校验规则

启动前逐项检查，任一不过直接返回业务错误：

| 检查 | 失败返回 |
| --- | --- |
| 项目存在且目录可访问 | `NotFound` |
| 游戏版本已在列表中 | `NotFound` |
| 游戏状态为 `ok` | `Conflict` |
| `Minecraft.Windows.exe` 存在 | `NotFound` |
| 渲染引擎在 `game.engines` 内 | `InvalidParam` |
| 当前无运行中的测试 | `Conflict` |

渲染引擎校验依据：haldra 客户端才支持 RenderDragon。选错会起不来，所以前端也按 `game.engines` 逐项禁用下拉选项。

---

## 十、相关单元测试

```
cppconfig_is_minimal                              配置只有 4 个顶层键、room_info 为空
cheat_info_must_be_nested_inside_world_info       防止 cheat_info 被放回顶层
options_txt_merges_without_losing_keys            改 options.txt 不丢用户设置
roundtrip_preserves_values                        level.dat 读写往返
apply_settings_overwrites_and_keeps_others        level.dat 改指定键、保留其它
md5_matches_known_vectors                         RFC 1321 标准向量
base64_encodes_correctly                          全长度覆盖
room_id_sets_high_bit                             user_id | 0x80000000
conflict_error_carries_session_info               冲突响应带 pid/levelId 供前端渲染
idle_status_reports_not_running                   空闲时 running=false
```

运行：

```powershell
cargo test --release --manifest-path core\Cargo.toml
```
