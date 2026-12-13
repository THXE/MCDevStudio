---
name: mcne-modsdk-test
description: 用 mcdve 命令行驱动《我的世界》中国版（网易版）Addon 的开发测试闭环——建项目、建世界、启动游戏测试、跟踪日志、改脚本后热重载、排查游戏环境。Use when starting or debugging a NetEase Minecraft (中国版/网易版) addon test run, reading test logs, hot-reloading scripts after an edit, or fixing "no game environment / test already running" problems with the mcdve CLI.
compatibility: 需要本机 mcdve >= 1.0.0；Windows 10 / 11
metadata:
  version: 1.0.0
  bundled-with: MCDevStudio 0.2.0
---

# 网易版 Addon 开发测试（mcdve）

本 skill 只教**怎么用 `mcdve` 命令行**完成「改代码 → 看到它生效」的闭环。
所有命令都用 `{{MCDVE}}` 代表 CLI 入口；**不要**手改游戏目录、软件注册表或配置文件来绕过它。

需要参数细节时读 `references/commands.md`（8 个命令域的完整参数与退出码）。

## 一、什么时候用

- 用户要**启动/停止**网易版 Addon 的开发测试，或问「怎么进游戏看效果」；
- 要**看测试日志**（游戏输出、模组 print、报错栈）；
- 改了脚本/资源后要**热重载**并确认是否真的生效；
- 报错涉及「没有可用的游戏环境」「已有测试在运行」「游戏版本不可用」「项目/世界找不到」等。

## 二、开工前自检（先查，别猜）

```bash
{{MCDVE}} --version     # 需要 >= 1.0.0
{{MCDVE}} doctor        # 环境诊断：数据目录 / 配置 / 项目与游戏注册表 / 账号 / 模板 / 权限
```

读 `doctor` 的方式：

| 输出 | 含义 | 你该做什么 |
| --- | --- | --- |
| `[OK]` | 该项正常 | 不用管 |
| `[WARN]` | 不阻塞但会出问题 | 先向用户说明，再继续 |
| `[FAIL]` | 阻塞 | **停下来**，把 detail/hint 原样告诉用户，不要硬试 |
| `[SKIP]` | 不适用（例如未装 AI skill） | 忽略 |

`[WARN] 账号状态: 登录已过期` 通常**不影响**单机测试（会用占位凭据）——不要据此劝阻用户。

## 三、主流程（闭环）

### 1. 找到项目

```bash
{{MCDVE}} project list                 # 人读
{{MCDVE}} --format json project list   # 机器读，stdout 只有一个 JSON 对象
```

项目可以用 `id` / 目录名 / 显示名三选一指定（忽略大小写）。**命中多个会报冲突**，此时改用 `id`。

没有项目就先建（需要模板；`blank` 是最稳的起点）：

```bash
{{MCDVE}} project create --name MyAddon --display-name "我的模组" --namespace my_addon --template blank
```

### 2. 确认游戏环境

```bash
{{MCDVE}} game list                    # 只有 status=可用 的版本能开测
{{MCDVE}} game refresh                 # 目录被外部动过时复查
{{MCDVE}} game set-default 3.10.0.448891
```

`dev test` 的游戏版本优先级：`--game` > 项目绑定 > 全局默认 > 唯一可用版本。

### 3. 世界

世界必须属于项目（所有 world 命令都要 `--project`）。**存档由游戏在首次启动时生成**，
所以 `world create` 只是登记 + 记住首启参数：

```bash
{{MCDVE}} world list --project MyAddon
{{MCDVE}} world create --project MyAddon --name "开发测试世界" --game-mode creative
```

`dev test` 不带 `--world` 时：项目最近世界 → 项目第一个世界 → 自动登记一个新的。

### 4. 启动测试（关键选择）

```bash
# A. 前台：阻塞、实时打印游戏日志，游戏退出或 Ctrl+C 结束
{{MCDVE}} dev test MyAddon

# B. 后台：立刻返回任务 id / PID / 日志路径
{{MCDVE}} dev test MyAddon --background
```

选择规则：

| 场景 | 用哪个 |
| --- | --- |
| 人要盯着看，或只需要一次完整会话 | **前台** |
| 你（AI）要继续做别的事，稍后再查 | **后台** |
| 需要机器可读结果（脚本/自动化） | `--format json`（自动按后台语义返回） |

常用参数：`--player <名字>` `--skin steve|alex` `--renderer opengl|renderdragon`
`--game <版本>` `--world <世界>`。**显式给不支持的渲染引擎会报错**（退出码 2）——
遇到就换成该环境支持的（`game info` 里的「渲染引擎」），不要反复重试。

### 5. 看日志

