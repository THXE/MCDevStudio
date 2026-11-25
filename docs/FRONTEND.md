# MCDevStudio 前端实现说明

> 配套：[README](../README.md)、[PRD2.md](PRD2.md)、[功能清单](FEATURES.md)
> 本文记录**前端**的设计规范、实现细节与验收记录。

---

## 1. 当前进度定位

| 层 | 状态 |
| --- | --- |
| 前端界面（窗口外壳 / 四个页面 / 六个弹窗 / 日志子窗口） | **已实现，可运行** |
| Rust sidecar 业务内核 | **已接入**，界面数据全部来自真实文件系统 |
| 登录 / 下载 / 热重载 | 未实现（界面已就位） |

界面不再使用示例数据：项目列表、游戏版本、存档都来自内核实时扫描。
`src/renderer/data.js` 只保留界面常量（枚举选项等），不再充当数据源。

数据链路：`app.js` → `api.js` → `ipcRenderer.invoke` → 主进程 → sidecar → 真实文件。

---

## 2. 目录结构

```text
MCDevStudio/
├── package.json                 Electron 入口配置
├── main.js                      主进程：窗口、IPC、截图/审计入口
├── preload.js                   contextBridge 安全暴露
├── src/
│   ├── main/core-client.js      sidecar 进程管理与 RPC 客户端
│   └── renderer/                渲染进程（前端）
│       ├── index.html           主窗口 DOM（含图标 sprite 与全部弹窗）
│       ├── app.js               页面渲染与交互逻辑
│       ├── api.js               内核调用封装
│       ├── data.js              界面常量（枚举选项）
│       ├── ui.js                DOM/格式化/浮层/通知/IME 工具
│       ├── styles/
│       │   ├── tokens.css       设计令牌：颜色、字号、圆角、阴影、主题
│       │   ├── base.css         重置、滚动、动效降级、骨架屏
│       │   ├── layout.css       标题栏、侧边栏、页面骨架
│       │   ├── components.css   按钮、表单、卡片、浮层、菜单、通知
│       │   └── pages.css        首页、游戏、设置、日志窗口专属样式
│       └── log/
│           ├── index.html       日志子窗口
│           └── log.js           日志流、搜索、跟随、过滤
├── core/                        Rust 业务内核（见 LAUNCH.md）
├── tools/                       开发期探针
│   ├── clip-audit.js            阴影裁切审计
│   ├── probe-typography.js      字号阶梯与溢出探针
│   ├── probe-shell.js           侧边栏折叠与滚动槽位探针
│   ├── probe-tooltip.js         tooltip 文案与定位探针
│   ├── probe-winbtn.js          标题栏按钮热区探针
│   ├── probe-contrast.js        暗色文字对比度探针
│   ├── probe-sidebar.js         侧边栏填充契约探针
│   ├── probe-sidebar-drag.js    拖拽跟手探针
│   └── probe-sidebar-bounds.js  宽度夹取 / 键盘 / 折叠边界探针
├── docs/                        文档
└── build/shots/                 各页面截图（自动生成，不入库）
```


---

## 3. 运行方式

```powershell
# 启动（需要图形环境）
node node_modules\electron\cli.js .

# 或
npm start
```

若 PowerShell 的 `npx.ps1` 被执行策略拦截，用 `node node_modules\electron\cli.js` 直接调用即可。

### 自动化入口（开发用）

```powershell
# 截取某个状态到 build/shots/<name>.png
node node_modules\electron\cli.js . --shot=dev
node node_modules\electron\cli.js . --shot=modal-test
node node_modules\electron\cli.js . --shot=log

# 阴影裁切审计（必须 cut=0）
node node_modules\electron\cli.js . --audit=modal-test

# 任意 DOM 探针
node node_modules\electron\cli.js . --eval=dev --eval-file=probe-typography.js
```

可用状态名：`home`、`dev`、`dev-hover`、`dev-dark`、`collapsed`、`game`、`settings`、
`settings-dev`、`settings-appearance`、`settings-about`、`menu`、`modal-newproject`、
`modal-test`、`modal-world`、`modal-download`、`modal-login`、`log`。

日志窗口额外支持带字号的截图状态：`log-12`、`log-18`、`log-24`（数字即字号），
用于验证缩放后的排版。

---

## 4. 设计系统

