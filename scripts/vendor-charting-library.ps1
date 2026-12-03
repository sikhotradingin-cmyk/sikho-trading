<#
.SYNOPSIS
  Copies the private TradingView Advanced Charts build into the Android assets tree.

.DESCRIPTION
  The library is licensed material and is deliberately NOT committed to this repository
  (see the `charting_library/` entry in .gitignore). Every machine or CI job that builds the app
  must obtain it separately and run this script.

  Only the files the runtime actually needs are copied:
    - charting_library/charting_library.js               (loader)
    - charting_library/sameorigin.html                   (iframe host the loader creates)
    - charting_library/bundles/runtime.*.js              (webpack runtime)
    - charting_library/bundles/library.*.js              (main bundle)
    - charting_library/bundles/<n>.<hash>.{js,css}       (lazy chunks)
    - charting_library/bundles/9854.*.css, 9582.*.js     (core style/util chunks)
    - charting_library/bundles/en.*.js                   (English locale chunks)
    - charting_library/bundles/*.svg|*.png|*.cur|*.woff2 (icons, cursors, font)

  Excluded: every non-English locale (`ar.*`, `de.*`, `zh_TW.*`, ...). Those are ~15.7 MB of the
  26.97 MB bundle and none of them can be reached because the widget is pinned to `locale: 'en'`.
  Dropping them is a size-only change: no library source file is modified, so it stays within the
  "bundle the necessary files" permission. If a future build needs another locale, run this script
  with -KeepAllLocales.

.PARAMETER SourcePath
  Path to the cloned `tradingview/charting_library` repository (the folder containing
  `charting_library/`). Defaults to C:\Users\9823a\tv_charting_library.

.PARAMETER KeepAllLocales
  Copy every locale bundle (26.97 MB) instead of English only (~9.86 MB).

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts/vendor-charting-library.ps1
#>
[CmdletBinding()]
param(
  [string]$SourcePath = 'C:\Users\9823a\tv_charting_library',
  [switch]$KeepAllLocales
)

$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent $PSScriptRoot
$srcLib = Join-Path $SourcePath 'charting_library'
$destLib = Join-Path $repoRoot 'packages/mobile/android/app/src/main/assets/www/charting_library'

if (-not (Test-Path (Join-Path $srcLib 'charting_library.js'))) {
  Write-Error @"
Charting library not found at: $srcLib

Expected a clone of the private repo:
  git clone https://github.com/tradingview/charting_library C:\Users\9823a\tv_charting_library

The library is licensed material and is intentionally not part of this repository.
"@
  exit 1
}

$version = (Get-Content (Join-Path $SourcePath 'package.json') -Raw | ConvertFrom-Json).version
Write-Host "Vendoring Advanced Charts v$version"
Write-Host "  from: $srcLib"
Write-Host "  to:   $destLib"

if (Test-Path $destLib) { Remove-Item $destLib -Recurse -Force }
New-Item -ItemType Directory -Force -Path (Join-Path $destLib 'bundles') | Out-Null

# --- top-level loader files ---------------------------------------------------------------
foreach ($name in @('charting_library.js', 'sameorigin.html')) {
  $from = Join-Path $srcLib $name
  if (-not (Test-Path $from)) { Write-Error "Missing required file: $from"; exit 1 }
  Copy-Item $from (Join-Path $destLib $name)
  Write-Host "  + $name"
}

# --- bundles: keep core + en, drop other locales ------------------------------------------
$localePattern = '^[a-zA-Z]{2,5}(_[A-Z]{2,4})?\.'
$copied = 0
$bytes = 0

Get-ChildItem (Join-Path $srcLib 'bundles') -File | ForEach-Object {
  $file = $_
  $isLocale = $file.Name -match $localePattern
  $isEnglish = $file.Name -match '^en\.'

  if ($isLocale -and -not $isEnglish -and -not $KeepAllLocales) { return }

  Copy-Item $file.FullName (Join-Path $destLib "bundles/$($file.Name)")
  $script:copied++
  $script:bytes += $file.Length
}

$sizeMb = [math]::Round($bytes / 1MB, 2)
Write-Host "  + $copied bundle files ($sizeMb MB)"
if (-not $KeepAllLocales) {
  Write-Host "  - excluded non-English locale bundles (~15.7 MB)"
}

# --- verification -------------------------------------------------------------------------
$required = @(
  'charting_library.js',
  'sameorigin.html'
)
foreach ($r in $required) {
  if (-not (Test-Path (Join-Path $destLib $r))) { Write-Error "Post-copy check failed: $r"; exit 1 }
}
foreach ($pattern in @('bundles/runtime.*.js', 'bundles/library.*.js', 'bundles/en.*.js', 'bundles/*.css')) {
  if (-not (Get-ChildItem (Join-Path $destLib $pattern) -ErrorAction SilentlyContinue)) {
    Write-Error "Post-copy check failed: no file matched $pattern"
    exit 1
  }
}

$totalMb = [math]::Round(((Get-ChildItem $destLib -Recurse -File | Measure-Object Length -Sum).Sum) / 1MB, 2)
Write-Host ""
Write-Host "Done. Vendored size: $totalMb MB"
Write-Host "This directory is gitignored and must never be committed."
