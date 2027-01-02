# Install the pinned Windows CLI for the current user.
$ErrorActionPreference = 'Stop'
$version = '@VERSION@'
$architecture = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
$cpu = switch ($architecture) {
    'AMD64' { 'x86_64' }
    'ARM64' { 'aarch64' }
    default { throw "Unsupported Windows architecture: $architecture" }
}
$name = "spitzli-v$version-$cpu-pc-windows-msvc"
$archive = "$name.tar.gz"
$base = "https://github.com/spitzli/cloud/releases/download/v$version"
$dest = if ($env:SPITZLI_INSTALL_DIR) { $env:SPITZLI_INSTALL_DIR } else { Join-Path $env:LOCALAPPDATA 'Spitzli\bin' }
$dir = [IO.Directory]::CreateDirectory($dest).FullName
$temp = Join-Path $dir ([guid]::NewGuid().ToString())
$null = New-Item -ItemType Directory -Path $temp
try {
    foreach ($file in @('SHA256SUMS', $archive)) {
        Invoke-WebRequest -UseBasicParsing -Uri "$base/$file" -OutFile (Join-Path $temp $file)
    }
    $expected = @(Get-Content -LiteralPath (Join-Path $temp 'SHA256SUMS') |
        Where-Object { $_ -cmatch ('^[a-f0-9]{64}  ' + [regex]::Escape($archive) + '$') })
    $path = Join-Path $temp $archive
    if ($expected.Count -ne 1 -or (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -ne $expected[0].Substring(0, 64)) {
        throw 'Missing or invalid CLI checksum'
    }
    & "$env:SystemRoot\System32\tar.exe" -xzf $path -C $temp "$name/spitzli.exe"
    if ($LASTEXITCODE -ne 0) { throw 'CLI archive extraction failed' }
    $exe = Join-Path $temp "$name\spitzli.exe"
    $actual = & $exe --version
    if ($LASTEXITCODE -ne 0 -or $actual -ne "spitzli $version") { throw 'Unexpected CLI version' }
    $target = Join-Path $dir 'spitzli.exe'
    if ([IO.File]::Exists($target)) { [IO.File]::Replace($exe, $target, (Join-Path $temp 'previous.exe')) }
    else { [IO.File]::Move($exe, $target) }
    Write-Host "Installed spitzli $version in $dir"
    if (($env:PATH -split ';') -notcontains $dir) { Write-Host "Add $dir to your user PATH." }
} finally {
    Remove-Item -LiteralPath $temp -Recurse -Force
}
