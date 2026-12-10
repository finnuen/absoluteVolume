# Renders src/icons/*.png from one vector-ish drawing, so the four sizes always
# come from the same shape. Run it after changing the icon:
#
#   powershell -ExecutionPolicy Bypass -File tools\make-icons.ps1
#
# The 512px canvas is drawn once and every size is a high-quality downscale of
# it; drawing each size separately makes the 16px one lopsided.

param([string]$OutDir = (Join-Path $PSScriptRoot '..\src\icons'))

Add-Type -AssemblyName System.Drawing

function New-RoundedPath([single]$x, [single]$y, [single]$w, [single]$h, [single]$r) {
    $path = New-Object System.Drawing.Drawing2D.GraphicsPath
    $d = $r * 2
    $path.AddArc($x, $y, $d, $d, 180, 90)
    $path.AddArc($x + $w - $d, $y, $d, $d, 270, 90)
    $path.AddArc($x + $w - $d, $y + $h - $d, $d, $d, 0, 90)
    $path.AddArc($x, $y + $h - $d, $d, $d, 90, 90)
    $path.CloseFigure()
    return $path
}

$S = 512
$canvas = New-Object System.Drawing.Bitmap($S, $S, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
$g = [System.Drawing.Graphics]::FromImage($canvas)
$g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
$g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
$g.Clear([System.Drawing.Color]::Transparent)

# Background: rounded square with a diagonal gradient.
$bg = New-RoundedPath 0 0 $S $S ($S * 0.225)
$gradient = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
    (New-Object System.Drawing.Point(0, 0)),
    (New-Object System.Drawing.Point($S, $S)),
    [System.Drawing.Color]::FromArgb(255, 79, 70, 229),
    [System.Drawing.Color]::FromArgb(255, 147, 51, 234))
$g.FillPath($gradient, $bg)

# Speaker body.
$body = New-RoundedPath ($S * 0.215) ($S * 0.385) ($S * 0.135) ($S * 0.23) ($S * 0.035)
$white = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::White)
$g.FillPath($white, $body)

# Cone.
$cone = New-Object System.Drawing.Drawing2D.GraphicsPath
$cone.AddPolygon(@(
    (New-Object System.Drawing.PointF(($S * 0.33), ($S * 0.50))),
    (New-Object System.Drawing.PointF(($S * 0.545), ($S * 0.275))),
    (New-Object System.Drawing.PointF(($S * 0.545), ($S * 0.725)))
))
$g.FillPath($white, $cone)

# Sound arcs, drawn from the cone mouth outwards.
$pen = New-Object System.Drawing.Pen([System.Drawing.Color]::White, ($S * 0.05))
$pen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
$pen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
$cx = $S * 0.53
$cy = $S * 0.50
$arcSize = $S * 0.30
$g.DrawArc($pen, ($cx - $arcSize / 2), ($cy - $arcSize / 2), $arcSize, $arcSize, -46, 92)
$arcSize = $S * 0.52
$pen.Width = $S * 0.048
$g.DrawArc($pen, ($cx - $arcSize / 2), ($cy - $arcSize / 2), $arcSize, $arcSize, -44, 88)

$g.Dispose()

New-Item -ItemType Directory -Force -Path $OutDir | Out-Null

foreach ($size in 16, 32, 48, 128) {
    $scaled = New-Object System.Drawing.Bitmap($size, $size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $sg = [System.Drawing.Graphics]::FromImage($scaled)
    $sg.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $sg.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    $sg.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $sg.Clear([System.Drawing.Color]::Transparent)
    $sg.DrawImage($canvas, 0, 0, $size, $size)
    $sg.Dispose()

    $path = Join-Path $OutDir ("{0}.png" -f $size)
    $scaled.Save($path, [System.Drawing.Imaging.ImageFormat]::Png)
    $scaled.Dispose()
    Write-Host "wrote $path"
}

$canvas.Dispose()
