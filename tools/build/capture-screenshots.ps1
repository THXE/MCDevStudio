# README screenshot capture (batch).
#
# All shots use ONE theme (light) and ONE fictional dataset
# (tools/prep/prep-readme-data.js), so no real project name, save name
# or install path from this machine can leak into a public screenshot.
#
# NOTE: this file is deliberately ASCII-only. Windows PowerShell 5.1 reads
# a BOM-less UTF-8 file as the system ANSI code page, which corrupts
# non-ASCII literals and breaks parsing. Keep it that way.
#
# Usage (from repo root):
#   powershell -ExecutionPolicy Bypass -File tools\build\capture-screenshots.ps1
#
# Output: build\shots\*.png, then copied into assets\screenshots\.

$ErrorActionPreference = 'Continue'

$root = Resolve-Path (Join-Path $PSScriptRoot '..\..')
$node = 'D:\Program Files\nodejs\node.exe'
$electron = Join-Path $root 'node_modules\electron\cli.js'
$shots = Join-Path $root 'build\shots'
$outDir = Join-Path $root 'assets\screenshots'

if (-not (Test-Path $node)) { $node = 'node' }

# shot target -> output file name
$targets = @(
  @{ shot = 'home';             file = 'home.png' },
  @{ shot = 'dev';              file = 'dev.png' },
  @{ shot = 'templates';        file = 'templates.png' },
  @{ shot = 'game';             file = 'game.png' },
  @{ shot = 'settings';         file = 'settings.png' },
  @{ shot = 'settings-about';   file = 'settings-about.png' },
  @{ shot = 'modal-newproject'; file = 'modal-newproject.png' },
  @{ shot = 'modal-test';       file = 'modal-test.png' },
  @{ shot = 'log';              file = 'log.png'; prep = 'prep-readme-log.js' }
)

New-Item -ItemType Directory -Force -Path $shots, $outDir | Out-Null

foreach ($t in $targets) {
  $prep = if ($t.prep) { $t.prep } else { 'prep-readme-data.js' }
  Write-Host ("=== {0} (prep={1})" -f $t.shot, $prep)
  Push-Location $root
  & $node $electron . "--shot=$($t.shot)" "--prep=$prep" 2>&1 |
    Select-String -Pattern 'PREP_RESULT|SHOT_SAVED|SHOT_FAIL|PREP_FAIL' |
    ForEach-Object { Write-Host ("    " + $_.Line) }
  Pop-Location
}

Write-Host '=== copy into assets\screenshots'
foreach ($t in $targets) {
  $src = Join-Path $shots $t.file
  if (Test-Path $src) {
    Copy-Item $src (Join-Path $outDir $t.file) -Force
    $size = [math]::Round((Get-Item $src).Length / 1KB, 1)
    Write-Host ("    {0,-24} {1} KB" -f $t.file, $size)
  } else {
    Write-Host ("    {0,-24} MISSING" -f $t.file)
  }
}
