<#
.SYNOPSIS
  Generates the Google Play store graphics that can be derived from existing app branding.

.DESCRIPTION
  Produces two files in docs/play-store/:

    icon-512.png         512x512  high-resolution app icon (Play Console requirement)
    feature-graphic.png  1024x500 feature graphic (Play Console requirement)

  Both are composed from the same source artwork the app already ships: the adaptive-icon
  foreground layer (mipmap-xxxhdpi/ic_launcher_foreground.png) over the #02070E icon background
  declared in res/values/colors.xml as `sikho_icon_bg`.

  Nothing is invented: no stock photography, no generated logos, no third-party marks. If the
  source art is missing the script fails loudly rather than emitting a placeholder.

  Screen captures (phone screenshots) are NOT generated here — Play requires real in-app frames
  with the disclosure visible, so they must be captured on a device/emulator.

.PARAMETER OutDir
  Output directory. Defaults to docs/play-store.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts/generate-play-assets.ps1
#>
[CmdletBinding()]
param(
  [string]$OutDir = "docs/play-store"
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

$repoRoot = Split-Path -Parent $PSScriptRoot
$resDir = Join-Path $repoRoot 'packages/mobile/android/app/src/main/res'
$foregroundCandidates = @(
  Join-Path $resDir 'drawable-xxxhdpi/ic_launcher_foreground.png'
  Join-Path $resDir 'mipmap-xxxhdpi/ic_launcher_foreground.png'
  Join-Path $resDir 'mipmap-xxhdpi/ic_launcher_foreground.png'
)
$foreground = $foregroundCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1

if (-not $foreground) {
  throw "Adaptive icon foreground layer not found. Looked in:`n  $($foregroundCandidates -join "`n  ")"
}

$outPath = Join-Path $repoRoot $OutDir
New-Item -ItemType Directory -Force -Path $outPath | Out-Null

# Brand colours mirrored from res/values/colors.xml
$bgHex = '#02070E'
$accentHex = '#38BDF8'

function New-BrandCanvas {
  param([int]$Width, [int]$Height)

  $bmp = New-Object System.Drawing.Bitmap($Width, $Height)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = 'HighQuality'
  $g.InterpolationMode = 'HighQualityBicubic'
  $g.PixelOffsetMode = 'HighQuality'
  $g.CompositingQuality = 'HighQuality'
  $g.Clear([System.Drawing.ColorTranslator]::FromHtml($bgHex))
  return @{ Bitmap = $bmp; Graphics = $g }
}

function Add-Vignette {
  param($Graphics, [int]$Width, [int]$Height)

  # Diagonal accent wash so the artwork does not read as a flat black rectangle.
  $accent = [System.Drawing.ColorTranslator]::FromHtml($accentHex)
  $rect = New-Object System.Drawing.Rectangle(0, 0, $Width, $Height)
  $brush = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
    $rect,
    [System.Drawing.Color]::FromArgb(58, $accent.R, $accent.G, $accent.B),
    [System.Drawing.Color]::FromArgb(0, 2, 7, 14),
    [System.Drawing.Drawing2D.LinearGradientMode]::ForwardDiagonal
  )
  $Graphics.FillRectangle($brush, $rect)

  # Subtle deepen toward the bottom-right so the mark stays the brightest element.
  $shade = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
    $rect,
    [System.Drawing.Color]::FromArgb(0, 2, 7, 14),
    [System.Drawing.Color]::FromArgb(120, 2, 7, 14),
    [System.Drawing.Drawing2D.LinearGradientMode]::BackwardDiagonal
  )
  $Graphics.FillRectangle($shade, $rect)
  $shade.Dispose()
  $brush.Dispose()
}

function Save-Bitmap {
  param($Bitmap, [string]$Path)
  $Bitmap.Save($Path, [System.Drawing.Imaging.ImageFormat]::Png)
  $size = (Get-Item $Path).Length
  Write-Host ("  wrote {0}  ({1}x{2}, {3:N1} KB)" -f (Split-Path -Leaf $Path), $Bitmap.Width, $Bitmap.Height, ($size / 1KB))
}

# ---------------------------------------------------------------------------------------------
# 1. 512x512 app icon
# ---------------------------------------------------------------------------------------------
Write-Host "Generating Play Console icon..."
$iconSize = 512
$icon = New-BrandCanvas -Width $iconSize -Height $iconSize
Add-Vignette -Graphics $icon.Graphics -Width $iconSize -Height $iconSize

# Adaptive-icon foregrounds are drawn with a 66% safe zone; reuse that ratio so the mark matches
# what users already see on their launcher.
$markSize = [int]($iconSize * 0.66)
$markOffset = [int](($iconSize - $markSize) / 2)
$mark = [System.Drawing.Image]::FromFile($foreground)
$icon.Graphics.DrawImage($mark, $markOffset, $markOffset, $markSize, $markSize)
$mark.Dispose()

Save-Bitmap -Bitmap $icon.Bitmap -Path (Join-Path $outPath 'icon-512.png')
$icon.Graphics.Dispose()
$icon.Bitmap.Dispose()

# ---------------------------------------------------------------------------------------------
# 2. 1024x500 feature graphic
# ---------------------------------------------------------------------------------------------
Write-Host "Generating Play Console feature graphic..."
$fgW = 1024
$fgH = 500
$feature = New-BrandCanvas -Width $fgW -Height $fgH
$g = $feature.Graphics
Add-Vignette -Graphics $g -Width $fgW -Height $fgH

# Left: the app mark on a rounded plate.
$plate = 300
$plateX = 90
$plateY = [int](($fgH - $plate) / 2)
$plateBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(24, 255, 255, 255))
$rounded = New-Object System.Drawing.Drawing2D.GraphicsPath
$radius = 64
$rounded.AddArc($plateX, $plateY, $radius, $radius, 180, 90)
$rounded.AddArc($plateX + $plate - $radius, $plateY, $radius, $radius, 270, 90)
$rounded.AddArc($plateX + $plate - $radius, $plateY + $plate - $radius, $radius, $radius, 0, 90)
$rounded.AddArc($plateX, $plateY + $plate - $radius, $radius, $radius, 90, 90)
$rounded.CloseFigure()
$g.FillPath($plateBrush, $rounded)
$g.DrawPath((New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(60, 56, 189, 248), 3)), $rounded)

$mark = [System.Drawing.Image]::FromFile($foreground)
$inner = [int]($plate * 0.66)
$g.DrawImage($mark, $plateX + [int](($plate - $inner) / 2), $plateY + [int](($plate - $inner) / 2), $inner, $inner)
$mark.Dispose()

# Right: wordmark + tagline. Uses a family that ships with Windows so the script is reproducible.
$titleFont = New-Object System.Drawing.Font('Segoe UI', 62, [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
$taglineFont = New-Object System.Drawing.Font('Segoe UI', 28, [System.Drawing.FontStyle]::Regular, [System.Drawing.GraphicsUnit]::Pixel)
$smallFont = New-Object System.Drawing.Font('Segoe UI', 22, [System.Drawing.FontStyle]::Regular, [System.Drawing.GraphicsUnit]::Pixel)

$white = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::White)
$accent = New-Object System.Drawing.SolidBrush([System.Drawing.ColorTranslator]::FromHtml($accentHex))
$muted = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(190, 226, 232, 240))

$textX = $plateX + $plate + 60
$g.DrawString('Sikho Trading', $titleFont, $white, $textX, 140)
$g.DrawString('Practice the Indian markets', $taglineFont, $accent, $textX, 230)
$g.DrawString('Virtual money  •  Simulated prices  •  No real trades', $smallFont, $muted, $textX, 285)

Save-Bitmap -Bitmap $feature.Bitmap -Path (Join-Path $outPath 'feature-graphic.png')

foreach ($b in @($white, $accent, $muted, $plateBrush)) { $b.Dispose() }
$titleFont.Dispose(); $taglineFont.Dispose(); $smallFont.Dispose()
$rounded.Dispose()
$g.Dispose()
$feature.Bitmap.Dispose()

Write-Host ""
Write-Host "Done. Play Console upload requirements:"
Write-Host "  icon-512.png         512x512  32-bit PNG, no alpha"
Write-Host "  feature-graphic.png  1024x500 24-bit PNG, no alpha, no device frames"
Write-Host ""
Write-Host "Still required and NOT generated here (must be captured on a device):"
Write-Host "  - 2-8 phone screenshots (min 1080px on the short edge) showing the disclaimer"
Write-Host "  - 7-inch and 10-inch tablet screenshots if tablet support is declared"
