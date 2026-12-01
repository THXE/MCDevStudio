; MCDevStudio - NSIS custom uninstall cleanup (electron-builder "nsis.include").
;
; Purpose: on uninstall, remove the Electron runtime cache directories that
; live under %APPDATA%\MCDevStudio\, so a clean uninstall leaves no garbage.
;
; NEVER touched:
;   %LOCALAPPDATA%\MCDevStudio\      user data: projects, game list, worlds,
;                                    auth credentials, templates, downloads, config
;   %APPDATA%\MinecraftPE_Netease\  NetEase Minecraft worlds
;   %APPDATA%\MCDevStudio\ Local Storage / Session Storage / Preferences /
;   Local State / Network / Extension State / blob_storage / DIPS
;
; Only the directories listed below are removed. Each one is checked for
; existence first with plain NSIS IfFileExists:
;   "IfFileExists <path> 0 +2"  ->  if it exists, fall through to the next
;                                   instruction (the RMDir); if it does not,
;                                   skip exactly that one instruction.
; Plain NSIS on purpose: LogicLib 2 (bundled with electron-builder's NSIS)
; has no ${IfExists} macro - only ${FileExists} - and an undefined ${...}
; silently expands to an empty string, which would turn the guard into an
; unconditional delete.
; NSIS RMDir never aborts the script, so a locked file cannot block uninstall.
;
; NOTE: keep this file pure ASCII. NSIS reads include files without a BOM
; using the system ANSI code page, so non-ASCII bytes may be mis-decoded.

!macro customUnInstall
  ; The uninstaller may run elevated; pin the shell context to the current
  ; user so $APPDATA always points at the profile that owns the install.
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

  ; Drop the profile folder if it is empty afterwards. RMDir without /r only
  ; removes an empty directory, so it can never take user data with it.
  IfFileExists "$APPDATA\MCDevStudio" 0 +2
    RMDir "$APPDATA\MCDevStudio"
!macroend
