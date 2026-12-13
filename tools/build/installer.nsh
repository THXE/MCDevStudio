; MCDevStudio —— 安装器 NSIS 钩子（electron-builder "nsis.include" 的唯一入口）。
;
; 本文件历史名是 uninstaller.nsh（只处理卸载缓存清理），现在承担全部自定义钩子。
;
; 结构上分两段，**这个分割是必须的**：
;
;   !ifndef BUILD_UNINSTALLER   安装器专用：静默参数解析、自定义页、装 skill、写 PATH
;   (全局)                      customUnInstall：卸载清理（installer/uninstaller 两趟都要）
;
; 为什么必须分割：electron-builder 用同一个脚本编译安装器与卸载器（卸载器那趟
; 定义 BUILD_UNINSTALLER），而且 makensis 以 /WX 运行——**警告即错误**。
; 安装器专用的 Var / Function 在卸载器那趟会变成「未被引用」，
; 直接产出 warning 6001/6010 并让打包失败（实测踩过三轮）。
;
; 两条铁律：
;   * **装 skill 失败绝不能让软件安装失败**。helper 脚本自己吞掉所有错误并 exit 0，
;     这里只读结果摘要并提示用户。
;   * 卸载只删「白名单内的缓存目录」和「本次安装写进 PATH 的那一段」，
;     绝不碰用户数据（项目 / 游戏 / 存档 / 凭据 / 模板 / 下载缓存 / 配置）。
;
; 编码：本文件含中文界面文案，必须存为 **UTF-8 with BOM** 且 CRLF。
;   NSIS 3（electron-builder 默认 unicode 安装包）靠 BOM 识别 UTF-8；
;   没有 BOM 会按系统 ANSI 代码页解码，中文会变乱码。

!include "FileFunc.nsh"    ; ${GetOptions}
!include "nsDialogs.nsh"   ; 自定义页控件
!include "LogicLib.nsh"
!include "WinMessages.nsh" ; ${HWND_BROADCAST} / ${WM_SETTINGCHANGE} / ${WM_SETTEXT}

!ifndef BUILD_UNINSTALLER

; ───────────────────────── 状态 ─────────────────────────
Var SkillMode      ; auto | offline | npx | off（off = 用户不装）
Var SkillAgents    ; 逗号分隔；空 = 交给 helper（其内部按通用目录处理）
Var PathMode       ; auto | yes | no
Var SkillPageHandle
Var SkillCheckbox
Var AgentPiBox
Var AgentCodexBox
Var AgentClaudeBox
Var AgentZcodeBox
Var AgentUniversalBox
Var PathCheckbox

; ───────────────────────── 1. 静默参数 ─────────────────────────
; 例：MCDevStudio-Setup.exe /S /SKILL=offline /SKILLAGENTS=pi,claude-code /PATH=yes
!macro customInit
  StrCpy $SkillMode "auto"
  StrCpy $SkillAgents ""
  StrCpy $PathMode "auto"

  ClearErrors
  ${GetOptions} $CMDLINE "/SKILL=" $0
  ${IfNot} ${Errors}
    StrCpy $SkillMode $0
  ${EndIf}

  ClearErrors
  ${GetOptions} $CMDLINE "/SKILLAGENTS=" $0
  ${IfNot} ${Errors}
    StrCpy $SkillAgents $0
  ${EndIf}

  ClearErrors
  ${GetOptions} $CMDLINE "/PATH=" $0
  ${IfNot} ${Errors}
    StrCpy $PathMode $0
  ${EndIf}
!macroend

; ───────────────────────── 2. 自定义页 ─────────────────────────
!macro customPageAfterChangeDir
  Page custom SkillPageCreate SkillPageLeave
!macroend