### 4.1 令牌（`tokens.css`）

| 类别 | 取值策略 |
| --- | --- |
| 表面 | `--paper` 窗口底 / `--panel` 内容区 / `--raised` 卡片与浮层，三级暖中性 |
| 描边 | 全部 **0.5px**：`--line`、`--line-strong`、`--line-faint` |
| 文字 | `--text` / `--text-2` / `--text-3` 三阶灰 |
| 强调色 | **只有一种**：松绿 `#2f6b52`，仅用于主按钮与选中态 |
| 语义色 | `--ok` / `--warn` / `--danger`，只用于状态圆点与危险文案 |
| 字号 | **严格 4 种**：12 / 13 / 15 / 20px，最小 12px |
| 圆角 | 5 / 7 / 9 / 12px，嵌套时按 `R_inner = max(0, R_outer - padding)` |
| 阴影 | **仅浮层**。面板与卡片一律纯平，靠 0.5px 描边切分 |

### 4.2 为什么不沿用旧 `index.html`

旧稿用的是暖褐 + 橙红强调色体系，阴影与装饰偏多。本次按 `desktop-agent-ui` 规范重做：

- 收敛为**单一强调色**
- 面板全部去阴影，改用 0.5px 微边框
- 字号从 4 种（含 10px 越界）收敛为 4 种且 ≥12px
- 圆角统一走同心圆公式

### 4.3 深色主题

`[data-theme="dark"]` 整体替换令牌，并按「暗色字重补偿」把 `--w-md` 从 500 降到 400、`--w-lg` 从 600 降到 500，抵消白字光晕导致视觉发胖。

**暗色灰阶需要单独调亮**：亮色下 `--text-3: #9a9288` 放在 `#1c1a18` 的暗底上只有 3.8:1，12px 小字达不到 WCAG AA。暗色单独取 `#8f877b`，实测次要文字全部 ≥4.5:1：

| 元素 | 对比度 |
| --- | --- |
| 正文（mod 日志） | 14.73 |
| 警告行 | 6.67 |
| 系统行 / 时间戳 / 来源标记 | 4.89 |
| 底栏 | 4.69 |
| 搜索框文字 | 13.28 |

### 4.4 跨窗口外观同步

主题与动效偏好**由主进程持有**，不是各窗口各存一份。

```text
主窗口切换主题
  → mcdev.appearance.set({ theme, reduceMotion })
  → 主进程更新权威值 + 更新各窗口原生底色
  → 向所有窗口广播 appearance:changed
  → 子窗口收到后替换 data-theme / color-scheme
```

- **新开窗口**：加载后主动 `appearance.get()` 拉取一次，不会先闪一下亮色；
- **已开窗口**：收到广播立即切换，无需重启；
- **原生层**：`setBackgroundColor()` 同步窗口底色，避免暗色下边缘露出亮色；
- **`color-scheme`**：同时写入，让原生滚动条、下拉框、输入框跟随主题。

日志子窗口不再硬编码 `data-theme="light"`，改为完全依赖同步通道。

验证（`--shot=log-sync`）：先开亮色子窗口，再切主窗口为暗色，子窗口自动从
`light|rgb(242,240,236)` 变为 `dark|rgb(26,25,23)`，`synced: true`。

---

## 5. 窗口外壳

- 标题栏内所有按钮（侧边栏折叠、最小化、最大化、关闭）均为 `no-drag`，控件区不触发整窗拖动；
- 最大化按钮图标随窗口状态在「方框 / 双框」之间切换，状态由主进程 `maximize` / `unmaximize` 事件推送，**不是前端猜测**；
- 关闭按钮 hover 转为 `#c0392b`，其余窗口按钮 hover 为中性底；
- 侧边栏可收起（216px → 44px），收起时品牌名、用户信息、头像、导航文字全部隐藏，只留图标。
- **折叠态整个用户区隐藏**（含头像）。折叠后只剩图标导航，头像留着会占据首屏第一个方块位、又没有文字说明，容易被误认为导航项。登录入口在「设置 → 账号与安全」中始终可用。
- 玩家头像统一为**正圆**（`border-radius: 50%`）：侧边栏 26px、设置页账号卡 36px，两处一致。

### 5.0.1 菜单栏与快捷键

**不能用 `Menu.setApplicationMenu(null)`**。这行会连带移除菜单的默认加速键，导致：

