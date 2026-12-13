# AI Skill（mcne-modsdk-test）

> 配套：[CLI](CLI.md)、[打包与发行](打包与发行.md)、[项目结构](项目结构.md)
>
> 本文是 AI Skill 与「安装器扩展」的**实现契约**：包结构、两条安装路径、安装页与
> 静默参数、PATH 写入/移除、doctor 检查、验收边界。改实现必须先改本文。

---

## 一、它是干什么的

让 AI 编码助手（Pi / Codex / Claude Code / ZCode 等）**知道怎么用 `mcdve`** 完成
「改代码 → 开测 → 看日志 → 改脚本 → 热重载 → 收尾」的闭环。

它不是给软件用的组件，也不教 ModSDK API：

| 范围 | 结论 |
| --- | --- |
| 教什么 | **CLI 的用法**：8 个命令域、参数、退出码处置、什么时候选前台/后台 |
| 不教什么 | ModSDK 的 Python API、软件内部实现（junction 注入、`cppconfig`、`xupdate` 细节） |
| 为什么 | API 文档会随游戏版本过期，写进 skill 就会变成错误知识源；内部实现属实现细节，AI 不该依赖 |

`SKILL.md` 里必须有一节 **「做不到的事」**：`game download`、`auth login`、
`template install <zip>`、热重载只能投递按键。没有这一节，AI 会把「不支持」
包装成「失败了」并反复重试。

---

## 二、包结构（仓库内 `skills/mcne-modsdk-test/`）

```
skills/mcne-modsdk-test/
├── SKILL.md                 路由摘要 + 主流程 + 禁忌（≤200 行）
└── references/
    └── commands.md          8 个命令域完整参数表 + 退出码/JSON 协议
```

### 2.1 frontmatter（只使用 Agent Skills 规范里的字段）

```yaml
name: mcne-modsdk-test
description: ……（中英双写，含触发场景与英文关键词，≤1024 字符）
compatibility: 需要本机 mcdve >= 1.0.0；Windows 10 / 11
metadata:
  version: 1.0.0
  bundled-with: MCDevStudio 0.2.0
```

- 规范里**没有** `version` 字段，所以版本放 `metadata`；环境要求放 `compatibility`
  （doctor 会从这两处读）。
- `name` 必须与目录名一致：Pi 不校验，但别的实现会。

### 2.2 `{{MCDVE}}` 占位符

skill 正文里所有 CLI 调用都写成 `{{MCDVE}}`。安装时按下面的规则替换：

| 安装方式 | 替换成 |
| --- | --- |
| 离线 + 已加 PATH | `mcdve` |
| 离线 + 未加 PATH | `"<安装目录>\resources\bin\mcdve.exe"`（带引号，路径可能含空格） |
| 在线（GitHub） | 源文件里仍是 `{{MCDVE}}`（单一事实来源），**安装后由 helper 补一次替换**：已加 PATH → `mcdve`，否则 → 绝对路径 |

> ⚠️ 在线路径必须补这一步。`npx skills add` 只是把 GitHub 上的文件原样落盘，
> 不会替换占位符；漏了它，在线装到的 skill 里命令就是 `{{MCDVE}} --version`，对 AI
> 完全不可执行。**这个坑是发布后才发现的**（本机在线安装实测），已在
> `Repair-Placeholders` 里统一修复，离线与在线共用同一段逻辑。

仓库里的源文件永远保持 `{{MCDVE}}`，不要提交替换后的版本——否则离线安装会出现
「指向开发者机器路径」的 skill。

---

## 三、分发与安装（两条路径）

### 3.1 在线优先

```text
npx -y skills@latest add THXE/MCDevStudio --skill mcne-modsdk-test -g --yes -a <agent> [ -a <agent> ... ]
```

实测要点（skills@1.10.1，本机）：

| 事实 | 说明 |
| --- | --- |
| agent 必须**重复传 `-a`** | `-a pi,claude-code` 与 `-a "pi claude-code"` 都会 `SKILLS_INVALID_AGENTS` |
| `Start-Process -PassThru` 拿不到退出码 | Windows PowerShell 5.1 + 重定向时 `$proc.ExitCode` 为空 |
| 成功判据 | **看效果**：目标目录里 `SKILL.md` 的（大小, 最后写入时间）指纹发生变化 |
| 仓库未发布时 | `SKILLS_NO_VALID_SKILLS` → 判定失败，走离线 |

**只看退出码会出事**：取不到退出码就会把"在线成功"当失败、永远回退离线；
而只看"文件存在"又会把上次的离线安装误判成在线成功。所以用指纹。

### 3.2 离线回退（极简）