; 设置自定义页的页眉文字。
;
; **不能**用 `!insertmacro MUI_HEADER_TEXT`：electron-builder 是在 MUI2 被 include
; 之前展开 `customPageAfterChangeDir` 的，宏还不存在，编译直接报
; `macro named "MUI_HEADER_TEXT" not found`（实测）。这里照 MUI2 的实现手写——
; 页眉就是父窗口的 1037/1038 两个静态控件，运行时 SendMessage 设文本即可。
Function SetSkillPageHeader
  LockWindow on
  GetDlgItem $0 $HWNDPARENT 1037
  SendMessage $0 ${WM_SETTEXT} 0 "STR:AI 助手扩展（可选）"
  GetDlgItem $0 $HWNDPARENT 1038
  SendMessage $0 ${WM_SETTEXT} 0 "STR:为 AI 编码助手安装开发测试 Skill；并决定是否把 mcdve 加入 PATH。"
  LockWindow off
FunctionEnd

Function SkillPageCreate
  Call SetSkillPageHeader

  nsDialogs::Create 1018
  Pop $SkillPageHandle
  ${If} $SkillPageHandle == error
    Abort
  ${EndIf}

  ${NSD_CreateLabel} 0 0 100% 20u "安装后，AI 助手可以按 skill 里的说明用 mcdve 完成“改代码 → 开测 → 看日志 → 热重载”的闭环。$\r$\n不装也不影响软件本身，随时可用 npx 或手动复制补装。"
  Pop $0

  ${NSD_CreateCheckbox} 0 24u 100% 12u "为 AI 助手安装开发测试 Skill（mcne-modsdk-test）"
  Pop $SkillCheckbox
  ${NSD_Check} $SkillCheckbox

  ${NSD_CreateCheckbox} 10u 38u 90% 12u "Pi（写 ~/.agents/skills）"
  Pop $AgentPiBox
  ${NSD_CreateCheckbox} 10u 50u 90% 12u "Codex（写 ~/.agents/skills，与 Pi 同一目录）"
  Pop $AgentCodexBox
  ${NSD_CreateCheckbox} 10u 62u 90% 12u "Claude Code（写 ~/.claude/skills）"
  Pop $AgentClaudeBox
  ${NSD_CreateCheckbox} 10u 74u 90% 12u "ZCode（写 ~/.zcode/skills）"
  Pop $AgentZcodeBox
  ${NSD_CreateCheckbox} 10u 86u 90% 12u "通用 / 其它（写 ~/.agents/skills）"
  Pop $AgentUniversalBox
  ${NSD_Check} $AgentUniversalBox

  ${NSD_CreateCheckbox} 0 106u 100% 12u "将 mcdve 加入 PATH（推荐；只追加当前用户的 Path，不改系统 Path）"
  Pop $PathCheckbox
  ${NSD_Check} $PathCheckbox

  ${NSD_CreateLabel} 0 124u 100% 16u "安装时优先用在线方式（npx skills）取最新版，失败自动改用安装包内自带的离线副本。"
  Pop $0

  ; 预勾选：检测到用户已经装了对应工具就替他勾上（省得他以为默认没开）
  ${If} ${FileExists} "$PROFILE\.pi"
    ${NSD_Check} $AgentPiBox
  ${EndIf}
  ${If} ${FileExists} "$PROFILE\.codex"
    ${NSD_Check} $AgentCodexBox
  ${EndIf}
  ${If} ${FileExists} "$PROFILE\.claude"
    ${NSD_Check} $AgentClaudeBox
  ${EndIf}
  ${If} ${FileExists} "$PROFILE\.zcode"
    ${NSD_Check} $AgentZcodeBox
  ${EndIf}

  nsDialogs::Show
FunctionEnd

