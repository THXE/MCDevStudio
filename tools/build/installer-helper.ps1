# MCDevStudio —— 安装器调用的 skill 安装脚本。
#
# 为什么是独立脚本而不是把逻辑写进 NSIS：
#   1. NSIS 里写 JSON/文本替换、超时控制、递归复制非常难维护；
#   2. 独立脚本可以在**不跑安装器**的情况下单独验收（本机已按此验收过两条路径）；
#   3. 安装器、以后可能的设置页、以及手动补救都能复用同一份实现。
#
# 两条路径（对应 docs/AI-Skill.md 四、1）：
#   在线：npx skills add <repo> --skill <name> -g -a <agents> --yes（总超时 120s）
#   离线：把 resources\skills\<name> 复制到 %USERPROFILE%\.agents\skills\<name>，
#         并把正文里的 {{MCDVE}} 占位符替换成 mcdve 或 CLI 绝对路径
#
# 铁律：**本脚本失败绝不能让软件安装失败**。所有错误都只写日志并以 0 退出，
# 由安装器的完成提示告诉用户实际情况。唯一的例外是参数缺失（调用方写错）。
#
# 保持 ASCII 安全：本文件只用 ASCII 标点书写路径/参数逻辑，中文只出现在注释与
# 输出文本里；PowerShell 读 UTF-8 文件（含中文）必须显式指定编码，见 Read-Utf8。

param(
    [string]$Mode = 'auto',            # auto | offline | npx | off
    [string]$Agents = '',              # 逗号分隔：pi,codex,claude-code,zcode,universal
    [string]$AddPath = 'auto',         # auto | yes | no
    [string]$SourceDir = '',           # <安装目录>\resources\skills\mcne-modsdk-test
    [string]$McdevePath = '',          # <安装目录>\resources\bin\mcdve.exe
    [string]$NpxPackage = 'THXE/MCDevStudio',
    [string]$SkillName = 'mcne-modsdk-test',
    [int]$OnlineTimeoutSec = 120,
    [string]$LogPath = '',
    [switch]$AddPathToUserEnv,         # 安装时把 CLI 目录写进用户 PATH（customInstall 调用）
    [switch]$RemovePathFromUserEnv,    # 卸载时清理 PATH（customUnInstall 调用）
    [switch]$DryRun                    # 只演练，不落盘（本机验收用）
)

$ErrorActionPreference = 'Continue'

if (-not $LogPath -or $LogPath.Trim() -eq '') {
    $LogPath = Join-Path $env:TEMP 'mcdevstudio-skill-install.log'
}

function Write-Log {
    param([string]$Message)
    $stamp = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss')
    $line = "[$stamp] $Message"
    Write-Host $line
    try { Add-Content -LiteralPath $LogPath -Value $line -Encoding UTF8 } catch { }
}

function Read-Utf8 {
    param([string]$Path)
    return [System.IO.File]::ReadAllText($Path, [System.Text.Encoding]::UTF8)
}

function Write-Utf8NoBom {
    param([string]$Path, [string]$Text)
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($Path, $Text, $utf8NoBom)
}

function Get-SkillVersion {
    param([string]$SkillDir)
    $md = Join-Path $SkillDir 'SKILL.md'
    if (-not (Test-Path -LiteralPath $md)) { return '' }
    foreach ($line in (Read-Utf8 $md).Split("`n")) {
        if ($line -match '^\s*version:\s*(.+?)\s*$') { return $matches[1].Trim('"', "'", "`r") }
    }
    return ''
}

# ───────────────────────── 用户 PATH：写入 / 清理 ─────────────────────────
#
# 为什么 PATH 也放在这个脚本里（而不是 NSIS 字符串处理）：
#   NSIS 没有内建子串查找/替换，写「判断是否已包含」「删除其中一段」都要手搓
#   字符串循环，容易误删用户条目。PowerShell 里按 ';' 分段比较是十几行、可读、
#   而且**加与删用同一套口径**（对称性比什么都重要）。
function Get-UserPathValue {
    return [Environment]::GetEnvironmentVariable('Path', 'User')
}

function Set-UserPathValue {
    param([string]$Value)
    [Environment]::SetEnvironmentVariable('Path', $Value, 'User')
}

function Split-PathList {
    param([string]$Value)
    if (-not $Value) { return @() }
    return @($Value.Split(';') | ForEach-Object { $_.Trim() } | Where-Object { $_ -ne '' })
}

