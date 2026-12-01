<#
.SYNOPSIS
  Snapshot MCDevStudio user-data directories (path + size + SHA256) for before/after diffing.

.DESCRIPTION
  Covers three roots:
    %LOCALAPPDATA%\MCDevStudio\      projects / game list / worlds / auth / templates / downloads / config
    %APPDATA%\MCDevStudio\           Electron runtime dir (caches + Local Storage and other user data)
    %APPDATA%\MinecraftPE_Netease\   NetEase Minecraft worlds

  NOTE: this script is intentionally ASCII-only. Windows PowerShell 5.1 decodes
  BOM-less .ps1 files as ANSI, so non-ASCII source text would be mangled.
  The snapshot file itself is written as UTF-8.

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File tools/build/snapshot-userdata.ps1 -OutFile build/userdata-before.txt
#>
param(
  [Parameter(Mandatory = $true)]
  [string]$OutFile
)

$ErrorActionPreference = 'Stop'

$roots = @(
  @{ Label = 'LOCALAPPDATA\MCDevStudio';    Path = (Join-Path $env:LOCALAPPDATA 'MCDevStudio') },
  @{ Label = 'APPDATA\MCDevStudio';         Path = (Join-Path $env:APPDATA 'MCDevStudio') },
  @{ Label = 'APPDATA\MinecraftPE_Netease'; Path = (Join-Path $env:APPDATA 'MinecraftPE_Netease') }
)

$lines = New-Object System.Collections.Generic.List[string]
$lines.Add('# MCDevStudio user data snapshot  ' + (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'))
$lines.Add('# columns: <relative path> <bytes> <sha256>')

foreach ($root in $roots) {
  $lines.Add('')
  $lines.Add('=== ' + $root.Label + ' ===')
  if (-not (Test-Path -LiteralPath $root.Path)) {
    $lines.Add('(directory does not exist)')
    continue
  }
  $files = Get-ChildItem -LiteralPath $root.Path -Recurse -Force -File | Sort-Object FullName
  foreach ($file in $files) {
    $relative = $file.FullName.Substring($root.Path.Length).TrimStart('\')
    $hash = (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash
    $lines.Add($relative + "`t" + $file.Length + "`t" + $hash)
  }
  $dirs = Get-ChildItem -LiteralPath $root.Path -Recurse -Force -Directory | Sort-Object FullName
  foreach ($dir in $dirs) {
    $relative = $dir.FullName.Substring($root.Path.Length).TrimStart('\')
    $lines.Add('[DIR] ' + $relative)
  }
}

$parent = Split-Path -Parent $OutFile
if ($parent -and -not (Test-Path -LiteralPath $parent)) {
  New-Item -ItemType Directory -Path $parent -Force | Out-Null
}
[System.IO.File]::WriteAllLines((Resolve-Path -LiteralPath $parent).Path + '\' + (Split-Path -Leaf $OutFile), $lines, (New-Object System.Text.UTF8Encoding($false)))
Write-Output ('snapshot written: ' + $OutFile + ' (' + $lines.Count + ' lines)')