Function SkillPageLeave
  ; ── skill 开关 ──
  ${NSD_GetState} $SkillCheckbox $0
  ${If} $0 == ${BST_CHECKED}
    ${If} $SkillMode == "off"
      StrCpy $SkillMode "auto"
    ${EndIf}
  ${Else}
    StrCpy $SkillMode "off"
  ${EndIf}

  ; ── agent 多选 → 逗号串 ──
  ${If} $SkillMode != "off"
    StrCpy $SkillAgents ""
    ${NSD_GetState} $AgentPiBox $0
    ${If} $0 == ${BST_CHECKED}
      StrCpy $SkillAgents "$SkillAgents,pi"
    ${EndIf}
    ${NSD_GetState} $AgentCodexBox $0
    ${If} $0 == ${BST_CHECKED}
      StrCpy $SkillAgents "$SkillAgents,codex"
    ${EndIf}
    ${NSD_GetState} $AgentClaudeBox $0
    ${If} $0 == ${BST_CHECKED}
      StrCpy $SkillAgents "$SkillAgents,claude-code"
    ${EndIf}
    ${NSD_GetState} $AgentZcodeBox $0
    ${If} $0 == ${BST_CHECKED}
      StrCpy $SkillAgents "$SkillAgents,zcode"
    ${EndIf}
    ${NSD_GetState} $AgentUniversalBox $0
    ${If} $0 == ${BST_CHECKED}
      StrCpy $SkillAgents "$SkillAgents,universal"
    ${EndIf}
    ; 去掉前导逗号
    StrCpy $SkillAgents $SkillAgents "" 1
  ${EndIf}

  ; ── PATH ──
  ${NSD_GetState} $PathCheckbox $0
  ${If} $0 == ${BST_CHECKED}
    StrCpy $PathMode "yes"
  ${Else}
    StrCpy $PathMode "no"
  ${EndIf}
FunctionEnd

; ───────────────────────── 3. 安装动作 ─────────────────────────
!macro customInstall
  ; ── PATH ──
  ${If} $PathMode != "no"
    DetailPrint "将 mcdve 目录加入用户 PATH ..."
    nsExec::ExecToLog 'powershell -NoProfile -ExecutionPolicy Bypass -File "$INSTDIR\resources\installer-helper.ps1" -AddPathToUserEnv -McdevePath "$INSTDIR\resources\bin\mcdve.exe" -LogPath "$TEMP\mcdevstudio-skill-install.log"'
    Pop $0
    ; 广播环境变量变更：新开的终端/进程才能看到新 PATH（已开的窗口不会变）
    SendMessage ${HWND_BROADCAST} ${WM_SETTINGCHANGE} 0 "STR:Environment" /TIMEOUT=3000
  ${EndIf}

  ; ── skill ──
  ${If} $SkillMode != "off"
    DetailPrint "安装 AI 开发测试 Skill（mode=$SkillMode, agents=$SkillAgents）..."
    nsExec::ExecToLog 'powershell -NoProfile -ExecutionPolicy Bypass -File "$INSTDIR\resources\installer-helper.ps1" -Mode "$SkillMode" -Agents "$SkillAgents" -AddPath "$PathMode" -SourceDir "$INSTDIR\resources\skills\mcne-modsdk-test" -McdevePath "$INSTDIR\resources\bin\mcdve.exe" -LogPath "$TEMP\mcdevstudio-skill-install.log"'
    Pop $0
    Call ShowSkillResult
  ${EndIf}
!macroend

; 结果摘要由 helper 写成纯 ASCII 单行：RESULT=...;VERSION=...;AGENTS=...;ADDPATH=...
Function ShowSkillResult
  ClearErrors
  FileOpen $0 "$TEMP\mcdevstudio-skill-result.txt" r
  ${If} ${Errors}
    Return
  ${EndIf}
  FileRead $0 $1
  FileClose $0

  StrCpy $2 "已尝试安装（结果见日志）。"
  ${If} $1 != ""
    StrCpy $2 "$1"
  ${EndIf}

  MessageBox MB_ICONINFORMATION|MB_OK "AI Skill 安装：$\r$\n$2$\r$\n$\r$\n日志：$TEMP\mcdevstudio-skill-install.log$\r$\n$\r$\n提示：离线安装只写 %USERPROFILE%\.agents\skills；勾了 Claude Code / ZCode 的话，其专属目录需手动复制（日志里给了路径）。"
FunctionEnd

!endif ; BUILD_UNINSTALLER