function Test-SamePathSegment {
    param([string]$Left, [string]$Right)
    return [string]::Equals($Left.TrimEnd('\'), $Right.TrimEnd('\'), [System.StringComparison]::OrdinalIgnoreCase)
}

if ($AddPathToUserEnv) {
    if (-not $McdevePath -or $McdevePath.Trim() -eq '') {
        Write-Log 'PATH add skipped: no -McdevePath given'
        exit 0
    }
    $segment = Split-Path -Parent $McdevePath
    $current = Get-UserPathValue
    $segments = Split-PathList $current

    $exists = $false
    foreach ($item in $segments) { if (Test-SamePathSegment $item $segment) { $exists = $true } }
    if ($exists) {
        Write-Log "PATH add: already present ($segment)"
        exit 0
    }

    $updated = (@($segments) + $segment) -join ';'
    Set-UserPathValue $updated
    Write-Log "PATH add: appended $segment (entries: $($segments.Count) -> $($segments.Count + 1))"
    exit 0
}

if ($RemovePathFromUserEnv) {
    if (-not $McdevePath -or $McdevePath.Trim() -eq '') {
        Write-Log 'PATH cleanup skipped: no -McdevePath given'
        exit 0
    }
    $segment = Split-Path -Parent $McdevePath
    $current = Get-UserPathValue
    if (-not $current) {
        Write-Log 'PATH cleanup: user Path is empty, nothing to do'
        exit 0
    }

    $segments = Split-PathList $current
    $kept = @($segments | Where-Object { -not (Test-SamePathSegment $_ $segment) })
    if ($kept.Count -eq $segments.Count) {
        Write-Log "PATH cleanup: entry not found, left untouched ($segment)"
        exit 0
    }
    Set-UserPathValue ($kept -join ';')
    Write-Log "PATH cleanup: removed $($segments.Count - $kept.Count) entry/entries ($segment)"
    exit 0
}

Write-Log "===== skill install start (mode=$Mode, agents=$Agents, addPath=$AddPath) ====="

if ($Mode -eq 'off') {
    Write-Log 'RESULT=skipped reason=mode-off'
    exit 0
}

if (-not $SourceDir -or -not (Test-Path -LiteralPath $SourceDir)) {
    Write-Log "RESULT=failed reason=source-missing path=$SourceDir"
    exit 0
}
if (-not $McdevePath -or -not (Test-Path -LiteralPath $McdevePath)) {
    Write-Log "warn: mcdve.exe not found at '$McdevePath' (placeholder will fall back to bare command)"
    $McdevePath = ''
}

# 最终写进 skill 正文里的 CLI 调用形式
function Resolve-CliCommand {
    if ($AddPath -eq 'yes') { return 'mcdve' }
    if ($AddPath -eq 'no') { if ($McdevePath) { return '"' + $McdevePath + '"' } else { return 'mcdve' } }
    # auto：PATH 里能找到就用裸命令，否则写绝对路径（带引号，路径可能含空格）
    $found = $null
    try { $found = Get-Command mcdve.exe -ErrorAction SilentlyContinue } catch { }
    if ($found) { return 'mcdve' }
    if ($McdevePath) { return '"' + $McdevePath + '"' }
    return 'mcdve'
}

function Split-Agents {
    if (-not $Agents) { return @() }
    return $Agents.Split(',') | ForEach-Object { $_.Trim() } | Where-Object { $_ -ne '' }
}

# 各 agent 的**全局** skill 目录（与 skills@1.10.1 的 agents 表一致，只列本工具暴露的 5 个）
function Get-SkillTargetDirs {
    param([string[]]$AgentList)
    $map = @{
        'claude-code' = (Join-Path $env:USERPROFILE '.claude\skills')
        'zcode'       = (Join-Path $env:USERPROFILE '.zcode\skills')
        'cursor'      = (Join-Path $env:USERPROFILE '.cursor\skills')
    }
    $dirs = @()
    foreach ($agent in $AgentList) {
        if ($agent -and $map.ContainsKey($agent)) { $dirs += $map[$agent] }
        else { $dirs += (Join-Path $env:USERPROFILE '.agents\skills') }
    }
    if ($dirs.Count -eq 0) { $dirs += (Join-Path $env:USERPROFILE '.agents\skills') }
    return @($dirs | Select-Object -Unique)
}

# 判断「某个目录里是否已经有一份这个 skill」，值用于比较是否发生了变化。
# 用 (大小|最后写入时间) 而不是只看存在性：否则上一次离线安装会被误判成
# 「在线安装成功」（skills CLI 的退出码在本机 PS 5.1 上取不到，只能看效果）。
function Get-SkillFingerprint {
    param([string]$Dir)
    $md = Join-Path (Join-Path $Dir $SkillName) 'SKILL.md'
    if (-not (Test-Path -LiteralPath $md)) { return '' }
    try {
        $item = Get-Item -LiteralPath $md
        return "$($item.Length)|$($item.LastWriteTimeUtc.Ticks)"
    } catch { return '' }
}

# ───────────────────────── 在线：npx skills ─────────────────────────
#
# 注意两处 Windows 现实（本机实测）：
#   1. `npx` 只以 npx.cmd 形式存在，ProcessStartInfo.ArgumentList 在
#      Windows PowerShell 5.1（.NET Framework）上**不存在**——所以用
#      Start-Process + 参数数组，让 PowerShell 负责加引号，绝不手拼字符串。
#   2. 重定向输出要求 UseShellExecute=false，而 .cmd 无法被 CreateProcess
#      直接执行；实测 `Start-Process npx.cmd -NoNewWindow -RedirectStandardOutput`
#      可用（PowerShell 会用 cmd 转发），无需自己套 cmd /c。
function Try-Online {
    $npx = $null
    try { $npx = Get-Command npx.cmd -ErrorAction SilentlyContinue } catch { }
    if (-not $npx) { try { $npx = Get-Command npx -ErrorAction SilentlyContinue } catch { } }
    if (-not $npx) {
        Write-Log 'online: npx not found'
        return $false
    }

    $agentList = (Split-Agents)
    $arguments = @('-y', 'skills@latest', 'add', $NpxPackage, '--skill', $SkillName, '-g', '--yes')
    # 每个 agent 一个 -a：实测 `-a pi,claude-code` 与 `-a "pi claude-code"` 都会被
    # 判成 SKILLS_INVALID_AGENTS，只有重复传 -a 才对（skills@1.10.1 实测）。
    foreach ($agent in $agentList) { $arguments += @('-a', $agent) }

    Write-Log ("online: " + $npx.Source + ' ' + ($arguments -join ' '))
    if ($DryRun) {
        Write-Log 'online: dry-run, not executed'
        return $false
    }

    $targetDirs = Get-SkillTargetDirs $agentList
    $beforeState = @{}
    foreach ($dir in $targetDirs) { $beforeState[$dir] = (Get-SkillFingerprint $dir) }

    $outFile = [System.IO.Path]::Combine($env:TEMP, 'mcdevstudio-npx-out.txt')
    $errFile = [System.IO.Path]::Combine($env:TEMP, 'mcdevstudio-npx-err.txt')
    Remove-Item -LiteralPath $outFile, $errFile -ErrorAction SilentlyContinue

    try {
        $proc = Start-Process -FilePath $npx.Source -ArgumentList $arguments `
            -NoNewWindow -PassThru `
            -RedirectStandardOutput $outFile -RedirectStandardError $errFile `
            -ErrorAction Stop
    }
    catch {
        Write-Log ("online: spawn failed " + $_.Exception.Message)
        return $false
    }

    $exited = $false
    try { $exited = $proc.WaitForExit($OnlineTimeoutSec * 1000) } catch { }
    if (-not $exited) {
        try { $proc.Kill() } catch { }
        Write-Log "online: timed out after $OnlineTimeoutSec s"
        return $false
    }

    foreach ($file in @($outFile, $errFile)) {
        if (Test-Path -LiteralPath $file) {
            foreach ($line in (Read-Utf8 $file).Split("`n")) {
                if ($line.Trim() -ne '') { Write-Log ('  npx| ' + $line.TrimEnd()) }
            }
        }
    }

    # 成功判据：目标目录里的 SKILL.md 指纹发生了变化（新增或改写）。
    foreach ($dir in $targetDirs) {
        $now = Get-SkillFingerprint $dir
        $before = $beforeState[$dir]
        if ($now -and $now -ne $before) {
            Write-Log ("online: success, skill landed in $dir")
            # GitHub 上的源文件是 {{MCDVE}}，npx 不会替换 → 这里补一次
            $null = Repair-Placeholders -Dirs $targetDirs -CliCommand (Resolve-CliCommand)
            return (Join-Path $dir $SkillName)
        }
    }
    Write-Log 'online: failed (skill did not land in any target directory)'
    return $false
}

