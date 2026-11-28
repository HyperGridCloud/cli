# HyperGrid CLI (hg) installer for Windows.
#
#   irm https://get.hypergrid.pl/cli.ps1 | iex
#
# This file is ASCII on purpose. GitHub Pages cannot send "charset=utf-8" for .ps1,
# and Windows PowerShell 5.1 then reads UTF-8 as Latin-1 (Polish letters break; a BOM
# breaks the first command instead). So it fetches the real installer, install.ps1,
# as raw bytes and decodes it as UTF-8 itself.
& {
  $ProgressPreference = 'SilentlyContinue'
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
  $base = if ($env:HG_INSTALL_BASE) { $env:HG_INSTALL_BASE.TrimEnd('/') } else { 'https://get.hypergrid.pl/cli' }
  $bytes = (Invoke-WebRequest -UseBasicParsing -Uri "$base/install.ps1").RawContentStream.ToArray()
  $start = if ($bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF) { 3 } else { 0 }
  Invoke-Expression ([Text.Encoding]::UTF8.GetString($bytes, $start, $bytes.Length - $start))
}
