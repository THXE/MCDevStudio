<#
.SYNOPSIS
  Compare two user-data snapshots produced by snapshot-userdata.ps1.

.DESCRIPTION
  Splits the snapshot into the three roots (LOCALAPPDATA\MCDevStudio,
  APPDATA\MCDevStudio, APPDATA\MinecraftPE_Netease) and reports, per root:
    * removed entries (present in A, absent in B)
    * added entries
    * modified entries (same path, different size or sha256)

  NOTE: this script is intentionally ASCII-only. Windows PowerShell 5.1 decodes
  BOM-less .ps1 files as ANSI, so non-ASCII source text would be mangled.

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File tools/build/diff-userdata.ps1 `
    -Before build/userdata-preuninstall.txt -After build/userdata-after.txt
#>
param(
  [Parameter(Mandatory = $true)][string]$BeforePath,
  [Parameter(Mandatory = $true)][string]$AfterPath
)

$ErrorActionPreference = 'Stop'

function Read-Snapshot([string]$Path) {
  $roots = New-Object 'System.Collections.Specialized.OrderedDictionary'
  $current = $null
  foreach ($line in [System.IO.File]::ReadAllLines($Path)) {
    if ($line -match '^=== (.+) ===$') {
      $current = $Matches[1]
      $roots[$current] = New-Object 'System.Collections.Hashtable'
      continue
    }
    if ($null -eq $current) { continue }
    if ($line.StartsWith('#') -or $line.Trim() -eq '') { continue }
    if ($line.StartsWith('(directory')) { continue }
    $parts = $line -split "`t"
    if ($parts.Count -ge 3) {
      $roots[$current][$parts[0]] = ($parts[1] + ' ' + $parts[2])
    }
    else {
      $roots[$current][$parts[0]] = '<dir>'
    }
  }
  # Wrap in an array so the pipeline hands the dictionary back as one object
  # instead of unrolling it into DictionaryEntry items.
  , $roots
}

$beforeMap = Read-Snapshot $BeforePath
$afterMap = Read-Snapshot $AfterPath

foreach ($root in $beforeMap.Keys) {
  Write-Output ('=== ' + $root + ' ===')
  $b = $beforeMap[$root]
  if ($afterMap.Contains($root)) { $a = $afterMap[$root] } else { $a = New-Object 'System.Collections.Hashtable' }

  $removed = @($b.Keys | Where-Object { -not $a.ContainsKey($_) } | Sort-Object)
  $added = @($a.Keys | Where-Object { -not $b.ContainsKey($_) } | Sort-Object)
  $modified = @($b.Keys | Where-Object { $a.ContainsKey($_) -and $a[$_] -ne $b[$_] } | Sort-Object)

  Write-Output ('  removed : ' + $removed.Count)
  foreach ($item in $removed) { Write-Output ('    - ' + $item) }
  Write-Output ('  added   : ' + $added.Count)
  foreach ($item in $added) { Write-Output ('    + ' + $item) }
  Write-Output ('  modified: ' + $modified.Count)
  foreach ($item in $modified) {
    Write-Output ('    ~ ' + $item + '  (' + $b[$item] + ' -> ' + $a[$item] + ')')
  }
  Write-Output ''
}
