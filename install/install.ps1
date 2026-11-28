# HyperGrid CLI (hg) installer for Windows.
#
#   irm https://get.hypergrid.pl/cli.ps1 | iex
#
# Downloads hg.exe, verifies its SHA-256 checksum and installs it to
# %USERPROFILE%\.hypergrid\bin. No administrator rights needed. Works in
# Windows PowerShell 5.1 and PowerShell 7.
#
# Environment: HG_VERSION (pin a version), HG_INSTALL_DIR, HG_INSTALL_BASE,
# HG_NO_MODIFY_PATH=1 (leave PATH alone).

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

function Stop-Install([string]$Message) {
  Write-Host "Błąd: $Message" -ForegroundColor Red
  throw $Message
}

$base = if ($env:HG_INSTALL_BASE) { $env:HG_INSTALL_BASE.TrimEnd('/') } else { 'https://get.hypergrid.pl/cli' }
if ($base -notmatch '^https://' -and $base -notmatch '^http://(localhost|127\.0\.0\.1)') {
  Stop-Install 'adres plików musi zaczynać się od https://'
}
$dir = if ($env:HG_INSTALL_DIR) { $env:HG_INSTALL_DIR } else { Join-Path $env:USERPROFILE '.hypergrid\bin' }

$arch = $env:PROCESSOR_ARCHITECTURE
if ($env:PROCESSOR_ARCHITEW6432) { $arch = $env:PROCESSOR_ARCHITEW6432 }
switch ($arch) {
  'AMD64' { $target = 'windows-x64' }
  'ARM64' { $target = 'windows-x64' } # x64 emulation; a native build comes later.
  default { Stop-Install "nieobsługiwany procesor: $arch" }
}

function Get-Text([string]$Uri) {
  $content = (Invoke-WebRequest -UseBasicParsing -Uri $Uri).Content
  if ($content -is [byte[]]) { return [Text.Encoding]::UTF8.GetString($content) }
  return $content
}

$tmp = Join-Path ([IO.Path]::GetTempPath()) ("hg-install-" + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmp | Out-Null
try {
  # SHA256SUMS lines: "<sha256>  <url>", the url absolute (GitHub Releases) or relative.
  if ($env:HG_VERSION) {
    $pinned = $env:HG_VERSION.TrimStart('v')
    try {
      $sums = Get-Text "$base/v$pinned/SHA256SUMS"
    } catch {
      $sums = Get-Text "https://github.com/HyperGridCloud/cli/releases/download/cli-v$pinned/SHA256SUMS"
    }
  } else {
    $sums = Get-Text "$base/SHA256SUMS"
  }
  $line = ($sums -split "`n") | Where-Object { $_.Trim() -match "[ /]hg-$target\.exe\.gz$" } | Select-Object -First 1
  if (-not $line) { Stop-Install "brak pliku dla $target" }
  $parts = $line.Trim() -split '\s+'
  $want = $parts[0].ToLower()
  $url = if ($parts[1] -match '^https://') { $parts[1] } else { "$base/" + $parts[1] }

  Write-Host "Pobieram HyperGrid CLI ($target)…"
  $gz = Join-Path $tmp 'hg.exe.gz'
  Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $gz
  $got = (Get-FileHash -Algorithm SHA256 -Path $gz).Hash.ToLower()
  if ($got -ne $want) { Stop-Install 'suma kontrolna się nie zgadza (plik uszkodzony albo podmieniony); nic nie zainstalowałem' }

  $exe = Join-Path $tmp 'hg.exe'
  $in = [IO.File]::OpenRead($gz)
  $out = [IO.File]::Create($exe)
  try {
    $unzip = New-Object IO.Compression.GZipStream($in, [IO.Compression.CompressionMode]::Decompress)
    $unzip.CopyTo($out)
    $unzip.Dispose()
  } finally {
    $out.Dispose()
    $in.Dispose()
  }

  $env:HG_NO_UPDATE_CHECK = '1'
  $version = (& $exe --version).Trim()
  if ($LASTEXITCODE -ne 0) { Stop-Install 'pobrany plik się nie uruchamia' }

  New-Item -ItemType Directory -Force -Path $dir | Out-Null
  $dest = Join-Path $dir 'hg.exe'
  # A running hg.exe cannot be overwritten, but it can be renamed.
  if (Test-Path $dest) {
    Remove-Item "$dest.old" -Force -ErrorAction SilentlyContinue
    Move-Item $dest "$dest.old" -Force
  }
  Move-Item $exe $dest -Force
  Remove-Item "$dest.old" -Force -ErrorAction SilentlyContinue
  Write-Host "✔ Zainstalowano hg $version w $dest" -ForegroundColor Green

  if (-not $env:HG_NO_MODIFY_PATH) {
    $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
    $parts = @($userPath -split ';' | Where-Object { $_ })
    if ($parts -notcontains $dir) {
      [Environment]::SetEnvironmentVariable('Path', (($parts + $dir) -join ';'), 'User')
      $env:Path = "$env:Path;$dir"
      Write-Host "Dopisałem $dir do PATH użytkownika. Nowe okna terminala znajdą hg same."
    }
  }
  Write-Host ''
  Write-Host 'Na początek: hg login'
} finally {
  Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
}
