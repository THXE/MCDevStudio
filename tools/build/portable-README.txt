MCDevStudio CLI —— 便携版说明
=============================

这个压缩包里是独立的命令行工具 mcdve.exe，不需要安装、
不需要 Electron、不需要 Node.js、不需要 MCDevStudio 桌面版。

一、第一次用
------------

  1) 解压到任意目录（例如 D:\Tools\mcdve），不要只解开 exe 就删掉 templates 目录。
  2) 打开终端，进入该目录，先跑一次自检：

       .\mcdve.exe doctor

    它会检查：数据目录、配置、项目/游戏注册表、账号状态、模板、
    文件权限、AI Skill、PATH。带 [FAIL] 的项按 detail/hint 处理。

  3) 看有哪些命令：

       .\mcdve.exe --help

二、常用起手命令
----------------

  .\mcdve.exe project list
  .\mcdve.exe game list
  .\mcdve.exe dev test <项目>             前台运行，实时打印游戏日志
  .\mcdve.exe dev test <项目> --background
  .\mcdve.exe dev logs --follow
  .\mcdve.exe dev reload                 改动脚本后热重载（结果看日志里 [MCDevHotReload] ok）

  数据目录与桌面版共享（默认 %LOCALAPPDATA%\MCDevStudio\）；
  想隔离做实验就加 --data-dir <目录>，不会碰你真实的数据。

三、要不要加 PATH（可选）
------------------------

本便携版**不会修改任何环境变量**。想在任何目录直接敲 mcdve：

  - 方式 A（临时）：在当前终端里
        set PATH=%CD%;%PATH%

  - 方式 B（永久，仅当前用户）：
        系统属性 → 环境变量 → 用户变量 Path → 新建 → 填入本目录路径

  加完要**新开一个终端**才生效（已打开的窗口不会更新）。

四、装成桌面版的一部分（可选）
------------------------------

MCDevStudio 安装包会把同一个 mcdve.exe 放到
  <安装目录>\resources\bin\mcdve.exe
并在安装向导里可选：加入 PATH、为 AI 助手安装开发测试 Skill。
便携版两者都不做——需要 skill 就按下一节手动装。

五、AI 开发测试 Skill（可选）
-----------------------------

skill 名：mcne-modsdk-test（教 AI 用 mcdve 走完「建项目 → 开测 → 看日志 →
改脚本 → 热重载」的闭环）。

  在线安装（需要 Node.js / 网络）：
      npx skills add THXE/MCDevStudio --skill mcne-modsdk-test -g

  离线/手动安装：
      把本包所在仓库里的 skills\mcne-modsdk-test\ 整个目录复制到
        %USERPROFILE%\.agents\skills\mcne-modsdk-test\
      再把目录内 SKILL.md 与 references\commands.md 里的 {{MCDVE}}
      替换成 .\mcdve.exe 的绝对路径（带引号）。

  Claude Code 读 %USERPROFILE%\.claude\skills\，ZCode 读 %USERPROFILE%\.zcode\skills\，
  其它（Pi / Codex / 通用）读 %USERPROFILE%\.agents\skills\。

六、退出码速查
--------------

  0 成功        1 通用/不支持    2 参数错误     3 资源不存在
  4 冲突        5 权限不足       6 网络(预留)   7 配置错误
  8 用户取消    9 外部进程启动失败

更多：--format json 输出机器可读结果（stdout 只有一个 JSON 对象，日志在 stderr）。
