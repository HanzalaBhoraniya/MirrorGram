#Requires -Version 5.1
<#
.SYNOPSIS
  Zero-friction 1-line installer for MirrorGram CLI on Windows (no Administrator UAC required).
.EXAMPLE
  irm https://mirrorgram.vercel.app/install.ps1 | iex
#>

$ErrorActionPreference = 'Stop'

# Ensure TLS 1.2+ on Windows PowerShell 5.1
try {
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 -bor [Net.SecurityProtocolType]::Tls13
} catch {
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
}

$RepoOwner = 'HanzalaBhoraniya'
$RepoName = 'MirrorGram'
$ReleaseApiUrl = "https://api.github.com/repos/$RepoOwner/$RepoName/releases/latest"
$Headers = @{
  'Accept'     = 'application/vnd.github+json'
  'User-Agent' = 'MirrorGram-Installer-Windows/1.0'
}

# 1. Detect CPU architecture
$RawArch = $env:PROCESSOR_ARCHITECTURE
if (-not $RawArch) {
  try {
    $RawArch = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString()
  } catch {
    $RawArch = 'AMD64'
  }
}

switch ($RawArch.ToUpperInvariant()) {
  'AMD64' { $AssetName = 'mirrorgram-windows-x64.exe' }
  'X64'   { $AssetName = 'mirrorgram-windows-x64.exe' }
  'ARM64' {
    Write-Host 'Detected Windows ARM64 — installing x64 binary (runs via Windows x64 emulation).' -ForegroundColor Yellow
    $AssetName = 'mirrorgram-windows-x64.exe'
  }
  default {
    throw "Unsupported Windows architecture '$RawArch'. MirrorGram prebuilt binaries require 64-bit Windows (x64)."
  }
}

Write-Host ''
Write-Host 'MirrorGram CLI Installer (Windows)' -ForegroundColor Cyan
Write-Host "Fetching latest release metadata from GitHub ($RepoOwner/$RepoName)..." -ForegroundColor DarkGray

$Release = Invoke-RestMethod -Uri $ReleaseApiUrl -Headers $Headers
if (-not $Release -or -not $Release.tag_name) {
  throw 'Failed to read latest release tag from GitHub Releases API.'
}

$TagName = [string]$Release.tag_name
$BinaryAsset = $Release.assets | Where-Object { $_.name -eq $AssetName } | Select-Object -First 1
$SumsAsset = $Release.assets | Where-Object { $_.name -eq 'SHA256SUMS.txt' } | Select-Object -First 1

if (-not $BinaryAsset -or -not $BinaryAsset.browser_download_url) {
  throw "Release $TagName does not include the expected asset '$AssetName'."
}

# 2. Prepare user-local install directory (%LOCALAPPDATA%\MirrorGram\bin)
if (-not $env:LOCALAPPDATA) {
  throw 'LOCALAPPDATA environment variable is not set.'
}
$InstallDir = Join-Path $env:LOCALAPPDATA 'MirrorGram\bin'
if (-not (Test-Path -LiteralPath $InstallDir)) {
  New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
}

$TargetExe = Join-Path $InstallDir 'mirrorgram.exe'
$TempExe = Join-Path $InstallDir "mirrorgram.exe.tmp.$PID"
$TempSums = Join-Path $InstallDir "SHA256SUMS.txt.tmp.$PID"