# 把某个已安装目录里所有 .md 的 {{MCDVE}} 替换成实际命令。
#
# **在线安装也必须走这一步**：GitHub 上的源文件是未替换的 {{MCDVE}}（单一事实来源），
# npx 只会原样落盘。不补这一步，在线装到的 skill 里命令就是 `{{MCDVE}} --version`，
# 对 AI 完全不可执行（实测才发现：在线路径原先漏了替换）。
function Repair-Placeholders {
    param([string[]]$Dirs, [string]$CliCommand)
    $total = 0
    foreach ($dir in $Dirs) {
        $skillDir = Join-Path $dir $SkillName
        if (-not (Test-Path -LiteralPath $skillDir)) { continue }
        foreach ($file in (Get-ChildItem -LiteralPath $skillDir -Recurse -File | Where-Object { $_.Extension -eq '.md' })) {
            $text = Read-Utf8 $file.FullName
            if ($text.Contains('{{MCDVE}}')) {
                Write-Utf8NoBom $file.FullName ($text.Replace('{{MCDVE}}', $CliCommand))
                $total++
            }
        }
    }
    if ($total -gt 0) { Write-Log "placeholders: repaired $total file(s) -> $CliCommand" } else { Write-Log 'placeholders: nothing to repair' }
    return $total
}