```bash
{{MCDVE}} dev logs                    # 最近 200 行
{{MCDVE}} dev logs --limit 50
{{MCDVE}} dev logs --follow           # 持续跟踪（Ctrl+C 退出跟踪，不影响游戏）
{{MCDVE}} dev logs --task <TASK_ID>   # 指定任务
```

日志行形如 `[HH:MM:SS] [source] text`，`source` 是 `system` / `stdout` / `stderr` / `tcp`。

### 6. 改代码 → 热重载

改完项目里的脚本后，**不用重启游戏**：

```bash
{{MCDVE}} dev reload                  # 向本任务自己的游戏窗口投递一次热重载按键
```

⚠️ **`dev reload` 只是"替用户按了一下键"，它不保证重载成功。** 必须用日志确认：

| 日志里出现 | 含义 | 下一步 |
| --- | --- | --- |
| `[MCDevHotReload] ok` | 检测到脚本变化并已重载 | ✅ 成功，继续 |
| `[MCDevHotReload] nochange` | 没检测到变化 | 检查是否改到了**项目行为包里的脚本**、是否已保存 |
| `[MCDevHotReload] unsupported` | 该游戏版本不支持脚本重载 | 如实告知用户，只能重启测试 |
| 什么都没有 | 游戏不在主界面（HUD）/ 窗口不在前台 / 辅助包未就位 | 让用户切到游戏画面内再试一次 |

**绝不**在没看到上述日志前宣称"已重载"。

### 7. 收尾

```bash
{{MCDVE}} dev status                  # 任务表：运行中 / 已退出 / 已停止 / 启动失败 / 宿主丢失
{{MCDVE}} dev stop                    # 停当前运行中的任务（--task 指定）
```

前台模式下 Ctrl+C 就是"请求停止游戏"，不需要额外 `dev stop`。

## 四、做不到的事（别让用户等你去试）

| 想要 | 现实 | 你该说什么 |
| --- | --- | --- |
| 下载游戏 | `game download` 未提供（网络与解压在桌面端） | 用 MCDevStudio 桌面版下载，或用 `game import <已装目录>` 登记 |
| 登录账号 | `auth login` 未提供 | 在桌面版登录；`auth status` 只能读状态 |
| 装 zip 模板 | `template install` 只收**已解压目录** | 先在桌面版导入，或让用户解压后再装 |
| 让重载"保证生效" | CLI 只能投递按键，结果只有游戏内知道 | 用日志确认（见上表），不要打包票 |
| 改游戏/项目底层文件 | 不通过 CLI 改任何注册表或游戏目录 | 走 `mcdve` 命令，或让用户在桌面版操作 |

## 五、退出码 → 处置

| 码 | 含义 | 典型处置 |
| --- | --- | --- |
| 0 | 成功 | —— |
| 1 | 通用错误 / 不支持 | 看 message；若是"未提供"类功能，按上一节换路径 |
| 2 | 参数错误 | 改参数（枚举拼错、缺必填、非法命名空间） |
| 3 | 资源不存在 | 项目/游戏/世界/任务标识写错：先 `list` 拿到准确 id |
| 4 | 冲突 | 已有测试在跑 → `dev stop` 或等它退出；项目被引用 → 先问用户 |
| 5 | 权限不足 | 别反复重试，报给用户 |
| 7 | 配置错误 | `config list` 看键与值域，`config reset <key>` 复位 |
| 8 | 用户取消 | 前台 Ctrl+C / 取消导出；不是错误 |
| 9 | 启动失败 | 游戏环境问题：`doctor` → `game refresh` → `game info` → `dev logs` |

## 六、禁忌

1. **不手改** `%LOCALAPPDATA%\MCDevStudio\` 下的注册表/配置，也不改游戏目录里的包清单——用命令。
2. **不加 `-y/--yes`** 除非用户明确同意危险操作（`project remove --delete-files`、`game remove --force`、`template remove`、`auth logout`）。
3. **不混合两路输出**：`--format json` 时 stdout 只有结果 JSON，进度/提示都在 stderr；不要把 stderr 当解析对象。
4. **不在同一时刻开两个测试**（会退出码 4）：先 `dev status`。
5. **不虚报**："投递了按键" ≠ "已重载"；"后台已启动" ≠ "已进游戏"（后者要看日志）。
6. **不加戏**：本 CLI 没有"自动改代码""自动打包上传"之类的命令，别用 shell 拼一套去模拟。

## 七、若 `mcdve` 不在 PATH

在线（`npx skills`）安装的版本只能假定命令名可用。若执行失败：

1. 先试默认安装位置：
   `%LOCALAPPDATA%\Programs\MCDevStudio\resources\bin\mcdve.exe`
2. 仍找不到就**问用户**要安装路径，不要自己扫全盘；
3. 拿到绝对路径后，用带引号的完整路径执行同样的子命令。