try {
  # 3. Download binary & verify SHA-256 against SHA256SUMS.txt
  Write-Host "Downloading $AssetName ($TagName)..." -ForegroundColor Cyan
  Invoke-WebRequest -Uri $BinaryAsset.browser_download_url -OutFile $TempExe -Headers $Headers -UseBasicParsing

  if (-not (Test-Path -LiteralPath $TempExe) -or (Get-Item -LiteralPath $TempExe).Length -le 0) {
    throw "Downloaded binary '$AssetName' is empty."
  }

  if ($SumsAsset -and $SumsAsset.browser_download_url) {
    Write-Host 'Verifying SHA-256 checksum against SHA256SUMS.txt...' -ForegroundColor DarkGray
    Invoke-WebRequest -Uri $SumsAsset.browser_download_url -OutFile $TempSums -Headers $Headers -UseBasicParsing
    $SumsLines = Get-Content -LiteralPath $TempSums -Encoding UTF8

    $ExpectedHash = $null
    foreach ($Line in $SumsLines) {
      $Trimmed = $Line.Trim()
      if (-not $Trimmed -or $Trimmed.StartsWith('#')) { continue }
      if ($Trimmed -match '^([a-fA-F0-9]{64})\s+\*?(.+)$') {
        $FileEntry = [System.IO.Path]::GetFileName($Matches[2].Trim())
        if ($FileEntry -eq $AssetName) {
          $ExpectedHash = $Matches[1].ToLowerInvariant()
          break
        }
      }
    }

    if (-not $ExpectedHash) {
      throw "Could not find checksum entry for '$AssetName' in SHA256SUMS.txt."
    }

    $ActualHash = (Get-FileHash -LiteralPath $TempExe -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($ActualHash -ne $ExpectedHash) {
      throw "SHA-256 verification failed for $AssetName (expected $ExpectedHash, got $ActualHash)."
    }
    Write-Host "SHA-256 verified ($($ActualHash.Substring(0, 16))...)." -ForegroundColor Green
  } else {
    Write-Host 'Warning: SHA256SUMS.txt not attached to this release; skipping checksum verification.' -ForegroundColor Yellow
  }

  # Atomic swap (rename existing locked exe to .old if necessary)
  if (Test-Path -LiteralPath $TargetExe) {
    $OldExe = "$TargetExe.old"
    if (Test-Path -LiteralPath $OldExe) {
      Remove-Item -LiteralPath $OldExe -Force -ErrorAction SilentlyContinue
    }
    Move-Item -LiteralPath $TargetExe -Destination $OldExe -Force
  }
  Move-Item -LiteralPath $TempExe -Destination $TargetExe -Force
} finally {
  if (Test-Path -LiteralPath $TempExe) {
    Remove-Item -LiteralPath $TempExe -Force -ErrorAction SilentlyContinue
  }
  if (Test-Path -LiteralPath $TempSums) {
    Remove-Item -LiteralPath $TempSums -Force -ErrorAction SilentlyContinue
  }
}

# 4. Append install directory to current User PATH (no Admin UAC required) and active session
$NormalizedInstallDir = $InstallDir.TrimEnd('\')
$CurrentUserPath = [Environment]::GetEnvironmentVariable('Path', 'User')
if (-not $CurrentUserPath) { $CurrentUserPath = '' }

$UserPathEntries = @($CurrentUserPath -split ';' | Where-Object { $_ -and $_.Trim() -ne '' })
$AlreadyInUserPath = $false
foreach ($Entry in $UserPathEntries) {
  if ($Entry.Trim().TrimEnd('\').Equals($NormalizedInstallDir, [System.StringComparison]::OrdinalIgnoreCase)) {
    $AlreadyInUserPath = $true
    break
  }
}

if (-not $AlreadyInUserPath) {
  $NewUserPath = if ($UserPathEntries.Count -gt 0) {
    ($UserPathEntries -join ';') + ';' + $NormalizedInstallDir
  } else {
    $NormalizedInstallDir
  }
  [Environment]::SetEnvironmentVariable('Path', $NewUserPath, 'User')
  Write-Host "Added $NormalizedInstallDir to your User PATH." -ForegroundColor Green
}

$SessionPathEntries = @($env:Path -split ';' | Where-Object { $_ -and $_.Trim() -ne '' })
$AlreadyInSessionPath = $false
foreach ($Entry in $SessionPathEntries) {
  if ($Entry.Trim().TrimEnd('\').Equals($NormalizedInstallDir, [System.StringComparison]::OrdinalIgnoreCase)) {
    $AlreadyInSessionPath = $true
    break
  }
}
if (-not $AlreadyInSessionPath) {
  $env:Path = "$NormalizedInstallDir;$env:Path"
}

# 5. Confirm installation and print installed version
Write-Host ''
Write-Host "MirrorGram $TagName installed successfully to $TargetExe!" -ForegroundColor Green
Write-Host 'Run `mirrorgram` to launch the interactive menu or `mirrorgram --help` for CLI usage.' -ForegroundColor DarkGray
& $TargetExe --version
