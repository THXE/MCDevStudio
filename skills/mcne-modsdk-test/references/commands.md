# mcdve 命令速查

> 配套 `SKILL.md`。所有命令都可加全局参数，见最后一节。
> `{{MCDVE}}` 代表 CLI 入口（已装 PATH 时就是 `mcdve`）。

## 全局参数（对所有子命令有效）

| 参数 | 说明 |
| --- | --- |
| `--data-dir <PATH>` | 换一份数据目录（做隔离测试时用，不碰用户真实数据） |
| `--format human\|json` | 默认 `human`；`json` 时 **stdout 只有一个** `{success,data,error}` 对象 |
| `--no-color` / `--verbose` / `--quiet` | 颜色 / 附带诊断 / 减少提示 |
| `-y, --yes` | 跳过危险操作确认（**仅在用户同意时**） |
| `-h, --help` / `-V, --version` | 帮助 / 版本 |

输出协议：

```jsonc
{ "success": true,  "data": {...}, "error": null }
{ "success": false, "data": null, "error": { "code": "RESOURCE_NOT_FOUND", "message": "…" } }
```

`error.code` 取值：`INVALID_ARGUMENT` `RESOURCE_NOT_FOUND` `RESOURCE_CONFLICT`
`PERMISSION_DENIED` `CONFIG_ERROR` `USER_CANCELLED` `PROCESS_LAUNCH_FAILED`
`NOT_SUPPORTED` `IO_ERROR` `INTERNAL_ERROR`。

## project

| 命令 | 关键参数 |
| --- | --- |
| `project list` | — |
| `project create` | `--name`（目录名，必填）、`--namespace`、`--display-name`、`--type mod\|map`、`--template <id>`、`--path <父目录>` |
| `project import <PATH>` | `--namespace`、`--display-name`（目录须直接含行为包与资源包各一个） |
| `project info <PROJECT>` | — |
| `project export <PROJECT>` | `-o/--output <文件或目录>`、`--gitignore` |
| `project remove <PROJECT>` | `--delete-files`（**不可逆**，需 `-y`） |
| `project pin\|unpin <PROJECT>` | — |
| `project open <PROJECT>` | 打开资源管理器 |

`<PROJECT>` 可用 `id` / 目录名 / 显示名，命中多个报冲突（退出码 4）。

## game

| 命令 | 关键参数 |
| --- | --- |
| `game list` | — |
| `game info <VERSION>` | 显示客户端类型、**支持的渲染引擎**、状态、文件数 |
| `game import <PATH>` | 登记已安装的游戏目录（含 `Minecraft.Windows.exe` 与 `patch.json`） |
| `game refresh` | 复查已登记目录的完整性 |
| `game set-default <VERSION>` | 只允许 status 可用的版本 |
| `game remove <VERSION>` | `--force`（仍被项目引用时会要求确认，需 `-y`） |
| `game open <VERSION>` | — |
| `game download --version <V>` | **未提供**（`NOT_SUPPORTED`） |

## world（所有命令都要 `--project`）

| 命令 | 关键参数 |
| --- | --- |
| `world list --project <P>` | 显示「已生成 / 待生成」 |
| `world create --project <P>` | `--name`、`--game-mode creative\|survival`、`--difficulty peaceful\|easy\|normal\|hard`、`--cheats true\|false`、`--seed`、`--permission member\|visitor\|operator\|custom`、`--world-type infinite\|flat`、`--start-with-map`、`--bonus-items`、`--keep-inventory`、`--level-id` |
| `world info --project <P> <WORLD>` | `<WORLD>` 可用 levelId 或名称 |
| `world export --project <P> <WORLD>` | `-o/--output`、`--embed-packs`、`--gitignore`；**存档未生成会报错（3）** |

世界创建只是**登记 + 记住首启参数**，存档由游戏首次启动时生成。

## dev

| 命令 | 关键参数 |
| --- | --- |
| `dev test <PROJECT>` | `--game`、`--world`、`--player`、`--renderer opengl\|renderdragon`、`--skin steve\|alex`、`--mod <PROJECT>`（可重复）、`--background` |
| `dev status` | 任务表：`running` / `exited` / `stopped` / `failed` / `lost` / `starting` |
| `dev logs` | `--task <ID>`、`-f/--follow`、`--limit <N>`（默认 200） |
| `dev stop` | `--task <ID>`（缺省取运行中的任务） |
| `dev reload` | `--task <ID>`；**只投递按键**，结果看日志 |

`dev test` 的行为差异：

| 形式 | 返回时机 |
| --- | --- |
| 前台（默认） | 阻塞到游戏退出 / Ctrl+C |
| `--background` | 立刻返回任务 id、PID、日志路径 |
| `--format json` | **自动按后台语义**，stdout 一个 JSON（含 `taskId` `pid` `background:true`） |

`dev reload` 的 JSON：`{taskId, mode:"window-message", virtualKey, gamePid, windowTitle, windowHandle, foreground, delivered}` —— `delivered` 是"按键已投递"，**不是**"已重载"。

## config

| 命令 | 说明 |
| --- | --- |
| `config list` | 14 个分层键 |
| `config get <KEY>` / `config set <KEY> <VALUE>` / `config reset <KEY>` | 值域非法 → `CONFIG_ERROR`(7) |
| `config path` | 打印 `config.json` 绝对路径 |

常用键：`default-game`、`game.install-directory`、`game.auto-check`、`project.root`、
`dev.hot-reload-key`（键码）、`dev.default-renderer`（`opengl`/`renderdragon`）、
`dev.default-skin`（`steve`/`alex`）、`ui.theme`、`ui.color-scheme`、`ui.font`、`ui.mono-font`。

## auth

| 命令 | 说明 |
| --- | --- |
| `auth status` | `signed` / `expired` / `anonymous`；过期通常不影响单机测试 |
| `auth login` | **未提供**（`NOT_SUPPORTED`），到桌面版登录 |
| `auth logout` | 清除本地凭据（需 `-y`） |

## template

| 命令 | 说明 |
| --- | --- |
| `template list` / `template info <id>` | 内置模板 id 形如 `builtin:blank` |
| `template install <目录>` | 只收**已解压目录**；zip 会返回 `NOT_SUPPORTED`。可 `--id --name --description` |
| `template remove <id>` | 内置模板只读（冲突 4）；不影响已建项目 |

## doctor

`{{MCDVE}} doctor` / `--format json`。检查项（12 项）：数据目录、配置文件、项目注册表、
游戏注册表、默认游戏、下载缓存、账号状态、模板、测试任务、文件权限、AI Skill、PATH。
失败项会带 `hint`（human 缩进一行 / JSON 字段）。

```
    0 成功   1 通用/不支持   2 参数   3 不存在   4 冲突   5 权限
    6 网络（预留）   7 配置   8 用户取消   9 外部进程启动失败
```