| 失效 | 快捷键 |
| --- | --- |
| 开发者工具 | `Ctrl+Shift+I` |
| 刷新 | `Ctrl+R` / `Ctrl+Shift+R` |
| 页面缩放 | `Ctrl+0` / `Ctrl+=` / `Ctrl+-` |
| 复制粘贴 | `Ctrl+C` / `Ctrl+V` / `Ctrl+X` |
| 撤销 | `Ctrl+Z` |
| 全屏 | `F11` |

正确做法是**挂一个不可见的菜单**：菜单项存在（加速键生效），但菜单栏本身隐藏：

```js
const menu = Menu.buildFromTemplate([...]);   // 只放 view / edit 角色
Menu.setApplicationMenu(menu);
win.setMenuBarVisibility(false);              // 界面外观不变
```

菜单只含 `role` 项，文案由 Electron 本地化，不需要自己写 label 也能正常工作。

验证入口：`node node_modules\electron\cli.js . --menu-check`，会打印全部菜单角色、
对应加速键、菜单栏可见性，并实际打开一次 DevTools 确认可用。

### 5.0 折叠按钮

按钮语义随状态翻转，**图标靠旋转过渡，而不是换图标**：

| 状态 | 箭头 | 提示文字 | `aria-expanded` |
| --- | --- | --- | --- |
| 展开 | `‹` 朝左（0°） | 收起侧边栏 | true |
| 折叠 | `›` 朝右（180°） | 展开侧边栏 | false |

```css
.icon-btn svg[data-rotate] {
  transform-origin: 50% 50%;
  transform: rotate(0deg);
  transition: transform 0.24s var(--ease-out);
}
.app.collapsed #collapseBtn svg { transform: rotate(180deg); }
```

**为什么用旋转而不是切换 `<use href>`**：换图标是瞬间跳变，没有中间态。旋转能画出真实的翻转动效，且几何上完全等价——左箭头路径绕中心 (8,8) 转 180°，顶点从 x=5.8 变到 x=10.2，与右箭头路径的顶点坐标一致。

两个工程细节：

- `transform-origin: 50% 50%` 必须显式写，SVG 在部分内核下默认以 `0 0` 为原点，会导致图形绕左上角甩出去；
- 旋转后轴对齐包围盒会变大（15px → 17.9px），但**图标盒仍是 15×15**，父级不会抖动。加上 `overflow: visible` 避免笔画在旋转中途被裁。

按钮盒子固定 26×26，配合 `.icon-btn:active` 的按下底色，点击有完整反馈。

### 5.1 侧边栏布局契约

按钮与侧边栏是**同一块面**，不是「卡片浮在留白里」。

| 状态 | 规则 |
| --- | --- |
| 展开 | 按钮 `width: 100%`，左右边缘距侧边栏边缘 **0px**，高 **44px** |
| 折叠 | 侧边栏宽 = 按钮宽 = 按钮高 = **44px**，即正方形 |
| 任意拖拽宽度 | 按钮始终等于侧边栏宽，随拖拽即时变化 |

按钮高度与折叠宽度统一为 **44px**，两者由不同变量驱动（`--side-item-h` 与 `--sidebar-w-collapsed`），但取值相同，因此折叠时天然构成正方形。

实现要点：

```css
.sidebar   { padding: 0 0 8px; }          /* 左右不留内边距，按钮可直接贴边 */
.nav       { width: 100%; gap: 0; }        /* 去掉按钮间的缝隙，形成连续条带 */
.nav-item  { width: 100%; height: var(--side-item-h); padding: 0 12px; border-radius: 0; }

/* 折叠：边长取同一个变量，天然是正方形 */
.app.collapsed .sidebar  { width: var(--sidebar-w-collapsed); }
.app.collapsed .nav-item { height: var(--sidebar-w-collapsed); padding: 0; justify-content: center; }
```

**为什么用 `width: 100%` 而不是写死像素**：只要求容器宽度变化，按钮自动跟随，因此展开、折叠、拖拽中三种状态共用一套规则，不需要写三份样式。侧边栏宽度写在根节点的 `--sidebar-w` / `--sidebar-w-collapsed` 上，标题栏品牌区、拖拽手柄、按钮全部读同一组变量，永不脱节。