; ───────────────────────── 4. 卸载 ─────────────────────────
;
; 只删两类东西（installer/uninstaller 两趟编译都会用到这个宏）：
;   a) %APPDATA%\MCDevStudio\ 下的 Electron 纯缓存目录（白名单，逐个判断存在）；
;   b) 本次安装写进用户 PATH 的那一段（由 helper 精确按 ';' 分段删除）。
; 用户数据（项目/游戏/存档/凭据/模板/下载缓存/配置）一律不动；
; 已安装到用户 skills 目录的 skill 也**不删**（属用户级配置，用户可能改过）。
!macro customUnInstall
  ; 卸载器可能以提升权限运行；把 shell 上下文钉在当前用户，$APPDATA 才指向本用户
  SetShellVarContext current

  IfFileExists "$APPDATA\MCDevStudio\Cache" 0 +2
    RMDir /r "$APPDATA\MCDevStudio\Cache"

  IfFileExists "$APPDATA\MCDevStudio\Code Cache" 0 +2
    RMDir /r "$APPDATA\MCDevStudio\Code Cache"

  IfFileExists "$APPDATA\MCDevStudio\GPUCache" 0 +2
    RMDir /r "$APPDATA\MCDevStudio\GPUCache"

  IfFileExists "$APPDATA\MCDevStudio\GPUPersistentCache" 0 +2
    RMDir /r "$APPDATA\MCDevStudio\GPUPersistentCache"

  IfFileExists "$APPDATA\MCDevStudio\GrShaderCache" 0 +2
    RMDir /r "$APPDATA\MCDevStudio\GrShaderCache"

  IfFileExists "$APPDATA\MCDevStudio\ShaderCache" 0 +2
    RMDir /r "$APPDATA\MCDevStudio\ShaderCache"

  IfFileExists "$APPDATA\MCDevStudio\DawnCache" 0 +2
    RMDir /r "$APPDATA\MCDevStudio\DawnCache"

  IfFileExists "$APPDATA\MCDevStudio\DawnGraphiteCache" 0 +2
    RMDir /r "$APPDATA\MCDevStudio\DawnGraphiteCache"

  IfFileExists "$APPDATA\MCDevStudio\DawnWebGPUCache" 0 +2
    RMDir /r "$APPDATA\MCDevStudio\DawnWebGPUCache"

  IfFileExists "$APPDATA\MCDevStudio\Crashpad" 0 +2
    RMDir /r "$APPDATA\MCDevStudio\Crashpad"

  IfFileExists "$APPDATA\MCDevStudio\CrashpadMetrics" 0 +2
    RMDir /r "$APPDATA\MCDevStudio\CrashpadMetrics"

  IfFileExists "$APPDATA\MCDevStudio\logs" 0 +2
    RMDir /r "$APPDATA\MCDevStudio\logs"

  IfFileExists "$APPDATA\MCDevStudio\Media Cache" 0 +2
    RMDir /r "$APPDATA\MCDevStudio\Media Cache"

  IfFileExists "$APPDATA\MCDevStudio\Service Worker\CacheStorage" 0 +2
    RMDir /r "$APPDATA\MCDevStudio\Service Worker\CacheStorage"

  IfFileExists "$APPDATA\MCDevStudio\Service Worker\ScriptCache" 0 +2
    RMDir /r "$APPDATA\MCDevStudio\Service Worker\ScriptCache"

  IfFileExists "$APPDATA\MCDevStudio" 0 +2
    RMDir "$APPDATA\MCDevStudio"

  ; PATH：调用 helper（文件可能已随卸载删除，缺失时静默跳过）
  IfFileExists "$INSTDIR\resources\installer-helper.ps1" 0 +4
    nsExec::ExecToLog 'powershell -NoProfile -ExecutionPolicy Bypass -File "$INSTDIR\resources\installer-helper.ps1" -RemovePathFromUserEnv -McdevePath "$INSTDIR\resources\bin\mcdve.exe" -LogPath "$TEMP\mcdevstudio-skill-install.log"'
    Pop $0
    SendMessage ${HWND_BROADCAST} ${WM_SETTINGCHANGE} 0 "STR:Environment" /TIMEOUT=3000
!macroend
