# SimMaster 2027 - Windows CLI Entrypoint (PowerShell 5.1+)
$ErrorActionPreference = 'Stop'
$RepoRoot = $PSScriptRoot
$PreviewDefaultPort = 8080
$PreviewUrl = "http://localhost:$PreviewDefaultPort"

function Resolve-LatestDesktopExe {
    $unpackedRoot = Join-Path $RepoRoot 'release\unpacked'
    if (-not (Test-Path -LiteralPath $unpackedRoot -PathType Container)) { return $null }
    $rid = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64' -or $env:PROCESSOR_ARCHITEW6432 -eq 'ARM64') { 'win-arm64' } else { 'win-x64' }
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

function Show-Help {
    Write-Output @"
SimMaster 2027 - Windows Entrypoint

Usage:
  .\SimMaster.ps1                      Launch newest desktop app in release\unpacked\,
                                       else start preview server and open $PreviewUrl
  .\SimMaster.ps1 <command> [args...]

Commands:
  web [--dev | --port N | --dir PATH]  Serve build\web\ (or newest unpacked web, or Vite dev with --dev)
  desktop [--dev | args...]            Launch newest packaged SimMaster.exe (or Electron dev)
  build [engine args...]               Build web (build\web\), desktop shell, and .NET engine (build\backend\)
  build-assets [args...]               Build shared compressed 3D assets and manifest
  test [engine args...]                Run web, desktop, and backend unit tests
  package [args...]                    Package release\dist\ (*.zip + SHA256SUMS.txt) and release\unpacked\
  clean [--all | -All]                 Remove build\ (pass --all / -All to also remove release\ and tmp\)
  install-deps [pnpm args...]          Install workspace dependencies and generate proto
  help                                 Show this help message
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

function Ensure-WebPreviewReady {
    $buildIdx = Join-Path $RepoRoot 'build\web\index.html'
    if (Test-Path -LiteralPath $buildIdx -PathType Leaf) { return }
    if (Resolve-LatestUnpackedWebDir) { return }
    Require-Tool 'pnpm'
    Invoke-Step 'pnpm' @('--filter', '@simmaster/web', 'build')
}

function Find-RunningPreviewUrl {
    foreach ($p in $PreviewDefaultPort..($PreviewDefaultPort + 9)) {
        try {
            if ((Invoke-WebRequest -Uri "http://127.0.0.1:$p/__health" -UseBasicParsing -TimeoutSec 1).StatusCode -eq 200) {
                return "http://localhost:$p"
            }
        } catch {}
    }
    return $null
}

if ($args.Count -eq 0) {
    $exe = Resolve-LatestDesktopExe
    if ($exe) { & $exe; exit $LASTEXITCODE }
    $runningUrl = Find-RunningPreviewUrl
    if ($runningUrl) { Write-Host "SimMaster web preview is running at $runningUrl"; Start-Process $runningUrl; exit 0 }
    Ensure-WebPreviewReady; Require-Tool 'node'; Start-Process $PreviewUrl
    Invoke-Step 'node' @('scripts/preview-server.mjs'); exit 0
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
            $hasExplicitDir = ($rest -contains '--dir') -or (@($rest | Where-Object { $_ -like '--dir=*' }).Count -gt 0)
            if (-not $hasExplicitDir) { Ensure-WebPreviewReady }
            Require-Tool 'node'
            Invoke-Step 'node' (@('scripts/preview-server.mjs') + $rest)
        }
    }
    'desktop' {
        $exe = Resolve-LatestDesktopExe
        if (($rest -notcontains '--dev') -and $exe) { & $exe @rest; exit $LASTEXITCODE }
        Require-Tool 'pnpm'
        Invoke-Step 'pnpm' (@('--filter', '@simmaster/desktop', 'dev') + ($rest | Where-Object { $_ -ne '--dev' }))
    }
    'build' {
        Require-Tool 'pnpm'; Require-Tool 'node'
        Invoke-Step 'pnpm' @('--filter', '@simmaster/web', 'build')
        Invoke-Step 'pnpm' @('--filter', '@simmaster/desktop', 'build')
        Invoke-Step 'node' (@('scripts/build-engine.mjs') + $rest)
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