选中态用左侧 2px 强调色竖条（`::before`）；折叠时改为底部 16px 短横线并居中，因为折叠后贴左边会显得偏移。

### 5.2 拖拽调整宽度

| 项 | 取值 |
| --- | --- |
| 热区 | 8px 宽，紧贴侧边栏右缘 |
| 视觉 | 默认透明，悬停/拖拽时显示 2px 强调色竖线 |
| 范围 | 168px ~ 360px，超出自动夹取 |
| 默认 | 216px |
| 持久化 | `localStorage['mcdev.sidebar']`，重启恢复 |
| 双击 | 在 216 与 280 之间切换 |
| 键盘 | 手柄可 Tab 聚焦，←/→ 每次 8px，Home/End 到两端 |
| 折叠态 | 手柄隐藏并退出 Tab 序列，拖拽无效 |

**拖拽中关闭过渡**：`.app.resizing` 状态下清除 `transition`，否则宽度会有 0.18s 追赶延迟，手感发黏。同时用 `setPointerCapture` 保证拖出窗口边界也不丢事件，松手必定收尾。

实测（`probe-sidebar-drag.js` 模拟真实指针事件）：216 → 300 全程按钮同步，松手后保持，`fillsDuring / persisted / fillsAfter` 全部为真。

---

## 6. 页面清单与已实现交互

### 6.1 首页

- 按时段变化的问候语（凌晨 / 上午 / 下午 / 晚上），登录后带昵称；
- 四项状态条：项目数、游戏环境数、可用存档数、默认版本；
- 环境异常提示条：当有游戏状态非「可用」时出现，可直接跳转游戏页；
- 「最近编辑」按修改时间排序，点击直接打开该项目的开发测试；
- 「最近测试」按存档最后游玩时间排序；
- 「游戏环境」列出前三个，带默认标识与状态。

### 6.2 开发页

- 卡片网格，自适应列宽（`minmax(212px, 1fr)`）；
- 筛选：全部 / 模组 / 最近（7 天内），带 `aria-selected`；
- 搜索：匹配作品名、目录名、命名空间；
- 卡片悬浮或右键激活时，右下角浮出「开发测试」；
- 右键菜单完整实现 PRD 4.2 的八项：配置、打开目录、通过 VSCode 打开、导出、复制、置顶、移除、删除；
- 「移除」与「删除」文案区分明确，删除走二次确认并标明不可撤销；
- 置顶后卡片右上角出现图钉，排序优先级提升；
- 双击卡片或按 Enter 直接开测。

### 6.3 游戏页

- 列表行式卡片：版本号、默认标识、状态徽标（可用 / 文件缺失 / 配置异常）、路径、添加时间；
- 筛选：全部 / 可用 / 异常；
- 行内操作：设为默认、打开目录、重新检查、移除配置；
- 移除配置只解除引用，不删磁盘文件（确认弹窗里写明）。

### 6.4 设置页

五个分区，左侧锚点导航：

| 分区 | 内容 |
| --- | --- |
| 账号与安全 | 账号卡片、登录入口、保持登录、清除本地凭据 |
| 游戏 | 默认版本、安装目录、启动时检查 |
| 开发测试 | **热重载按键捕获**、重载后聊天提示、日志噪音过滤、存档位置 |
| 外观 | 主题（浅色 / 深色）、减弱动效 |
| 关于 | 版本号、Electron 运行时、数据目录、字体许可声明 |

**热重载按键捕获**是本页最实质的交互：点击按钮进入捕获态，按下 F6/F7/F8/F9/F10/F11 生效，Esc 取消。只接受单键，因为游戏侧 `OnKeyPressInGame` 只给单键码，组合键需要在软件侧自己维护修饰键状态，不可靠。

### 6.5 日志子窗口

- 独立 `BrowserWindow`（980×640），无边框自绘标题栏；
- 等宽字体 `JetBrains Mono` 优先，逐级回退；
- 每条日志三段：时间（等宽数字）、来源标记（SYSTEM / GAME / MOD）、正文；
- 颜色语义：ERROR 红、WARN 黄、MOD 绿来源标记；
- **搜索**：实时匹配、命中计数、上下跳转（Enter / Shift+Enter）、命中行高亮；
- **视口跟随**：距底部 ≤44px 视为跟读，自动贴底；用户向上翻看立即冻结，右下角出现「回到底部」；
- **噪音过滤**：默认开启，滤掉空行、`Specified image could not be found`、`TextureSet`、`[mcs_log]`、`LoadWindowsAddonPy`；
- 行数上限 10000，超出丢弃最早的并显示已丢弃计数；
- 清屏、保存按钮（保存需接入 sidecar 的 `log.save`）。