- **只写** `%USERPROFILE%\.agents\skills\mcne-modsdk-test\`，其它目录一概不动。
- 复制后把 `.md` 里的 `{{MCDVE}}` 替换成 §2.2 的形式，并写一份
  `.mcdve-skill.json`（版本/时间/来源/CLI 指代方式，供排查）。
- 目标已存在时**先备份**成 `mcne-modsdk-test.bak-<yyyyMMdd-HHmmss>` 再覆盖。
- 若用户勾了 `claude-code` / `zcode` / `cursor`，**日志里明确警告**其专属目录
  需要手动复制，并给出对应路径。
- 在线已经成功时**不再**写离线副本（避免两份版本不一致）。

### 3.3 失败策略

**skill 安装失败绝不能让软件安装失败**。helper 脚本对所有错误只写日志并 `exit 0`，
安装器只读结果摘要并提示用户。日志：`%TEMP%\mcdevstudio-skill-install.log`。

---

## 四、安装器集成

### 4.1 文件与调用

| 文件 | 作用 |
| --- | --- |
| `tools/build/installer.nsh` | 唯一的 `nsis.include`：静默参数、自定义页、安装动作、卸载清理 |
| `tools/build/installer-helper.ps1` | PATH 增删 + skill 两条安装路径（可脱离安装器单独跑） |
| `electron-builder.yml` | `extraResources`：`skills → resources/skills`、`installer-helper.ps1 → resources/installer-helper.ps1` |

NSIS 只用 `nsExec::ExecToLog` 调 PowerShell，不自己写文件复制/文本替换/超时控制。

### 4.2 自定义页（`customPageAfterChangeDir`）

在「选定安装位置」之后、「开始安装」之前插入一页，三组控件：

| 控件 | 默认 | 说明 |
| --- | --- | --- |
| `[x] 为 AI 助手安装开发测试 Skill` | 勾选 | 取消勾选 ⇒ `SkillMode=off` |
| agent 多选：Pi / Codex / Claude Code / ZCode / 通用 | 按检测预勾 | Pi 与 Codex 写同一目录，页面文案已说明 |
| `[x] 将 mcdve 加入 PATH` | 勾选 | 只追加**当前用户**的 Path |

检测预勾：`%USERPROFILE%\.pi`、`.codex`、`.claude`、`.zcode` 存在就勾对应项；
「通用」恒勾（也是离线回退的落点）。

### 4.3 静默参数

| 参数 | 取值 | 默认 |
| --- | --- | --- |
| `/SKILL=` | `auto`（在线优先→离线回退）/ `offline`（不联网）/ `npx`（只在线，失败不装）/ `off`（不装） | `auto` |
| `/SKILLAGENTS=` | 逗号分隔：`pi,codex,claude-code,zcode,universal` | 空＝交给 helper（通用目录） |
| `/PATH=` | `auto` / `yes` / `no` | `auto` |

`/S` 静默安装时页面被跳过，全部取值来自这三个参数。

### 4.4 PATH

| 时机 | 行为 |
| --- | --- |
| 安装 | 由 helper 读 `HKCU\Environment\Path`，按 `;` 分段比较，缺才**追加**；随后 NSIS `SendMessage ${WM_SETTINGCHANGE}` 广播 |
| 卸载 | `customUnInstall` 调 helper **按分段精确删除**该段（重复项一并清掉），同样广播 |

三条约束：

1. **只追加，绝不重写整条 Path**——用户的 Path 里有别的东西，覆盖一次就是灾难。
2. 比较忽略大小写与尾部反斜杠（`D:\a\b` 与 `d:\a\b\` 视为同一段）。
3. 广播只影响**新开**的进程；已打开的终端不会更新（文档与 README 都要写）。

### 4.5 卸载

| 东西 | 处理 |
| --- | --- |
| Electron 纯缓存（`%APPDATA%\MCDevStudio\` 下白名单） | 删 |
| 我们写入的用户 PATH 段 | 删（精确匹配） |
| 用户数据（项目/游戏/存档/凭据/模板/下载缓存/配置） | **不动** |
| 已装到用户 skills 目录的 skill | **不删**（用户级配置，可能被改过） |

---

## 五、doctor 的两项检查

| 检查 | 规则 |
| --- | --- |
| AI Skill | 扫 `~/.agents/skills`、`~/.claude/skills`、`~/.zcode/skills`、`~/.pi/agent/skills`；**未装 → SKIP**；`SKILL.md` 缺失/不可读、或 `compatibility` 要求版本高于本机 `mcdve` → **WARN**；永不 FAIL |
| PATH | PATH 中找不到 `mcdve.exe` → **WARN**（doctor 自己用绝对路径跑，找不到是正常的） |

`doctor` 因此从 10 项变成 **12 项**。版本要求解析只做「`>=` 后的数字三段比较」，
不引 YAML 解析器；解析不出就当作没有要求（宁可少报，不可误报）。

---

## 六、验收边界

| 已验证（本机） | 方法 |
| --- | --- |
| 离线安装 | 真跑 helper，落盘 `~/.agents/skills/mcne-modsdk-test`，`{{MCDVE}}` 全部替换、`.mcdve-skill.json` 正确、残留占位符 0 |
| 重复安装备份 | 第二次安装生成 `*.bak-<时间戳>` 后覆盖 |
| 在线失败 → 回退 | 真跑 `npx`（仓库未发布时）→ `SKILLS_NO_VALID_SKILLS` → 自动离线，日志含 npx 原始输出 |
| 在线成功 + 占位符修复 | 发布后真跑 `-Mode npx`：装到 `~/.agents/skills`，两个 `.md` 的 `{{MCDVE}}` 全部替换，摘要 `RESULT=online;VERSION=1.0.0` |
| 在线成功不误判 | 已存在旧副本时跑 `-Mode npx`，判定仍是失败（指纹没变） |
| PATH 增删 | 真跑 helper：追加→重复追加跳过→删除→Path 条目数回到原值 |
| doctor 两项 | 真实数据目录：AI Skill 识别到 v1.0.0；PATH 未包含时 WARN |
| 安装包编译 | `build:release` 走 electron-builder/NSIS：`MCDevStudio-0.2.0-Setup.exe` 约 101 MB，自定义页与全部宏编译通过（无警告） |
| 打包布局 | `build/dist/win-unpacked/resources/`：`bin/mcdve.exe`（`--version` = 1.0.0）、`skills/mcne-modsdk-test/`（仍是 `{{MCDVE}}` 占位符）、`installer-helper.ps1`、`templates/` 全部就位 |
| 按 NSIS 命令行实跑 helper | 用**打包后**的资源跑 `-Mode auto -Agents pi,claude-code -AddPath yes`：npx 失败 → 离线 → 占位符替换成 `mcdve` → 写结果摘要 `RESULT=offline;VERSION=1.0.0;AGENTS=…` → 警告 claude-code 需手动复制 |
| 便携包 | `mcdve-1.0.0-portable.zip` 27 个条目（exe / templates / LICENSE / README-cli.txt / VERSION）；解压后 `mcdve.exe --version` = 1.0.0、`doctor` 正常；两个附件各有 `.sha256` |

| 未验证（需人工/发布后） | 原因 |
| --- | --- |
| 安装页实际点击体验与文案排版 | 需要人跑安装器 |
| `npx` 成功安装 | ✅ 已验证（v0.2.0 发布后）：`Selected 1 skill` → 落到 `~\.agents\skills\mcne-modsdk-test` → 占位符被替换成绝对路径/`mcdve`，摘要带 `VERSION=1.0.0` |
| PATH 在新终端生效 | 需新开终端；广播只影响新进程 |
| 卸载后 PATH 清理的真机效果 | 需要完整走一次安装→卸载 |

---

## 六之一、实测踩过的四个坑（改这里之前必读）

| 坑 | 现象 | 结论 |
| --- | --- | --- |
| `!insertmacro MUI_HEADER_TEXT` | 编译报 `macro named "MUI_HEADER_TEXT" not found` | electron-builder 把自定义 include 放在 MUI2 **之前**；页眉文字改用 `GetDlgItem $HWNDPARENT 1037/1038 + WM_SETTEXT` 手写 |
| 在线安装漏替换占位符 | 在线装到的 skill 命令是 `{{MCDVE}} --version`，AI 无法执行 | 发布后实测发现；在线成功后也要跑 `Repair-Placeholders`（与离线共用） |
| `/WX`（警告即错误） | `warning 6010/6001` 直接让打包失败 | 安装器专用 `Var` / `Function` / `macro` 必须整体放进 `!ifndef BUILD_UNINSTALLER`——卸载器那趟编译不会插入它们，会变成"未被引用" |
| `Compress-Archive -LiteralPath "dir\\*"` | `ItemNotFound`，zip 生成不了 | `-LiteralPath` 不展开通配符；打目录内容要用 `-Path` |
| `skills add -a a,b` | `SKILLS_INVALID_AGENTS` | agent 必须重复传 `-a`（每个一个） |

另外：`Start-Process -PassThru` 在 Windows PowerShell 5.1 + 重定向时 **取不到 `ExitCode`**，
所以在线安装的成功判据必须是"目标目录里 `SKILL.md` 指纹变了"，不能看退出码（见 §3.1）。

---

## 七、扩展点

| 想加 | 改哪里 |
| --- | --- |
| 支持更多 agent | `installer-helper.ps1` 的 `Get-SkillTargetDirs` + `installer.nsh` 页面的复选框 + doctor 的 `skill_dirs()`（三处必须同步） |
| skill 内容更新 | 只改 `skills/mcne-modsdk-test/`，**不改** `{{MCDVE}}`；版本号进 `metadata.version` |
| 换在线源 | `electron-builder.yml` 不变；改 `installer-helper.ps1` 的 `-NpxPackage` 默认值 |
| 想让 CLI 自己装 skill | 目前刻意不做（安装逻辑归安装器）；若要加，复用 `installer-helper.ps1` 而不是重写 |
