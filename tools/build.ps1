# Builds the load-unpacked zip for absoluteVolume and owns the version number.
#
#   powershell -ExecutionPolicy Bypass -File tools\build.ps1
#   powershell -ExecutionPolicy Bypass -File tools\build.ps1 -KeepVersion
#   powershell -ExecutionPolicy Bypass -File tools\build.ps1 -Version 1.4
#
# Output: dist\absoluteVolume_v<version>.zip, with every entry under an
# absoluteVolume\ folder so unzipping leaves something to point "Load unpacked"
# at. Entries are written by hand because Compress-Archive writes backslashes
# and silently skips hidden files.
#
# The version lives in manifest.json and nowhere else; this script is the only
# thing that writes it. Two digits (1.0 -> 1.1) because that is the shape the
# project started with.

param(
    [switch]$KeepVersion,
    [string]$Version
)

$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$manifestPath = Join-Path $root 'manifest.json'
$name = 'absoluteVolume'

function Get-BumpedVersion([string]$current) {
    $parts = $current -split '\.'
    if ($parts.Count -ge 3) {
        $parts[2] = [string]([int]$parts[2] + 1)
    } else {
        while ($parts.Count -lt 2) { $parts += '0' }
        $parts[1] = [string]([int]$parts[1] + 1)
    }
    return ($parts -join '.')
}

$raw = Get-Content $manifestPath -Raw
$manifest = $raw | ConvertFrom-Json

# ---- package only what passes its checks ------------------------------------

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    throw 'node is not on PATH; the checks in tools\test.mjs need it.'
}
& node (Join-Path $root 'tools\test.mjs')
if ($LASTEXITCODE -ne 0) { throw 'tools\test.mjs failed; nothing was packaged and the version was not touched.' }

if ($Version) {
    if ($Version -notmatch '^\d+\.\d+(\.\d+)?$') { throw "Version '$Version' is not 1.2 or 1.2.3." }
    $newVersion = $Version
} elseif ($KeepVersion) {
    $newVersion = $manifest.version
} else {
    $newVersion = Get-BumpedVersion $manifest.version
}

if ($newVersion -ne $manifest.version) {
    $previous = $manifest.version
    $raw = [regex]::Replace($raw, '"version"\s*:\s*"[^"]*"', ('"version": "' + $newVersion + '"'), 1)
    [System.IO.File]::WriteAllText($manifestPath, $raw, (New-Object System.Text.UTF8Encoding($false)))
    $manifest = $raw | ConvertFrom-Json
    Write-Host "version $previous -> $newVersion"
}

# ---- check the manifest before packaging ------------------------------------

$missing = @()
$required = @()
$required += $manifest.action.default_popup
foreach ($script in $manifest.content_scripts) { $required += $script.js }
foreach ($size in $manifest.icons.PSObject.Properties) { $required += $size.Value }

foreach ($relative in ($required | Where-Object { $_ } | Select-Object -Unique)) {
    if (-not (Test-Path (Join-Path $root $relative))) { $missing += $relative }
}
if ($missing.Count -gt 0) {
    throw ("manifest.json points at files that do not exist:`n  " + ($missing -join "`n  "))
}

# ---- package ----------------------------------------------------------------

$dist = Join-Path $root 'dist'
New-Item -ItemType Directory -Force -Path $dist | Out-Null
$target = Join-Path $dist ("{0}_v{1}.zip" -f $name, $newVersion)

$files = @(Get-Item $manifestPath)
$files += @(Get-ChildItem (Join-Path $root 'src') -Recurse -File -Force)

Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

# Nothing on disk is ever deleted outright: a stale partial build and the zip
# being replaced both go to the Recycle Bin, where they can be brought back.
Add-Type -AssemblyName Microsoft.VisualBasic

function Send-ToRecycleBin([string]$path) {
    if (-not (Test-Path $path)) { return }
    if ((Get-Item $path).PSIsContainer) {
        [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($path, 'OnlyErrorDialogs', 'SendToRecycleBin')
    } else {
        [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($path, 'OnlyErrorDialogs', 'SendToRecycleBin')
    }
}

# Build beside the target and move into place, so a failed build never leaves a
# half-written zip where the previous one used to be.
$staging = Join-Path $dist ("{0}_v{1}.partial.zip" -f $name, $newVersion)
Send-ToRecycleBin $staging

$zip = [System.IO.Compression.ZipFile]::Open($staging, 'Create')
try {
    foreach ($file in $files) {
        $relative = $file.FullName.Substring($root.Length).TrimStart('\', '/') -replace '\\', '/'
        $entry = $zip.CreateEntry("$name/$relative", [System.IO.Compression.CompressionLevel]::Optimal)
        $entry.LastWriteTime = $file.LastWriteTime

        $bytes = [System.IO.File]::ReadAllBytes($file.FullName)
        $stream = $entry.Open()
        $stream.Write($bytes, 0, $bytes.Length)
        $stream.Dispose()
    }
} finally {
    $zip.Dispose()
}

Send-ToRecycleBin $target
Move-Item $staging $target

# ---- the unpacked copy ------------------------------------------------------
# dist\absoluteVolume is the folder to load in the browser ("Load unpacked"),
# refreshed on every build so an update is just Reload on chrome://extensions.
# The old copy goes to the Recycle Bin; if the browser is holding it open that
# fails, and overwriting file by file is still better than no build at all.

$unpacked = Join-Path $dist $name
try {
    Send-ToRecycleBin $unpacked
} catch {
    Write-Host "note: could not recycle $unpacked (is the browser using it?) - overwriting in place"
}
foreach ($file in $files) {
    $relative = $file.FullName.Substring($root.Length).TrimStart('\', '/')
    $destination = Join-Path $unpacked $relative
    New-Item -ItemType Directory -Force -Path (Split-Path $destination -Parent) | Out-Null
    Copy-Item $file.FullName $destination -Force
}

# ---- report -----------------------------------------------------------------

$check = [System.IO.Compression.ZipFile]::OpenRead($target)
try {
    $bad = @($check.Entries | Where-Object { $_.FullName.Contains('\') })
    $count = @($check.Entries).Count
} finally {
    $check.Dispose()
}
if ($bad.Count -gt 0) { throw "entries with backslashes in the zip name: $($bad[0].FullName)" }

$size = (Get-Item $target).Length
Write-Host ""
Write-Host "manifest  $newVersion"
Write-Host "entries   $count"
Write-Host "zip       $target"
Write-Host "unpacked  $unpacked"
Write-Host "size      $size bytes"
Write-Host "sha256    $((Get-FileHash $target -Algorithm SHA256).Hash.ToLower())"