**字号缩放**：

| 操作 | 行为 |
| --- | --- |
| `Ctrl` `+` | 放大 1px（也接受 `Ctrl Shift =`、数字键盘 `Add`） |
| `Ctrl` `-` | 缩小 1px（也接受数字键盘 `Subtract`） |
| `Ctrl` `0` | 复位到 12px |
| `Ctrl` 滚轮 | 向上放大，向下缩小 |
| 底栏「字号 18px」 | 显示当前值，点击即复位 |

范围 **12 ~ 28px**，12px 是下限，与全站最小字号门禁一致；默认 12px，选择存进 `localStorage['mcdev.logFontSize']`，重开窗口保持。

实现要点：

```css
.console { font-size: var(--log-font-size, 12px); }
.log-time { flex: 0 0 calc(var(--log-font-size, 12px) * 5); }
.log-src  { flex: 0 0 calc(var(--log-font-size, 12px) * 3.8); }
```

- 字号走 CSS 变量，**行高用无单位值 1.62 自动等比跟随**，不需要另算；
- 时间列与来源列原本是写死 60px / 46px，放大后会挤压正文，改为按字号比例计算；
- 缩放**不加 transition**，一次性改字号直接重排，比逐帧过渡更跟手；
- 缩放后做滚动补偿：原本贴底的继续贴底，正在回溯阅读的按原底部距离还原视口，内容不跳。

---

## 6.6 Tooltip

用 `[data-tip]` 标记任意元素即可获得提示浮层，由 `ui.js` 的 `initTooltips()` 统一接管。

**实现要点**：浮层**挂载在 `body`**，而不是触发元素的 `::after`。原因是最初用 CSS 伪元素实现时，提示框被 `.modal` 的 `overflow: hidden`（裁切圆角的那个）直接切掉一半，表现为「提示框只有一半、压住表单」。挂到 body 后彻底脱离所有祖先裁切上下文。

| 行为 | 说明 |
| --- | --- |
| 定位 | 默认在元素上方 7px，上方放不下自动翻到下方 |
| 边界 | 左右自动收进视口，永不越界 |
| 触发 | 鼠标悬停、键盘 `focus` 均可用（触发器是 `<button>`，可 Tab 到达） |
| 收起 | 移出、失焦、滚动、窗口缩放、按 Esc 都会立即收起 |
| 图标 | 信息圆点 `i-info`，不是警告三角 |

已用 `tools/probe-tooltip.js` 逐项验证：三处提示的文案与触发元素一一对应，浮层均在视口内、位置紧邻触发元素、深色主题下同样正确。

---

## 6.7 标题栏按钮热区

自绘标题栏的窗口按钮必须**撑满标题栏整高**，否则鼠标只要稍微上下移动就会离开按钮，表现为 hover 变色时有时无、点击不灵敏。

规范写法：

```css
.titlebar, .log-head { align-items: stretch; }   /* 容器拉伸 */
.win-controls { align-items: stretch; align-self: stretch; }
.win-btn     { width: 46px; align-self: stretch; }
```

三个按钮热区统一为 **46×40**，与标题栏等高。两个窗口都用 `tools/probe-winbtn.js` 验证过 `coversFullBar = true`。

---

## 7. 弹窗

六个主弹窗 + 一个通用确认框，层级关系：

```text
开发测试 (modal-test)          ← 基础层
  └─ 新建世界 (modal-world)    ← lv2，覆盖其上
```

| 弹窗 | 关键行为 |
| --- | --- |
| 新建项目 | 作品名 / 目录名 / 命名空间三项校验；目录名实时查重；点选存放位置 |
| 开发测试 | 版本下拉按可用性禁用；世界单选带导出按钮；模组列表当前项目强制勾选且禁用；渲染引擎按客户端类型限制选项 |
| 新建世界 | 九个字段与 PRD 7.2 一一对应；`level_id` 自动生成 32 位 hex；创建后立即出现在世界列表并选中 |
| 导入游戏 | 目录选择后展示识别结果，可导入 |
| 下载游戏 | 版本列表带体积；未登录时按钮禁用并提示；目录选择器 |
| 登录 | 账号密码 + 保持登录 + 协议勾选；**未勾协议或字段为空时按钮禁用**；密码框不回显不落盘 |

