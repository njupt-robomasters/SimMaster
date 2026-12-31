# SimMaster - Windows CLI Entrypoint (PowerShell 5.1+)
$ErrorActionPreference = 'Stop'
$RepoRoot = $PSScriptRoot
$script:LastCommandExitCode = 0

$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$OutputEncoding = $utf8NoBom
try {
    if ([Console]::IsOutputRedirected -or [Console]::IsErrorRedirected) {
        [Console]::OutputEncoding = $utf8NoBom
    }
} catch {}
try {
    if ([Console]::IsInputRedirected) {
        [Console]::InputEncoding = $utf8NoBom
    }
} catch {}

function Get-HostRid {
    return 'windows-x64'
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
    $pattern = "^SimMaster-Desktop-.+-$([regex]::Escape($rid))($|-\d+$)"
    $dirs = @(Get-ChildItem -LiteralPath $unpackedRoot -Directory -ErrorAction SilentlyContinue |
        Where-Object { ($_.Name -notmatch '^\.') -and ($_.Name -match $pattern) } |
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
    $zipPattern = "^SimMaster-Desktop-.+-$([regex]::Escape($rid))\.zip$"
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
        Where-Object { ($_.Name -notmatch '^\.') -and ($_.Name -match '^SimMaster-Web-.+$') } |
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
        Where-Object { ($_.Name -notmatch '^\.') -and ($_.Name -match '^SimMaster-Web-.+\.zip$') } |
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
SimMaster - Windows Entrypoint

Usage:
  .\SimMaster.ps1                              Open the interactive numbered menu
  .\SimMaster.ps1 <command> [args...]

Commands:
  web [--dev | --port N | --dir PATH | --lan | --no-open]
                                               Serve newest release\unpacked\SimMaster-Web-*\
                                               (extracting from release\dist\ or building if absent)
                                               and open the bound localhost URL, or run Vite with --dev
  desktop [--dev | args...]                    Launch newest packaged SimMaster.exe (auto-extracting
                                               from release\dist\ if needed), or run Electron with --dev
  setup <web | desktop | engine | all>         Install scoped dependencies/tools on demand
                                               (prints usage guide when called without a target)
  build [web | desktop | engine | qemu | render | all] [args...]
                                               Build target artifacts (web/desktop/all also package
                                               into release\unpacked\ and release\dist\)
  build-assets [args...]                       Build shared compressed 3D assets and manifest
  test [web | desktop | scripts | engine | render | all] [args...]
                                               Run unit tests for the selected scope (default: all)
  ci [web | engine | render | all] [--fast | --with-render | --only STEP,...]
                                               Run shared local/CI verification checks
  doctor                                       Inspect installed runtimes and ready dev scopes
  package [args...]                            Package release\dist\ (*.zip + SHA256SUMS.txt)
                                               and release\unpacked\
  package engine [args...]                     Package the standalone Engine from prebuilt runtimes
  package qemu-source [args...]                Package matching sources for the native ZIPs
  package all [args...]                        Package Web, Desktop, Engine and QEMU sources
  clean [--all | -All]                         Remove build\ (pass --all / -All to also remove
                                               release\ and tmp\)
  help                                         Show this help message
"@
}

function Show-SetupUsage([switch]$ToError) {
    $msg = @"
Usage: .\SimMaster.ps1 setup <web | desktop | engine | all> [extra args...]

Targets:
  web        Install Web + root workspace dependencies (sets ELECTRON_SKIP_BINARY_DOWNLOAD=1)
             and generate Proto3 descriptors. Recommended for frontend work.
  desktop    Install full Node workspace dependencies (including Electron) and generate Proto3.
  engine     Prepare the C++20 engine dependencies and MuJoCo SDK.
  all        Run both 'desktop' and 'engine' setup steps.
"@
    if ($ToError) {
        [Console]::Error.WriteLine($msg)
    } else {
        Write-Output $msg
    }
}

function Throw-CommandExit([int]$Code) {
    $ex = New-Object System.Exception("Command exited with code $Code")
    $ex.Data['SimMasterExitCode'] = $Code
    throw $ex
}

function Require-Tool([string]$Name) {
    if (-not (Get-Command $Name -CommandType Application -ErrorAction SilentlyContinue)) {
        [Console]::Error.WriteLine("Missing required tool '$Name'. Install it and add it to PATH.")
        Throw-CommandExit 1
    }
}

function Invoke-Step([string]$Exe, [string[]]$StepArgs) {
    Push-Location $RepoRoot
    try {
        $global:LASTEXITCODE = 0
        & $Exe @StepArgs
        if ($LASTEXITCODE -and $LASTEXITCODE -ne 0) {
            Throw-CommandExit $LASTEXITCODE
        }
    } finally {
        Pop-Location
    }
}

function Ensure-UnpackedWebDir {
    $webDir = Resolve-OrExtractUnpackedWebDir
    if ($webDir) { return $webDir }

    Require-Tool 'node'
    $buildIdx = Join-Path $RepoRoot 'build\web\index.html'
    if (-not (Test-Path -LiteralPath $buildIdx -PathType Leaf)) {
        Require-Tool 'pnpm'
        Invoke-Step 'pnpm' @('--filter', '@simmaster/web', 'build') | Out-Host
    }
    Invoke-Step 'node' @('scripts/package-desktop.mjs', '--web-only') | Out-Host

    $webDir = Resolve-LatestUnpackedWebDir
    if (-not $webDir) {
        [Console]::Error.WriteLine("Failed to locate unpacked web build under release\unpacked\SimMaster-Web-*\.")
        Throw-CommandExit 1
    }
    return $webDir
}

function Start-UnpackedWebPreview([string[]]$ExtraArgs) {
    if ($null -eq $ExtraArgs) { $ExtraArgs = @() }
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
    if ($ExtraArgs.Count -gt 0) {
        $serverArgs += $ExtraArgs
    }

    Require-Tool 'node'
    Invoke-Step 'node' $serverArgs
}

function Split-BuildArgs([string[]]$InputArgs) {
    if ($null -eq $InputArgs) { $InputArgs = @() }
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
        } elseif (($arg -in '--output', '-o', '--version', '--firmware-dir', '--extra-firmware-dir') -and ($i + 1 -lt $InputArgs.Count)) {
            $val = $InputArgs[++$i]
            $pkgArgs.Add($arg); $pkgArgs.Add($val)
        } elseif ($arg -like '--output=*' -or $arg -like '--version=*' -or $arg -like '--firmware-dir=*' -or $arg -like '--extra-firmware-dir=*' -or ($arg -in '--require-built', '--skip-zip', '--dry-run', '--web-only', '--skip-web')) {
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

function Invoke-SimMasterCommand([string]$Cmd, [string[]]$Rest) {
    if ($null -eq $Rest) { $Rest = @() }
    $script:LastCommandExitCode = 0
    $normalizedCmd = $Cmd.ToLowerInvariant()

    try {
        switch ($normalizedCmd) {
            { $_ -in 'help', '-h', '--help' } { Show-Help }
            'web' {
                if ($Rest -contains '--dev') {
                    Require-Tool 'pnpm'
                    $extra = @($Rest | Where-Object { $_ -ne '--dev' })
                    Invoke-Step 'pnpm' (@('--filter', '@simmaster/web', 'dev') + $extra)
                } else {
                    Start-UnpackedWebPreview $Rest
                }
            }
            'desktop' {
                if ($Rest -contains '--dev') {
                    Require-Tool 'pnpm'
                    $extra = @($Rest | Where-Object { $_ -ne '--dev' })
                    Invoke-Step 'pnpm' (@('--filter', '@simmaster/desktop', 'dev') + $extra)
                } else {
                    $exe = Resolve-OrExtractDesktopExe
                    if ($exe) {
                        $global:LASTEXITCODE = 0
                        & $exe @Rest
                        if ($LASTEXITCODE -and $LASTEXITCODE -ne 0) {
                            Throw-CommandExit $LASTEXITCODE
                        }
                        return
                    }
                    Write-Host "No packaged desktop build found in release\unpacked\ or release\dist\; starting Electron dev mode (run '.\SimMaster.ps1 build desktop' to build a standalone package)."
                    Require-Tool 'pnpm'
                    Invoke-Step 'pnpm' (@('--filter', '@simmaster/desktop', 'dev') + $Rest)
                }
            }
            'setup' {
                if ($Rest.Count -eq 0) {
                    Show-SetupUsage -ToError
                    Throw-CommandExit 1
                }
                $setupTarget = $Rest[0].ToLowerInvariant()
                $setupRest = if ($Rest.Count -gt 1) { @($Rest[1..($Rest.Count - 1)]) } else { @() }
                switch ($setupTarget) {
                    { $_ -in '-h', '--help', 'help' } {
                        Show-SetupUsage
                    }
                    'web' {
                        Require-Tool 'node'; Require-Tool 'pnpm'
                        $prevSkip = $env:ELECTRON_SKIP_BINARY_DOWNLOAD
                        try {
                            $env:ELECTRON_SKIP_BINARY_DOWNLOAD = '1'
                            Invoke-Step 'pnpm' (@('install', '--config.side-effects-cache=false') + $setupRest)
                        } finally {
                            if ($null -eq $prevSkip) {
                                Remove-Item Env:ELECTRON_SKIP_BINARY_DOWNLOAD -ErrorAction SilentlyContinue
                            } else {
                                $env:ELECTRON_SKIP_BINARY_DOWNLOAD = $prevSkip
                            }
                        }
                        Invoke-Step 'node' @('scripts/gen-proto.mjs')
                    }
                    'desktop' {
                        Require-Tool 'node'; Require-Tool 'pnpm'
                        Invoke-Step 'pnpm' (@('install', '--config.side-effects-cache=false') + $setupRest)
                        if (-not (Test-Path -LiteralPath (Join-Path $RepoRoot 'desktop\node_modules\electron\dist') -PathType Container) -and (Test-Path -LiteralPath (Join-Path $RepoRoot 'desktop\node_modules\electron\install.js') -PathType Leaf)) {
                            Invoke-Step 'pnpm' @('--filter', '@simmaster/desktop', 'exec', 'node', 'node_modules/electron/install.js')
                        }
                        Invoke-Step 'node' @('scripts/gen-proto.mjs')
                    }
                    'engine' {
                        Require-Tool 'node'
                        Invoke-Step 'node' (@('scripts/build-engine.mjs', '--setup') + $setupRest)
                        Invoke-Step 'node' @('scripts/doctor.mjs')
                    }
                    'all' {
                        Require-Tool 'node'; Require-Tool 'pnpm'
                        Invoke-Step 'pnpm' (@('install', '--config.side-effects-cache=false') + $setupRest)
                        if (-not (Test-Path -LiteralPath (Join-Path $RepoRoot 'desktop\node_modules\electron\dist') -PathType Container) -and (Test-Path -LiteralPath (Join-Path $RepoRoot 'desktop\node_modules\electron\install.js') -PathType Leaf)) {
                            Invoke-Step 'pnpm' @('--filter', '@simmaster/desktop', 'exec', 'node', 'node_modules/electron/install.js')
                        }
                        Invoke-Step 'node' @('scripts/gen-proto.mjs')
                        Invoke-Step 'node' @('scripts/build-engine.mjs', '--setup')
                        Invoke-Step 'node' @('scripts/doctor.mjs')
                    }
                    default {
                        [Console]::Error.WriteLine("Unknown setup target '$setupTarget'.")
                        Show-SetupUsage -ToError
                        Throw-CommandExit 1
                    }
                }
            }
            'build' {
                if (($Rest -contains '--help') -or ($Rest -contains '-h')) {
                    Show-Help
                    return
                }
                $target = 'all'
                $buildRest = $Rest
                if ($Rest.Count -gt 0 -and ($Rest[0].ToLowerInvariant() -in 'web', 'desktop', 'engine', 'qemu', 'render', 'all')) {
                    $target = $Rest[0].ToLowerInvariant()
                    $buildRest = if ($Rest.Count -gt 1) { @($Rest[1..($Rest.Count - 1)]) } else { @() }
                }
                Require-Tool 'node'
                if ($target -eq 'web') {
                    Require-Tool 'pnpm'
                    Invoke-Step 'pnpm' @('--filter', '@simmaster/web', 'build')
                    Invoke-Step 'node' (@('scripts/package-desktop.mjs', '--web-only') + $buildRest)
                } elseif ($target -eq 'engine') {
                    Invoke-Step 'node' (@('scripts/build-engine.mjs') + $buildRest)
                } elseif ($target -eq 'qemu') {
                    Invoke-Step 'node' (@('scripts/build-qemu.mjs') + $buildRest)
                } elseif ($target -eq 'render') {
                    Invoke-Step 'node' (@('scripts/build-render.mjs') + $buildRest)
                } elseif ($target -eq 'desktop') {
                    Require-Tool 'pnpm'
                    $split = Split-BuildArgs $buildRest
                    Invoke-Step 'pnpm' @('--filter', '@simmaster/web', 'build')
                    Invoke-Step 'pnpm' @('--filter', '@simmaster/desktop', 'build')
                    Invoke-Step 'node' (@('scripts/build-engine.mjs', '--build-render', '--with-qemu') + $split.EngineArgs)
                    Invoke-Step 'node' (@('scripts/package-desktop.mjs', '--skip-web') + $split.PackageArgs)
                } else {
                    Require-Tool 'pnpm'
                    $split = Split-BuildArgs $buildRest
                    Invoke-Step 'pnpm' @('--filter', '@simmaster/web', 'build')
                    Invoke-Step 'pnpm' @('--filter', '@simmaster/desktop', 'build')
                    Invoke-Step 'node' (@('scripts/build-engine.mjs', '--build-render', '--with-qemu') + $split.EngineArgs)
                    Invoke-Step 'node' (@('scripts/package-desktop.mjs', '--all') + $split.PackageArgs)
                }
            }
            'build-assets' { Require-Tool 'node'; Invoke-Step 'node' (@('scripts/assets/build-assets.mjs') + $Rest) }
            'test' {
                $testTarget = 'all'
                $testRest = $Rest
                if ($Rest.Count -gt 0 -and ($Rest[0].ToLowerInvariant() -in 'web', 'desktop', 'scripts', 'engine', 'render', 'all')) {
                    $testTarget = $Rest[0].ToLowerInvariant()
                    $testRest = if ($Rest.Count -gt 1) { @($Rest[1..($Rest.Count - 1)]) } else { @() }
                }
                Require-Tool 'node'
                switch ($testTarget) {
                    'web' {
                        Require-Tool 'pnpm'
                        Invoke-Step 'pnpm' (@('--filter', '@simmaster/web', 'test') + $testRest)
                    }
                    'desktop' {
                        Require-Tool 'pnpm'
                        Invoke-Step 'pnpm' @('--filter', '@simmaster/desktop', 'build')
                        Invoke-Step 'pnpm' (@('--filter', '@simmaster/desktop', 'test') + $testRest)
                    }
                    'scripts' {
                        $scriptTests = @(Get-ChildItem -LiteralPath (Join-Path $RepoRoot 'scripts\__tests__') -Filter '*.test.mjs' -File | Sort-Object Name | ForEach-Object { "scripts/__tests__/$($_.Name)" })
                        if ($scriptTests.Count -gt 0) {
                            Invoke-Step 'node' (@('--test') + $scriptTests + $testRest)
                        }
                    }
                    'engine' {
                        Invoke-Step 'node' (@('scripts/build-engine.mjs', '--test') + $testRest)
                    }
                    'render' {
                        Invoke-Step 'node' (@('scripts/build-render.mjs', '--test') + $testRest)
                    }
                    'all' {
                        Require-Tool 'pnpm'
                        Invoke-Step 'pnpm' @('--filter', '@simmaster/web', 'test')
                        Invoke-Step 'pnpm' @('--filter', '@simmaster/desktop', 'build')
                        Invoke-Step 'pnpm' @('--filter', '@simmaster/desktop', 'test')
                        $scriptTests = @(Get-ChildItem -LiteralPath (Join-Path $RepoRoot 'scripts\__tests__') -Filter '*.test.mjs' -File | Sort-Object Name | ForEach-Object { "scripts/__tests__/$($_.Name)" })
                        if ($scriptTests.Count -gt 0) {
                            Invoke-Step 'node' (@('--test') + $scriptTests)
                        }
                        Invoke-Step 'node' (@('scripts/build-engine.mjs', '--test') + $testRest)
                    }
                }
            }
            'ci' {
                Require-Tool 'node'
                Invoke-Step 'node' (@('scripts/ci-check.mjs') + $Rest)
            }
            'doctor' {
                Require-Tool 'node'
                Invoke-Step 'node' (@('scripts/doctor.mjs') + $Rest)
            }
            'package' {
                Require-Tool 'node'
                if ($Rest.Count -gt 0 -and $Rest[0] -in 'engine', 'qemu-source', 'all') {
                    $packageArgs = @('scripts/package-desktop.mjs', '--all')
                    if ($Rest[0] -eq 'engine') { $packageArgs = @('scripts/package-engine.mjs') }
                    if ($Rest[0] -eq 'qemu-source') { $packageArgs = @('scripts/package-qemu-source.mjs') }
                    if ($Rest.Count -gt 1) { $packageArgs += $Rest[1..($Rest.Count - 1)] }
                    Invoke-Step 'node' $packageArgs
                } else {
                    Invoke-Step 'node' (@('scripts/package-desktop.mjs') + $Rest)
                }
            }
            'clean' {
                $cleanAll = $false
                foreach ($arg in $Rest) {
                    if ($arg -in '--all', '-All', '-all', '-a') {
                        $cleanAll = $true
                    } else {
                        [Console]::Error.WriteLine("Unknown clean option '$arg'. Usage: .\SimMaster.ps1 clean [--all | -All]")
                        Throw-CommandExit 1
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
            default {
                [Console]::Error.WriteLine("Unknown command '$normalizedCmd'. Run .\SimMaster.ps1 help for usage.")
                Throw-CommandExit 1
            }
        }
    } catch {
        $ex = $_.Exception
        if ($ex -and $ex.Data -and $ex.Data.Contains('SimMasterExitCode')) {
            $script:LastCommandExitCode = [int]$ex.Data['SimMasterExitCode']
        } else {
            [Console]::Error.WriteLine($_.Exception.Message)
            $script:LastCommandExitCode = 1
        }
    }
}

function Test-ConsoleInputRedirected {
    try { return [Console]::IsInputRedirected } catch { return $false }
}

function Start-InteractiveMenu {
    $menuMap = @{
        '1'  = @('web')
        '2'  = @('desktop')
        '3'  = @('build', 'web')
        '4'  = @('build', 'desktop')
        '5'  = @('build', 'all')
        '6'  = @('web', '--dev')
        '7'  = @('desktop', '--dev')
        '8'  = @('test')
        '9'  = @('clean')
        '10' = @('setup', 'web')
        '11' = @('ci', '--fast')
        '12' = @('doctor')
    }

    while ($true) {
        Write-Host ''
        Write-Host '=== SimMaster 操作菜单 (Windows) ==='
        Write-Host '  1. web              启动最新解包网页版（缺失时自动解包或构建）'
        Write-Host '  2. desktop          启动最新解包桌面客户端（缺失时自动解包）'
        Write-Host '  3. build web        构建并打包网页版 -> release/unpacked & release/dist'
        Write-Host '  4. build desktop    构建并打包桌面客户端 -> release/unpacked & release/dist'
        Write-Host '  5. build all        打包网页版、桌面客户端、独立引擎与 QEMU 源码'
        Write-Host '  6. web --dev        启动网页端 Vite 开发服（热重载）'
        Write-Host '  7. desktop --dev    启动桌面端 Electron 开发模式'
        Write-Host '  8. test             运行 web / desktop / backend 单元测试'
        Write-Host '  9. clean            清理 build/ 中间编译产物'
        Write-Host ' 10. setup web        安装 Web 依赖并生成 Proto3 描述符'
        Write-Host ' 11. ci --fast        本地预跑 CI 检查（tsc / vitest / desktop / scripts / C++20）'
        Write-Host ' 12. doctor           检查本机工具链与可开发范围'
        Write-Host '  0. 退出'
        Write-Host ''

        $rawChoice = $null
        if (Test-ConsoleInputRedirected) {
            Write-Host -NoNewline '请选择编号 [0-12]: '
            $rawChoice = [Console]::In.ReadLine()
            if ($null -eq $rawChoice) {
                Write-Host ''
                return
            }
        } else {
            try {
                $rawChoice = Read-Host '请选择编号 [0-12]'
            } catch {
                return
            }
            if ($null -eq $rawChoice) {
                return
            }
        }

        $choice = $rawChoice.Trim()
        if ($choice -eq '0') {
            return
        }

        if (-not $menuMap.ContainsKey($choice)) {
            Write-Host '无效编号，请重试。'
            continue
        }

        $mapped = @($menuMap[$choice])
        Write-Host "> .\SimMaster.ps1 $($mapped -join ' ')"

        $mappedCmd = $mapped[0]
        $mappedRest = if ($mapped.Count -gt 1) { @($mapped[1..($mapped.Count - 1)]) } else { @() }
        Invoke-SimMasterCommand -Cmd $mappedCmd -Rest $mappedRest
        if ($script:LastCommandExitCode -ne 0) {
            Write-Host "[失败] 命令退出码: $($script:LastCommandExitCode)"
        }
    }
}

if ($args.Count -eq 0) {
    Start-InteractiveMenu
    exit 0
}

$cmd = $args[0].ToLowerInvariant()
$rest = if ($args.Count -gt 1) { @($args[1..($args.Count - 1)]) } else { @() }
Invoke-SimMasterCommand -Cmd $cmd -Rest $rest
exit $script:LastCommandExitCode
