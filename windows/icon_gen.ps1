param(
  [Parameter(Mandatory = $true)]
  [string]$OutPath
)
$ErrorActionPreference = "Stop"

Add-Type -AssemblyName System.Drawing

$size = 256
$bmp = New-Object System.Drawing.Bitmap($size, $size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
$g.Clear([System.Drawing.Color]::Transparent)

# Rounded dark slate background
$rect = New-Object System.Drawing.Rectangle(8, 8, ($size - 16), ($size - 16))
$radius = 56
$path = New-Object System.Drawing.Drawing2D.GraphicsPath
$path.AddArc($rect.X, $rect.Y, $radius, $radius, 180, 90)
$path.AddArc($rect.Right - $radius, $rect.Y, $radius, $radius, 270, 90)
$path.AddArc($rect.Right - $radius, $rect.Bottom - $radius, $radius, $radius, 0, 90)
$path.AddArc($rect.X, $rect.Bottom - $radius, $radius, $radius, 90, 90)
$path.CloseFigure()

$bgBrush = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
  (New-Object System.Drawing.Point(0, 0)),
  (New-Object System.Drawing.Point($size, $size)),
  [System.Drawing.Color]::FromArgb(255, 19, 28, 52),
  [System.Drawing.Color]::FromArgb(255, 8, 12, 24)
)
$g.FillPath($bgBrush, $path)

$borderPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(140, 129, 140, 248), 5)
$g.DrawPath($borderPen, $path)

# Triangle edges connecting 3 worker nodes (Blue/Red/Emerald) around center
$top = New-Object System.Drawing.PointF(128, 66)
$left = New-Object System.Drawing.PointF(72, 174)
$right = New-Object System.Drawing.PointF(184, 174)
$center = New-Object System.Drawing.PointF(128, 134)

$edgePen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(190, 165, 180, 252), 8)
$g.DrawLine($edgePen, $top, $left)
$g.DrawLine($edgePen, $top, $right)
$g.DrawLine($edgePen, $left, $right)

function Draw-Node($pt, [float]$r, $color) {
  $glow = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(70, $color.R, $color.G, $color.B))
  $g.FillEllipse($glow, [float]($pt.X - $r * 1.45), [float]($pt.Y - $r * 1.45), [float]($r * 2.9), [float]($r * 2.9))
  $fill = New-Object System.Drawing.SolidBrush($color)
  $g.FillEllipse($fill, [float]($pt.X - $r), [float]($pt.Y - $r), [float]($r * 2), [float]($r * 2))
  $glow.Dispose()
  $fill.Dispose()
}

Draw-Node $top 18 ([System.Drawing.Color]::FromArgb(255, 96, 165, 250))     # DeepSeek Blue
Draw-Node $left 18 ([System.Drawing.Color]::FromArgb(255, 248, 113, 113))   # Ember Red
Draw-Node $right 18 ([System.Drawing.Color]::FromArgb(255, 52, 211, 153))   # Mina Emerald
Draw-Node $center 13 ([System.Drawing.Color]::FromArgb(255, 238, 242, 255)) # Hub

$g.Dispose()
$bgBrush.Dispose()
$borderPen.Dispose()
$edgePen.Dispose()
$path.Dispose()

# Save as single-frame PNG-in-ICO (supported natively on Windows Vista+ and Inno Setup)
$pngStream = New-Object System.IO.MemoryStream
$bmp.Save($pngStream, [System.Drawing.Imaging.ImageFormat]::Png)
$pngBytes = $pngStream.ToArray()
$pngStream.Dispose()
$bmp.Dispose()

$dir = Split-Path -Parent $OutPath
if ($dir -and -not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }

$fs = [System.IO.File]::Open($OutPath, [System.IO.FileMode]::Create)
$bw = New-Object System.IO.BinaryWriter($fs)
# ICONDIR header
$bw.Write([UInt16]0)   # reserved
$bw.Write([UInt16]1)   # type = icon
$bw.Write([UInt16]1)   # image count
# ICONDIRENTRY
$bw.Write([byte]0)     # width (0 = 256)
$bw.Write([byte]0)     # height (0 = 256)
$bw.Write([byte]0)     # color count
$bw.Write([byte]0)     # reserved
$bw.Write([UInt16]1)   # planes
$bw.Write([UInt16]32)  # bpp
$bw.Write([UInt32]$pngBytes.Length)
$bw.Write([UInt32]22)  # offset
# PNG payload
$bw.Write($pngBytes)
$bw.Close()
$fs.Close()

Write-Host "Generated icon: $OutPath ($($pngBytes.Length) bytes PNG-in-ICO)"