### 7.1 协议链接

登录弹窗的「用户协议」「隐私政策」是**可点击链接**，用系统浏览器打开：

| 链接 | 地址 |
| --- | --- |
| 用户协议 | `https://mcdev.webapp.163.com/static/用户协议.html`（URL 编码） |
| 隐私政策 | `https://mc.163.com/yszc.html` |

实现要点：

- 用 `<button>` 而非 `<a href>`，因为渲染进程有 `will-navigate` 拦截，`<a>` 会被拦下来网；
- 点击时 `preventDefault` + `stopPropagation`，**不会触发外层复选框的勾选**；
- 走 `mcdev.shell.openExternal` → 主进程 `shell.openExternal`，用系统默认浏览器打开；
- 主进程对 URL 做 `^https?://` 白名单校验，非 http(s) 直接拒绝。

自动化验证时给主进程设 `MCDEV_DRY_RUN=1`，只打印 `EXTERNAL_URL` 而不真的拉起浏览器，避免测试时弹出一堆窗口。

### 交互细节

- **焦点归还**：弹窗打开时记录触发元素，关闭后归还焦点；
- **Esc 逐层关闭**：先关菜单，再关最上层弹窗；
- **点击遮罩关闭**，点击弹窗本体不关闭；
- **IME 守卫**：登录框的 Enter 提交在中文选词确认时被拦截（组字中或组字结束 500ms 内），避免选词把表单直接提交；
- **滚动槽位锁定**：内容区 `scrollbar-gutter: stable`，弹窗开关不会引起横向突跳（已用探针验证开关前后宽度一致）。

---

## 8. 已验证项目

### 8.1 阴影裁切审计（`clip-audit.js`）

在真实 Electron 窗口内、`{ viewport: true, hover: true }` 条件下逐个状态执行：

| 状态 | cut | hidden |
| --- | --- | --- |
| home | 0 | 0 |
| dev | 0 | 0 |
| dev-hover | 0 | 0 |
| dev-dark | 0 | 0 |
| game | 0 | 0 |
| settings | 0 | 0 |
| modal-test | 0 | 0 |
| modal-world | 0 | 0 |
| modal-login | 0 | 0 |
| modal-newproject | 0 | 0 |
| modal-download | 0 | 0 |

**所有状态 `cut = 0`**。过程中修掉一处真实缺陷：`modal-test` 的弹窗阴影下沿外扩 30px，而遮罩层只有 28px 内边距，被 `overflow` 切掉半截。修复方式是收紧 `--shadow-modal` 的模糊与偏移，让外扩量落在余量之内，而不是去改遮罩内边距。

### 8.2 排版探针

```json
{
  "fontSizes": ["12px", "13px", "15px", "20px"],
  "middot": [],
  "overflowX": 0
}
```

- 字号严格 4 种，最小 12px；
- 全界面无中点「·」分隔符（一律用 0.5px 竖线 `vsep` 或布局留白）；
- 无横向溢出。

### 8.3 外壳探针

- 折叠前后侧边栏宽度切换正常，文字与用户信息按预期隐藏；
- 弹窗开关前后内容区宽度一致（1103px → 1103px），滚动槽位稳定。

### 8.4 修复记录

