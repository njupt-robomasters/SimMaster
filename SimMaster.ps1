# SimMaster 2027 - Windows CLI Entrypoint (PowerShell 5.1+)
$ErrorActionPreference = 'Stop'
$RepoRoot = $PSScriptRoot
$PreviewUrl = 'http://localhost:18080'

function Resolve-LatestDesktopExe {
    $pointer = Join-Path $RepoRoot 'release\LATEST-WIN-X64.txt'
    if (Test-Path -LiteralPath $pointer -PathType Leaf) {
        $rel = (Get-Content -LiteralPath $pointer -Raw).Trim()
        if ($rel) {
            $candidate = Join-Path (Join-Path $RepoRoot 'release') ($rel -replace '/', '\')
            if (Test-Path -LiteralPath $candidate -PathType Leaf) { return $candidate }
        }
    }
    $fallback = Join-Path $RepoRoot 'release\win-x64\SimMaster.exe'
    if (Test-Path -LiteralPath $fallback -PathType Leaf) { return $fallback }
    return $null
}

function Show-Help {
    Write-Host @"
SimMaster 2027 - Windows Entrypoint

Usage:
  .\SimMaster.ps1                      Launch release\win-x64\SimMaster.exe if present,
                                       else start preview server and open $PreviewUrl
  .\SimMaster.ps1 <command> [args...]

Commands:
  web [--dev | --port N | --dir PATH]  Serve tmp\preview\web\ (or Vite dev with --dev)
  desktop [--dev | args...]            Launch release\win-x64\SimMaster.exe (or Electron dev)
  build [engine args...]               Build web, desktop shell, and .NET engine
  build-assets [args...]               Build shared compressed 3D assets and manifest
  test [engine args...]                Run web, desktop, and backend unit tests
  package [args...]                    Package web zip, desktop release, and SHA256SUMS.txt
  clean                                Remove build, preview mirror, and release outputs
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

function Ensure-PreviewReady {
    $previewIdx = Join-Path $RepoRoot 'tmp\preview\web\index.html'
    $distIdx = Join-Path $RepoRoot 'web\dist\index.html'
    if (-not (Test-Path -LiteralPath $previewIdx -PathType Leaf)) {
        if (-not (Test-Path -LiteralPath $distIdx -PathType Leaf)) {
            Require-Tool 'pnpm'; Invoke-Step 'pnpm' @('--filter', '@simmaster/web', 'build')
        }
        Require-Tool 'node'; Invoke-Step 'node' @('scripts/publish-preview.mjs')
    }
}

function Test-PreviewRunning {
    try { return ((Invoke-WebRequest -Uri 'http://127.0.0.1:18080/__health' -UseBasicParsing -TimeoutSec 2).StatusCode -eq 200) }
    catch { return $false }
}

if ($args.Count -eq 0) {
    $exe = Resolve-LatestDesktopExe
    if ($exe) { & $exe; exit $LASTEXITCODE }
    if (Test-PreviewRunning) { Write-Host "SimMaster web preview is running at $PreviewUrl"; Start-Process $PreviewUrl; exit 0 }
    Ensure-PreviewReady; Require-Tool 'node'; Start-Process $PreviewUrl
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
            Ensure-PreviewReady; Require-Tool 'node'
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
        Invoke-Step 'node' @('scripts/publish-preview.mjs')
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
        foreach ($rel in @('web\dist', 'desktop\dist', 'desktop\out', 'backend\.artifacts', 'release', 'tmp\preview')) {
            $full = Join-Path $RepoRoot $rel
            if (Test-Path -LiteralPath $full) { Remove-Item -LiteralPath $full -Recurse -Force; Write-Host "Removed $rel" }
        }
    }
    'install-deps' {
        Require-Tool 'node'; Require-Tool 'pnpm'
        Invoke-Step 'pnpm' (@('install') + $rest)
        Invoke-Step 'node' @('scripts/gen-proto.mjs')
    }
    default { [Console]::Error.WriteLine("Unknown command '$cmd'. Run .\SimMaster.ps1 help for usage."); exit 1 }
}
