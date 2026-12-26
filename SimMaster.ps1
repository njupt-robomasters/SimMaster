# SimMaster 2027 - Windows CLI Entrypoint (PowerShell 5.1+)
$ErrorActionPreference = 'Stop'
$RepoRoot = $PSScriptRoot
$PreviewDefaultPort = 8080
$PreviewUrl = "http://localhost:$PreviewDefaultPort"

function Get-HostRid {
    if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64' -or $env:PROCESSOR_ARCHITEW6432 -eq 'ARM64') {
        return 'win-arm64'
    }
    return 'win-x64'
}

function Expand-DistZipToUnpacked([string]$ZipPath, [string]$RequiredRelPath) {
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $unpackedRoot = Join-Path $RepoRoot 'release\unpacked'
    if (-not (Test-Path -LiteralPath $unpackedRoot -PathType Container)) {
        New-Item -ItemType Directory -Path $unpackedRoot -Force | Out-Null
    }

    $zipName = Split-Path -Leaf $ZipPath
    $baseName = [System.IO.Path]::GetFileNameWithoutExtension($ZipPath)
    $targetDir = $null
    for ($attempt = 1; $attempt -le 99; $attempt++) {
        $candName = if ($attempt -eq 1) { $baseName } else { "$baseName-$attempt" }
        $candPath = Join-Path $unpackedRoot $candName
        if (-not (Test-Path -LiteralPath $candPath)) {
            $targetDir = $candPath
            break
        }
    }
    if (-not $targetDir) {
        throw "Could not allocate unpacked directory under $unpackedRoot for $zipName"
    }

    $stamp = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    $tmpDir = Join-Path $unpackedRoot ".extract-tmp-$baseName-$PID-$stamp"
    try {
        [System.IO.Compression.ZipFile]::ExtractToDirectory($ZipPath, $tmpDir)
        $extractRoot = $tmpDir
        if (-not (Test-Path -LiteralPath (Join-Path $extractRoot $RequiredRelPath) -PathType Leaf)) {
            $topEntries = @(Get-ChildItem -LiteralPath $tmpDir -Force -ErrorAction SilentlyContinue)
            if ($topEntries.Count -eq 1 -and $topEntries[0].PSIsContainer) {
                $nested = $topEntries[0].FullName
                if (Test-Path -LiteralPath (Join-Path $nested $RequiredRelPath) -PathType Leaf) {
                    $extractRoot = $nested
                }
            }
        }
        if (-not (Test-Path -LiteralPath (Join-Path $extractRoot $RequiredRelPath) -PathType Leaf)) {
            return $null
        }
        Move-Item -LiteralPath $extractRoot -Destination $targetDir
        (Get-Item -LiteralPath $targetDir).LastWriteTimeUtc = [DateTime]::UtcNow
        Write-Host "Extracted $zipName -> $targetDir"
        return $targetDir
    } finally {
        if (Test-Path -LiteralPath $tmpDir) {
            Remove-Item -LiteralPath $tmpDir -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
}

function Resolve-LatestDesktopExe {
    $unpackedRoot = Join-Path $RepoRoot 'release\unpacked'
    if (-not (Test-Path -LiteralPath $unpackedRoot -PathType Container)) { return $null }
    $rid = Get-HostRid
    $pattern = "^SimMaster-.+-$([regex]::Escape($rid))($|-\d+$)"
    $dirs = @(Get-ChildItem -LiteralPath $unpackedRoot -Directory -ErrorAction SilentlyContinue |
        Where-Object { ($_.Name -notmatch '^\.') -and ($_.Name -notmatch '-web($|-\d+$)') -and ($_.Name -match $pattern) } |
        Sort-Object @{ Expression = { $_.LastWriteTimeUtc }; Descending = $true }, @{ Expression = { $_.Name }; Descending = $true })
    foreach ($dir in $dirs) {
        if (-not $dir) { continue }
        $candidate = Join-Path $dir.FullName 'SimMaster.exe'
        if (Test-Path -LiteralPath $candidate -PathType Leaf) { return $candidate }
    }
    return $null
}

function Resolve-OrExtractDesktopExe {
    $exe = Resolve-LatestDesktopExe
    if ($exe) { return $exe }

    $distRoot = Join-Path $RepoRoot 'release\dist'
    if (-not (Test-Path -LiteralPath $distRoot -PathType Container)) { return $null }
    $rid = Get-HostRid
    $zipPattern = "^SimMaster-.+-$([regex]::Escape($rid))\.zip$"
    $zips = @(Get-ChildItem -LiteralPath $distRoot -File -ErrorAction SilentlyContinue |
        Where-Object { ($_.Name -notmatch '^\.') -and ($_.Name -match $zipPattern) } |
        Sort-Object @{ Expression = { $_.LastWriteTimeUtc }; Descending = $true }, @{ Expression = { $_.Name }; Descending = $true })
    foreach ($zip in $zips) {
        if (-not $zip) { continue }
        $extracted = Expand-DistZipToUnpacked -ZipPath $zip.FullName -RequiredRelPath 'SimMaster.exe'
        if ($extracted) {
            $candidate = Join-Path $extracted 'SimMaster.exe'
            if (Test-Path -LiteralPath $candidate -PathType Leaf) { return $candidate }
        }
    }
    return $null
}

function Resolve-LatestUnpackedWebDir {
    $unpackedRoot = Join-Path $RepoRoot 'release\unpacked'
    if (-not (Test-Path -LiteralPath $unpackedRoot -PathType Container)) { return $null }
    $dirs = @(Get-ChildItem -LiteralPath $unpackedRoot -Directory -ErrorAction SilentlyContinue |
        Where-Object { ($_.Name -notmatch '^\.') -and ($_.Name -match '^SimMaster-.+-web($|-\d+$)') } |
        Sort-Object @{ Expression = { $_.LastWriteTimeUtc }; Descending = $true }, @{ Expression = { $_.Name }; Descending = $true })
    foreach ($dir in $dirs) {
        if (-not $dir) { continue }
        $candidate = Join-Path $dir.FullName 'index.html'
        if (Test-Path -LiteralPath $candidate -PathType Leaf) { return $dir.FullName }
    }
    return $null
}

function Resolve-OrExtractUnpackedWebDir {
    $webDir = Resolve-LatestUnpackedWebDir
    if ($webDir) { return $webDir }

    $distRoot = Join-Path $RepoRoot 'release\dist'
    if (-not (Test-Path -LiteralPath $distRoot -PathType Container)) { return $null }
    $zips = @(Get-ChildItem -LiteralPath $distRoot -File -ErrorAction SilentlyContinue |
        Where-Object { ($_.Name -notmatch '^\.') -and ($_.Name -match '^SimMaster-.+-web\.zip$') } |
        Sort-Object @{ Expression = { $_.LastWriteTimeUtc }; Descending = $true }, @{ Expression = { $_.Name }; Descending = $true })
    foreach ($zip in $zips) {
        if (-not $zip) { continue }
        $extracted = Expand-DistZipToUnpacked -ZipPath $zip.FullName -RequiredRelPath 'index.html'
        if ($extracted) { return $extracted }
    }
    return $null
}

function Show-Help {
    Write-Output @"
SimMaster 2027 - Windows Entrypoint

Usage:
  .\SimMaster.ps1                              Launch newest desktop app from release\unpacked\
                                               (auto-extracting release\dist\*.zip if needed),
                                               else serve newest unpacked web build and open browser
  .\SimMaster.ps1 <command> [args...]

Commands:
  web [--dev | --port N | --dir PATH | --lan | --no-open]
                                               Serve newest release\unpacked\SimMaster-*-web\
                                               (extracting from release\dist\ or building if absent)
                                               and open the bound localhost URL, or run Vite with --dev
  desktop [--dev | args...]                    Launch newest packaged SimMaster.exe (auto-extracting
                                               from release\dist\ if needed), or run Electron with --dev
  build [web | desktop | all] [args...]        Build and package ready-to-run artifacts into
                                               release\unpacked\ and release\dist\
  build-assets [args...]                       Build shared compressed 3D assets and manifest
  test [engine args...]                        Run web, desktop, and backend unit tests
  package [args...]                            Package release\dist\ (*.zip + SHA256SUMS.txt)
                                               and release\unpacked\
  clean [--all | -All]                         Remove build\ (pass --all / -All to also remove
                                               release\ and tmp\)
  install-deps [pnpm args...]                  Install workspace dependencies and generate proto
  help                                         Show this help message
"@
}

function Require-Tool([string]$Name) {
    if (-not (Get-Command $Name -CommandType Application -ErrorAction SilentlyContinue)) {
        [Console]::Error.WriteLine("Missing required tool '$Name'. Install it and add it to PATH.")
        exit 1
    }
}

function Invoke-Step([string]$Exe, [string[]]$StepArgs) {
    Push-Location $RepoRoot
    try { & $Exe @StepArgs; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE } } finally { Pop-Location }
}

function Ensure-UnpackedWebDir {
    $webDir = Resolve-OrExtractUnpackedWebDir
    if ($webDir) { return $webDir }

    Require-Tool 'node'
    $buildIdx = Join-Path $RepoRoot 'build\web\index.html'
    if (-not (Test-Path -LiteralPath $buildIdx -PathType Leaf)) {
        Require-Tool 'pnpm'
        Invoke-Step 'pnpm' @('--filter', '@simmaster/web', 'build')
    }
    Invoke-Step 'node' @('scripts/package-desktop.mjs', '--web-only')

    $webDir = Resolve-LatestUnpackedWebDir
    if (-not $webDir) {
        [Console]::Error.WriteLine("Failed to locate unpacked web build under release\unpacked\SimMaster-*-web\.")
        exit 1
    }
    return $webDir
}

function Normalize-PathForCompare([string]$PathValue) {
    if ([string]::IsNullOrWhiteSpace($PathValue)) { return '' }
    return [System.IO.Path]::GetFullPath($PathValue).TrimEnd('\', '/')
}

function Find-RunningPreviewUrl([string]$ExpectedWebDir) {
    $normalizedExpected = Normalize-PathForCompare $ExpectedWebDir
    foreach ($p in $PreviewDefaultPort..($PreviewDefaultPort + 9)) {
        try {
            $resp = Invoke-WebRequest -Uri "http://127.0.0.1:$p/__health" -UseBasicParsing -TimeoutSec 1
            if ($resp.StatusCode -ne 200) { continue }
            $payload = $resp.Content | ConvertFrom-Json
            if (-not $payload.ok) { continue }
            if ($normalizedExpected) {
                $actual = Normalize-PathForCompare ([string]$payload.webDir)
                if ($actual -ine $normalizedExpected) { continue }
            }
            return "http://localhost:$p"
        } catch {}
    }
    return $null
}

function Start-UnpackedWebPreview([string[]]$ExtraArgs) {
    $hasHelp = ($ExtraArgs -contains '--help') -or ($ExtraArgs -contains '-h')
    $hasExplicitDir = ($ExtraArgs -contains '--dir') -or (@($ExtraArgs | Where-Object { $_ -like '--dir=*' }).Count -gt 0)
    $hasOpenControl = ($ExtraArgs -contains '--open') -or ($ExtraArgs -contains '--no-open')

    $serverArgs = @('scripts/preview-server.mjs')
    if (-not $hasExplicitDir -and -not $hasHelp) {
        $webDir = Ensure-UnpackedWebDir
        $serverArgs += @('--dir', $webDir)
    }
    if (-not $hasOpenControl -and -not $hasHelp) {
        $serverArgs += '--open'
    }
    $serverArgs += $ExtraArgs

    Require-Tool 'node'
    Invoke-Step 'node' $serverArgs
}

function Split-BuildArgs([string[]]$InputArgs) {
    $engineArgs = New-Object System.Collections.Generic.List[string]
    $pkgArgs = New-Object System.Collections.Generic.List[string]
    for ($i = 0; $i -lt $InputArgs.Count; $i++) {
        $arg = $InputArgs[$i]
        if (($arg -in '--rid', '-r') -and ($i + 1 -lt $InputArgs.Count)) {
            $val = $InputArgs[++$i]
            $engineArgs.Add($arg); $engineArgs.Add($val)
            $pkgArgs.Add($arg); $pkgArgs.Add($val)
        } elseif ($arg -like '--rid=*') {
            $engineArgs.Add($arg)
            $pkgArgs.Add($arg)
        } elseif (($arg -in '--output', '-o', '--version') -and ($i + 1 -lt $InputArgs.Count)) {
            $val = $InputArgs[++$i]
            $pkgArgs.Add($arg); $pkgArgs.Add($val)
        } elseif ($arg -like '--output=*' -or $arg -like '--version=*' -or ($arg -in '--skip-zip', '--no-electron-builder', '--dry-run', '--web-only', '--skip-web')) {
            $pkgArgs.Add($arg)
        } else {
            $engineArgs.Add($arg)
        }
    }
    return @{
        EngineArgs = $engineArgs.ToArray()
        PackageArgs = $pkgArgs.ToArray()
    }
}

if ($args.Count -eq 0) {
    $exe = Resolve-OrExtractDesktopExe
    if ($exe) { & $exe; exit $LASTEXITCODE }
    $webDir = Ensure-UnpackedWebDir
    $runningUrl = Find-RunningPreviewUrl $webDir
    if ($runningUrl) {
        Write-Host "SimMaster web preview is running at $runningUrl"
        Start-Process $runningUrl
        exit 0
    }
    Require-Tool 'node'
    Invoke-Step 'node' @('scripts/preview-server.mjs', '--dir', $webDir, '--open')
    exit 0
}

$cmd = $args[0].ToLowerInvariant()
$rest = if ($args.Count -gt 1) { $args[1..($args.Count - 1)] } else { @() }

switch ($cmd) {
    { $_ -in 'help', '-h', '--help' } { Show-Help }
    'web' {
        if ($rest -contains '--dev') {
            Require-Tool 'pnpm'
            Invoke-Step 'pnpm' (@('--filter', '@simmaster/web', 'dev') + ($rest | Where-Object { $_ -ne '--dev' }))
        } else {
            Start-UnpackedWebPreview $rest
        }
    }
    'desktop' {
        if ($rest -contains '--dev') {
            Require-Tool 'pnpm'
            Invoke-Step 'pnpm' (@('--filter', '@simmaster/desktop', 'dev') + ($rest | Where-Object { $_ -ne '--dev' }))
        } else {
            $exe = Resolve-OrExtractDesktopExe
            if ($exe) { & $exe @rest; exit $LASTEXITCODE }
            Write-Host "No packaged desktop build found in release\unpacked\ or release\dist\; starting Electron dev mode (run '.\SimMaster.ps1 build desktop' to build a standalone package)."
            Require-Tool 'pnpm'
            Invoke-Step 'pnpm' (@('--filter', '@simmaster/desktop', 'dev') + $rest)
        }
    }
    'build' {
        if (($rest -contains '--help') -or ($rest -contains '-h')) {
            Show-Help
            exit 0
        }
        $target = 'all'
        $buildRest = $rest
        if ($rest.Count -gt 0 -and ($rest[0].ToLowerInvariant() -in 'web', 'desktop', 'all')) {
            $target = $rest[0].ToLowerInvariant()
            $buildRest = if ($rest.Count -gt 1) { $rest[1..($rest.Count - 1)] } else { @() }
        }
        Require-Tool 'pnpm'; Require-Tool 'node'
        if ($target -eq 'web') {
            Invoke-Step 'pnpm' @('--filter', '@simmaster/web', 'build')
            Invoke-Step 'node' (@('scripts/package-desktop.mjs', '--web-only') + $buildRest)
        } elseif ($target -eq 'desktop') {
            $split = Split-BuildArgs $buildRest
            Invoke-Step 'pnpm' @('--filter', '@simmaster/web', 'build')
            Invoke-Step 'pnpm' @('--filter', '@simmaster/desktop', 'build')
            Invoke-Step 'node' (@('scripts/build-engine.mjs') + $split.EngineArgs)
            Invoke-Step 'node' (@('scripts/package-desktop.mjs', '--skip-web') + $split.PackageArgs)
        } else {
            $split = Split-BuildArgs $buildRest
            Invoke-Step 'pnpm' @('--filter', '@simmaster/web', 'build')
            Invoke-Step 'pnpm' @('--filter', '@simmaster/desktop', 'build')
            Invoke-Step 'node' (@('scripts/build-engine.mjs') + $split.EngineArgs)
            Invoke-Step 'node' (@('scripts/package-desktop.mjs') + $split.PackageArgs)
        }
    }
    'build-assets' { Require-Tool 'node'; Invoke-Step 'node' (@('scripts/assets/build-assets.mjs') + $rest) }
    'test' {
        Require-Tool 'pnpm'; Require-Tool 'node'
        Invoke-Step 'pnpm' @('--filter', '@simmaster/web', 'test')
        Invoke-Step 'pnpm' @('--filter', '@simmaster/desktop', 'build')
        Invoke-Step 'node' (@('scripts/build-engine.mjs', '--test', '--no-publish') + $rest)
    }
    'package' { Require-Tool 'node'; Invoke-Step 'node' (@('scripts/package-desktop.mjs') + $rest) }
    'clean' {
        $cleanAll = $false
        foreach ($arg in $rest) {
            if ($arg -in '--all', '-All', '-all', '-a') {
                $cleanAll = $true
            } else {
                [Console]::Error.WriteLine("Unknown clean option '$arg'. Usage: .\SimMaster.ps1 clean [--all | -All]")
                exit 1
            }
        }
        $targets = if ($cleanAll) { @('build', 'release', 'tmp') } else { @('build') }
        $removedAny = $false
        foreach ($rel in $targets) {
            $full = Join-Path $RepoRoot $rel
            if (Test-Path -LiteralPath $full) {
                Remove-Item -LiteralPath $full -Recurse -Force
                Write-Host "Removed $rel"
                $removedAny = $true
            }
        }
        if (-not $removedAny) {
            Write-Host "Nothing to clean ($(($targets -join ', ')))."
        }
    }
    'install-deps' {
        Require-Tool 'node'; Require-Tool 'pnpm'
        Invoke-Step 'pnpm' (@('install') + $rest)
        Invoke-Step 'node' @('scripts/gen-proto.mjs')
    }
    default { [Console]::Error.WriteLine("Unknown command '$cmd'. Run .\SimMaster.ps1 help for usage."); exit 1 }
}