| 缺陷 | 现象 | 根因 | 修复 |
| --- | --- | --- | --- |
| 弹窗阴影被切 | `modal-test` 阴影下沿露半截 | 阴影外扩 30px > 遮罩内边距 28px | 收紧 `--shadow-modal`，不动遮罩 |
| **Tooltip 显示错误** | 新建项目弹窗的提示框只有一半，压住「作品名称」输入框 | 提示框是 `.modal` 内部的 `::after` 伪元素，被 `.modal` 的 `overflow: hidden` 裁掉 | 改为挂载到 `body` 的独立浮层，彻底脱离祖先裁切 |
| Tooltip 图标语义错 | 辅助说明用了警告三角 | 复用 `i-alert` | 新增 `i-info` 并在 `ui.js` 暴露 `initTooltips()` |
| 字号越界 | 出现 10px 品牌字与 25px 首页标题 | 硬编码像素值绕过令牌 | 统一收敛到 12/13/15/20px 四档 |
| 置顶标记错位 | 图钉出现在卡片左下角 | 被放进了 flex 布局的 `pcard-foot` | 提为卡片绝对定位元素，固定右上角 |
| 图标不渲染 | 首页列表图标全空 | `icon()` 对已带 `#` 的 id 又拼了一次 `#` | 统一前缀处理 |
| **日志窗按钮悬浮失灵** | 标题栏按钮 hover 时有时无，热区只有图标那一小条 | `.log-head` 用 `align-items: center`，`.win-controls` 被迫收缩成 15px 高 | 标题栏改 `stretch`，`.win-btn` 加 `align-self: stretch` 撑满 40px |
| **子窗口不跟随暗色主题** | 主窗口切暗色后，日志窗口仍是亮色 | 子窗口 HTML 硬编码 `data-theme="light"`，且主题只写当前文档的 `documentElement`，从未跨窗口传递 | 主题上收到主进程持有，新增 `appearance.get/set/onChange` 通道，新建时拉取、切换时广播 |
| 暗色次要文字偏灰 | 12px 时间戳对比度仅 3.8:1 | 亮色灰阶直接沿用到暗底 | 暗色单独定义 `--text-3`，实测提升到 4.89:1 |
| **折叠按钮行为不完整** | 收起/展开都是同一个左箭头，且切换是瞬间跳变无动画 | 图标写死 `#i-chevron-left`，从未随状态切换，也没有 transition | 保留同一图标，折叠时 `rotate(180deg)`，加 0.24s 过渡与 `transform-origin` |

---

## 9. 可访问性与桌面语义

- 全键盘可达，`:focus-visible` 才有焦点环，鼠标操作不打扰；
- 卡片可 `tabindex="0"`，Enter / Space 触发开测；
- 世界单选、顶部分段器均带 `role` / `aria-selected` / `aria-checked`；
- 正文默认不可拖选（桌面软件语义），输入框、日志区、`.selectable` 例外；
- 日志区强制 `direction: ltr`，终端输出与时间戳在 RTL 环境下也不翻转；
- 模态弹窗 `role="dialog"` + `aria-modal="true"`；
- 减弱动效双层守卫：`prefers-reduced-motion` 媒体查询 + `[data-reduce-motion]` 属性，两者都会把动画压到 0.01ms。

---

## 10. 内核数据链路

界面数据全部来自内核，无本地缓存副本：

| 数据 | 方法 | 何时拉取 |
| --- | --- | --- |
| 全局配置 | `core.config.get` | 启动、设置变更后 |
| 游戏列表 | `game.list` | 启动、导入/移除/刷新后 |
| 项目列表 | `project.list` | 启动、增删改置顶后 |
| 存档列表 | `world.list` | 启动、绑定/新建后 |

写入类操作走「调用 → 重新拉取 → 重渲染」：

```js
await api.pinProject(id, true);
const list = await api.listProjects();
state.projects = list.map(...);
renderProjects();
```

`api.js` 统一封装调用与错误文案转换：

```js
export async function call(method, params) { ... }
export function describeError(error) { ... }   // 错误码 → 中文提示
```

界面只认 `error.message`，不关心内核的 `kind` 细节。

---

## 11. 已知边界

| 项 | 说明 |
| --- | --- |
| 登录 | UI 完整，`auth.login` 未实现；启动测试用本地占位 token |
| 下载 | 弹窗完整，`download.*` 未实现 |
| 导出项目 / 导出世界 | 菜单项与按钮存在，未接内核 |
| 通过 VSCode 打开 | 只弹提示，未调 `shell` 拉起 |
| 复制项目 | 菜单项存在，未接内核 |
| 模板系统 | PRD 未定义结构，下拉框是固定三项 |
| 下载进度条 | 样式已就位，未接真实进度 |
| 图标 | 全部内联 SVG sprite，未做多尺度位图图标 |

---

## 12. 下一步

1. **登录**（P0）：`auth.login` + 447 内嵌窗口，是下载功能的前置
2. **下载游戏**（P0）：九步流程，协议已摸清
3. **模组热重载**（P1）：辅助行为包 + 游戏内按键
4. **导出**（P1）：项目与世界打包

详细待办见 [功能清单](FEATURES.md)。
