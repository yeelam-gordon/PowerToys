# Copyright (c) Microsoft Corporation. Licensed under the MIT license.
param(
    [Parameter(Mandatory)][string]$MetadataPath,
    [Parameter(Mandatory)][string]$SourcePath,
    [Parameter(Mandatory)][string]$OutputPath
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

if ([IO.Path]::GetFullPath($SourcePath) -eq [IO.Path]::GetFullPath($OutputPath)) { throw 'Raw screenshot must not be overwritten' }
if (Test-Path -LiteralPath $OutputPath) { throw 'Annotation output already exists' }
if ((Get-Item -LiteralPath $MetadataPath).Length -gt 262144) { throw 'Story metadata exceeds rendering budget' }
$story = Get-Content -LiteralPath $MetadataPath -Raw -Encoding utf8 | ConvertFrom-Json
foreach ($key in @('title', 'actionText', 'expected', 'observed')) {
    if ($story.$key -isnot [string] -or [string]::IsNullOrWhiteSpace($story.$key) -or
        $story.$key.Length -gt 4000) { throw "Invalid story $key" }
}
if ($story.highlights -isnot [array] -or $story.highlights.Count -gt 32) { throw 'Invalid highlights' }
if ((Get-FileHash -LiteralPath $SourcePath -Algorithm SHA256).Hash -ine $story.sourceSha256) { throw 'Source screenshot hash mismatch' }
Add-Type -AssemblyName System.Drawing

$owned = [Collections.Generic.List[IDisposable]]::new()
function Own([IDisposable]$Resource) {
    $owned.Add($Resource)
    return ,$Resource
}
try {
    $raw = Own ([Drawing.Image]::FromFile($SourcePath))
    if ($raw.Width -ne $story.imageBounds.width -or $raw.Height -ne $story.imageBounds.height -or
        $raw.Width -lt 1 -or $raw.Height -lt 1 -or $raw.Width -gt 16384 -or $raw.Height -gt 16384 -or
        [long]$raw.Width * $raw.Height -gt 64000000) { throw 'Invalid raw screenshot dimensions' }
    foreach ($box in $story.highlights) {
        foreach ($key in @('x', 'y', 'width', 'height')) {
            if ($box.$key -isnot [long] -and $box.$key -isnot [int]) { throw 'Noninteger highlight coordinate' }
        }
        if ($box.x -lt 0 -or $box.y -lt 0 -or $box.width -lt 1 -or $box.height -lt 1 -or
            $box.x + $box.width -gt $raw.Width -or $box.y + $box.height -gt $raw.Height -or
            $box.label -isnot [string] -or [string]::IsNullOrWhiteSpace($box.label) -or
            $box.label.Length -gt 1000) { throw 'Highlight outside raw image bounds or invalid label' }
    }

    # Explicit pixel units, no DPI-based rescaling; captions live OUTSIDE the captured image.
    $font = Own ([Drawing.Font]::new('Segoe UI', 16, [Drawing.FontStyle]::Regular, [Drawing.GraphicsUnit]::Pixel))
    $headingFont = Own ([Drawing.Font]::new('Segoe UI', 19, [Drawing.FontStyle]::Bold, [Drawing.GraphicsUnit]::Pixel))
    $numberFont = Own ([Drawing.Font]::new('Segoe UI', 13, [Drawing.FontStyle]::Bold, [Drawing.GraphicsUnit]::Pixel))
    $textBrush = Own ([Drawing.SolidBrush]::new([Drawing.Color]::FromArgb(24, 24, 24)))
    $accentBrush = Own ([Drawing.SolidBrush]::new([Drawing.Color]::FromArgb(180, 40, 0)))
    $whiteBrush = Own ([Drawing.SolidBrush]::new([Drawing.Color]::White))
    $pen = Own ([Drawing.Pen]::new([Drawing.Color]::FromArgb(230, 70, 0), 2))
    $format = Own ([Drawing.StringFormat]::GenericTypographic)
    $format.Trimming = [Drawing.StringTrimming]::None
    $format.FormatFlags = [Drawing.StringFormatFlags]::MeasureTrailingSpaces
    $measureBitmap = Own ([Drawing.Bitmap]::new(1, 1))
    $measure = Own ([Drawing.Graphics]::FromImage($measureBitmap))
    $sidebarWidth = 560
    $padding = 24
    $textWidth = $sidebarWidth - 2 * $padding
    $blocks = [Collections.Generic.List[object]]::new()
    $cursor = $padding
    $sections = @(
        @{ heading = 'Title'; text = $story.title },
        @{ heading = 'Action'; text = $story.actionText },
        @{ heading = 'Expected'; text = $story.expected },
        @{ heading = 'Observed'; text = $story.observed }
    )
    $index = 0
    foreach ($box in $story.highlights) {
        $index++
        $sections += @{ heading = "Highlight $index"; text = $box.label }
    }
    foreach ($section in $sections) {
        foreach ($part in @(@{ text = $section.heading; font = $headingFont }, @{ text = $section.text; font = $font })) {
            # Measure with the SAME width, font and wrapping format used to draw.
            # A tall layout area allows all lines, including long unbroken labels.
            $size = $measure.MeasureString($part.text, $part.font, [Drawing.SizeF]::new($textWidth, 100000), $format)
            $height = [int][Math]::Ceiling($size.Height) + 6
            $blocks.Add(@{ text = $part.text; font = $part.font; y = $cursor; height = $height })
            $cursor += $height + 8
        }
        $cursor += 12
    }
    $width = $raw.Width + $sidebarWidth
    $height = [Math]::Max($raw.Height, $cursor + $padding)
    # Fail explicitly instead of clipping/truncating a story or exhausting GDI.
    if ($width -gt 16384 -or $height -gt 16384 -or [long]$width * $height -gt 64000000) {
        throw 'Full wrapped story exceeds rendering budget; shorten metadata'
    }
    $canvas = Own ([Drawing.Bitmap]::new($width, $height, [Drawing.Imaging.PixelFormat]::Format32bppArgb))
    $graphics = Own ([Drawing.Graphics]::FromImage($canvas))
    $graphics.Clear([Drawing.Color]::White)
    # Exact unscaled copy: no reconstruction, retouching, smoothing, or replacement of UI pixels.
    $graphics.CompositingMode = [Drawing.Drawing2D.CompositingMode]::SourceCopy
    $graphics.DrawImageUnscaled($raw, 0, 0)
    $graphics.CompositingMode = [Drawing.Drawing2D.CompositingMode]::SourceOver
    $graphics.DrawLine($pen, $raw.Width, 0, $raw.Width, $height)
    foreach ($block in $blocks) {
        $layout = [Drawing.RectangleF]::new($raw.Width + $padding, $block.y, $textWidth, $block.height)
        $graphics.DrawString($block.text, $block.font, $textBrush, $layout, $format)
    }

    # Only explicit annotation overlays touch the image region. Clip overlays to raw bounds.
    $graphics.SetClip([Drawing.Rectangle]::new(0, 0, $raw.Width, $raw.Height))
    $index = 0
    foreach ($box in $story.highlights) {
        $index++
        $graphics.DrawRectangle($pen, [int]$box.x, [int]$box.y, [int]($box.width - 1), [int]($box.height - 1))
        $badge = [string]$index
        $badgeSize = $graphics.MeasureString($badge, $numberFont)
        $badgeWidth = [int][Math]::Ceiling($badgeSize.Width) + 6
        $badgeHeight = [int][Math]::Ceiling($badgeSize.Height) + 4
        $badgeX = [Math]::Max(0, [Math]::Min([int]$box.x, $raw.Width - $badgeWidth))
        $badgeY = [Math]::Max(0, [Math]::Min([int]$box.y, $raw.Height - $badgeHeight))
        $graphics.FillRectangle($accentBrush, $badgeX, $badgeY, $badgeWidth, $badgeHeight)
        $graphics.DrawString($badge, $numberFont, $whiteBrush, [single]($badgeX + 3), [single]($badgeY + 2))
    }
    $graphics.ResetClip()
    $canvas.Save($OutputPath, [Drawing.Imaging.ImageFormat]::Png)
    @{ width = $width; height = $height } | ConvertTo-Json -Compress
} finally {
    for ($i = $owned.Count - 1; $i -ge 0; $i--) { $owned[$i].Dispose() }
}