# ───────────────────────── 离线：复制 + 占位符替换 ─────────────────────────
function Install-Offline {
    $cli = Resolve-CliCommand
    $script:ResolvedCli = $cli
    $targetRoot = Join-Path (Join-Path $env:USERPROFILE '.agents') 'skills'
    $target = Join-Path $targetRoot $SkillName

    Write-Log "offline: source=$SourceDir target=$target cli=$cli"

    if ($DryRun) {
        Write-Log 'offline: dry-run, nothing written'
        return $target
    }

    if (Test-Path -LiteralPath $target) {
        # 已经装过：内容不同才备份，避免每次安装都堆 .bak
        $version = Get-SkillVersion $target
        $stamp = (Get-Date).ToString('yyyyMMdd-HHmmss')
        $backup = "$target.bak-$stamp"
        try {
            Copy-Item -LiteralPath $target -Destination $backup -Recurse -Force
            Write-Log "offline: existing install (version=$version) backed up to $backup"
        }
        catch {
            Write-Log ("offline: backup failed, aborting to avoid overwrite: " + $_.Exception.Message)
            throw
        }
        Remove-Item -LiteralPath $target -Recurse -Force
    }

    New-Item -ItemType Directory -Path $targetRoot -Force | Out-Null
    Copy-Item -LiteralPath $SourceDir -Destination $target -Recurse -Force

    # 占位符替换：只处理 .md（skill 正文），其它文件原样保留
    $replaced = Repair-Placeholders -Dirs @($targetRoot) -CliCommand $cli
    Write-Log "offline: placeholder replaced in $replaced file(s)"

    # 安装标记：方便 doctor/排查看到来源与 CLI 指代方式（不是 skill 规范的字段）
    $marker = [ordered]@{
        version = (Get-SkillVersion $target)
        installedAt = (Get-Date).ToString('o')
        source = 'offline'
        cli = $cli
        agentsRequested = $Agents
    } | ConvertTo-Json -Depth 4
    Write-Utf8NoBom (Join-Path $target '.mcdve-skill.json') $marker

    return $target
}

# ───────────────────────── 主流程 ─────────────────────────
$result = 'skipped'
$target = ''

if ($Mode -eq 'npx' -or $Mode -eq 'auto') {
    $onlineTarget = Try-Online
    if ($onlineTarget) {
        $result = 'online'
        $target = $onlineTarget
    } elseif ($Mode -eq 'npx') {
        Write-Log 'RESULT=failed reason=online-failed (mode=npx, 不回退离线)'
        exit 0
    }
}

if ($result -ne 'online') {
    try {
        $target = Install-Offline
        $result = 'offline'
    }
    catch {
        Write-Log ("offline: failed " + $_.Exception.Message)
        $result = 'failed'
    }
}

# 离线只写通用目录：被勾选但没覆盖面必须说清楚（Claude Code / ZCode 有自己的目录）
$requested = Split-Agents
if ($result -eq 'offline') {
    $uncovered = @()
    foreach ($agent in $requested) {
        if ($agent -eq 'claude-code' -or $agent -eq 'zcode' -or $agent -eq 'cursor') { $uncovered += $agent }
    }
    if ($uncovered.Count -gt 0) {
        $verbs = 'Claude Code → %USERPROFILE%\.claude\skills\ ; ZCode → %USERPROFILE%\.zcode\skills\ ; Cursor → %USERPROFILE%\.cursor\skills\'
        Write-Log ("warn: 离线安装只写入 %USERPROFILE%\.agents\skills，以下目标需手动复制：" + ($uncovered -join ', ') + " (" + $verbs + ")")
    }
}

$version = ''
if ($target) { $version = Get-SkillVersion $target }

Write-Log "RESULT=$result OVERALL_VERSION=$version TARGET=$target CLI=$script:ResolvedCli"

# 给安装器读的结果摘要：纯 ASCII 单行，NSIS 用 FileRead 直接取
$summary = "RESULT=$result;VERSION=$version;AGENTS=$Agents;ADDPATH=$AddPath"
try {
    $summaryPath = [System.IO.Path]::Combine($env:TEMP, 'mcdevstudio-skill-result.txt')
    [System.IO.File]::WriteAllText($summaryPath, $summary, (New-Object System.Text.ASCIIEncoding))
} catch { }
exit 0
