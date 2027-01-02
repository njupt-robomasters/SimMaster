# SimMaster - Windows CLI Entrypoint (PowerShell 5.1+)
$ErrorActionPreference = 'Stop'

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

if (-not (Get-Command 'node' -CommandType Application -ErrorAction SilentlyContinue)) {
    [Console]::Error.WriteLine("Missing required tool 'node'. Install Node.js 22+ and add it to PATH.")
    exit 1
}

$launcher = Join-Path $PSScriptRoot 'scripts\launcher.mjs'
if (-not (Test-Path -LiteralPath $launcher -PathType Leaf)) {
    [Console]::Error.WriteLine("Missing launcher script: $launcher")
    exit 1
}

$prevShell = $env:SIMMASTER_LAUNCHER_SHELL
try {
    $env:SIMMASTER_LAUNCHER_SHELL = 'ps1'
    $global:LASTEXITCODE = 0
    & node $launcher @args
    exit $LASTEXITCODE
} finally {
    if ($null -eq $prevShell) {
        Remove-Item Env:SIMMASTER_LAUNCHER_SHELL -ErrorAction SilentlyContinue
    } else {
        $env:SIMMASTER_LAUNCHER_SHELL = $prevShell
    }
}
