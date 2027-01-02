# Network-free smoke test of the Windows archive and installer on its native runner.
$ErrorActionPreference = 'Stop'
$root = Join-Path $env:RUNNER_TEMP 'Spitzli Installer Test'
$env:SPITZLI_INSTALL_DIR = Join-Path $root 'custom path'
$null = New-Item -ItemType Directory -Path $root
$archive = "spitzli-v$env:RELEASE_VERSION-$env:TARGET.tar.gz"
$source = Join-Path (Join-Path $env:RUNNER_TEMP 'cli') $archive
$hash = (Get-FileHash -LiteralPath $source -Algorithm SHA256).Hash.ToLowerInvariant()
$sums = Join-Path $root SHA256SUMS
"$hash  $archive" | Set-Content -LiteralPath $sums -Encoding Ascii
function Invoke-WebRequest {
    param([switch]$UseBasicParsing, [string]$Uri, [string]$OutFile)
    $base = "https://github.com/spitzli/cloud/releases/download/v$env:RELEASE_VERSION"
    if ($Uri -eq "$base/SHA256SUMS") { Copy-Item -LiteralPath $sums -Destination $OutFile }
    elseif ($Uri -eq "$base/$archive") { Copy-Item -LiteralPath $source -Destination $OutFile }
    else { throw "Unexpected URL $Uri" }
}
$script = [scriptblock]::Create((Get-Content -LiteralPath (Join-Path $PSScriptRoot 'install.ps1') -Raw).Replace('@VERSION@', $env:RELEASE_VERSION))
& $script
& $script
$exe = Join-Path $env:SPITZLI_INSTALL_DIR 'spitzli.exe'
$before = (Get-FileHash -LiteralPath $exe).Hash
"$('0' * 64)  $archive" | Set-Content -LiteralPath $sums -Encoding Ascii
try {
    & $script
    throw 'Installer accepted a mismatched checksum'
} catch {
    if ($_.Exception.Message -ne 'Missing or invalid CLI checksum') { throw }
}
if ($before -ne (Get-FileHash -LiteralPath $exe).Hash) { throw 'Existing CLI changed' }
