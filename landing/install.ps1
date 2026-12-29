#Requires -Version 5.1
<#
.SYNOPSIS
  Zero-friction 1-line installer for MirrorGram CLI on Windows (no Administrator UAC required).
.EXAMPLE
  irm https://mirrorgram.vercel.app/w | iex
#>

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

# Editable Spotlight Sweep settings (pure ASCII source - glyphs constructed at runtime)
$GlyphDash  = [char]0x2014
$GlyphDot   = [char]0x00B7
$GlyphFill  = [char]0x2501
$GlyphKnob  = [char]0x25CF
$GlyphWire  = [char]0x2500
$GlyphCheck = [char]0x2713

$CreditUtf8         = "MirrorGram $GlyphDash crafted by Hanzala Bhoraniya"
$CreditCompact      = "MirrorGram $GlyphDot Hanzala Bhoraniya"
$CreditAscii        = 'MirrorGram - crafted by Hanzala Bhoraniya'
$CreditAsciiCompact = 'MirrorGram - Hanzala Bhoraniya'
$EnableOscProgress  = $true

$Esc = [char]27
$Bel = [char]7

# Ensure TLS 1.2+ on Windows PowerShell 5.1
try {
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 -bor [Net.SecurityProtocolType]::Tls13
} catch {
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
}

$RepoOwner = 'HanzalaBhoraniya'
$RepoName = 'MirrorGram'
$ReleaseApiUrl = "https://api.github.com/repos/$RepoOwner/$RepoName/releases/latest"
$ReleasesListApiUrl = "https://api.github.com/repos/$RepoOwner/$RepoName/releases?per_page=15"
$ReleasesPageUrl = "https://github.com/$RepoOwner/$RepoName/releases"
$Headers = @{
  'Accept'     = 'application/vnd.github+json'
  'User-Agent' = 'MirrorGram-Installer-Windows/1.0'
}

# Detect interactive console, VT/truecolor support, and OSC 9;4 support
$IsRedirected = $false
try {
  $IsRedirected = [Console]::IsOutputRedirected
} catch {
  $IsRedirected = $false
}

$NoColor = $false
if ($env:NO_COLOR -and $env:NO_COLOR.Length -gt 0) {
  $NoColor = $true
}

$SupportsVt = $false
if (-not $IsRedirected -and -not $NoColor -and $env:TERM -ne 'dumb') {
  if ($env:WT_SESSION) {
    $SupportsVt = $true
  } elseif ($PSVersionTable.PSVersion.Major -ge 7 -and $Host.UI -and $Host.UI.SupportsVirtualTerminal) {
    $SupportsVt = $true
  } elseif ($env:KITTY_WINDOW_ID -or $env:TERM_PROGRAM -in @('ghostty', 'kitty', 'iTerm.app', 'WezTerm')) {
    $SupportsVt = $true
  }
}

$SupportsOsc = $false
if ($EnableOscProgress -and -not $IsRedirected -and $env:TERM -ne 'dumb') {
  if ($env:WT_SESSION -or $env:KITTY_WINDOW_ID -or $env:TERM_PROGRAM -in @('ghostty', 'kitty', 'iTerm.app', 'WezTerm')) {
    $SupportsOsc = $true
  }
}

function Send-OscProgress {
  param(
    [int]$State,
    [int]$Value
  )
  if ($SupportsOsc) {
    [Console]::Write("$Esc]9;4;$State;$Value$Bel")
  }
}

function Get-TermCols {
  $Cols = 80
  try {
    if ($Host.UI -and $Host.UI.RawUI -and $Host.UI.RawUI.WindowSize.Width -gt 0) {
      $Cols = [int]$Host.UI.RawUI.WindowSize.Width
    }
  } catch {
    $Cols = 80
  }
  if ($Cols -lt 24) { $Cols = 24 }
  return $Cols
}

function Get-HttpErrorInfo {
  param($ErrorRecord)

  $StatusCode = $null
  $BodyMessage = ''
  $Ex = $ErrorRecord.Exception

  if ($Ex -and $Ex.Response) {
    try {
      $StatusCode = [int]$Ex.Response.StatusCode
    } catch {}
    try {
      if ($ErrorRecord.ErrorDetails -and $ErrorRecord.ErrorDetails.Message) {
        $Parsed = $ErrorRecord.ErrorDetails.Message | ConvertFrom-Json -ErrorAction SilentlyContinue
        if ($Parsed -and $Parsed.message) {
          $BodyMessage = [string]$Parsed.message
        }
      } elseif ($Ex.Response.PSObject.Methods['GetResponseStream']) {
        $Stream = $Ex.Response.GetResponseStream()
        if ($Stream) {
          $Reader = New-Object System.IO.StreamReader($Stream)
          $RawBody = $Reader.ReadToEnd()
          $Reader.Dispose()
          $Parsed = $RawBody | ConvertFrom-Json -ErrorAction SilentlyContinue
          if ($Parsed -and $Parsed.message) {
            $BodyMessage = [string]$Parsed.message
          }
        }
      }
    } catch {}
  }

  return [PSCustomObject]@{
    StatusCode  = $StatusCode
    BodyMessage = $BodyMessage
    RawMessage  = if ($Ex) { [string]$Ex.Message } else { [string]$ErrorRecord }
  }
}

function Format-HttpFailureMessage {
  param(
    [string]$Context,
    [string]$Url,
    $ErrorRecord
  )

  $Info = Get-HttpErrorInfo -ErrorRecord $ErrorRecord
  $Code = $Info.StatusCode
  $ApiMsg = $Info.BodyMessage
  $Suffix = if ($ApiMsg) { ": $ApiMsg" } else { '' }

  if ($Code -eq 404) {
    return "$Context failed with HTTP 404 (Not Found) at $Url. No published GitHub Release or matching file was found yet - check $ReleasesPageUrl."
  }
  if ($Code -eq 429 -or ($Code -eq 403 -and $ApiMsg -match 'rate limit')) {
    return "$Context failed with HTTP $Code (GitHub API rate limit exceeded$Suffix). Please wait a few minutes and retry, or download manually from $ReleasesPageUrl."
  }
  if ($Code -eq 403) {
    return "$Context failed with HTTP 403 (Forbidden$Suffix) at $Url. Check $ReleasesPageUrl."
  }
  if ($Code) {
    return "$Context failed with HTTP $Code$Suffix at $Url. Visit $ReleasesPageUrl to verify available releases."
  }
  return "$Context failed due to a network error while contacting $Url ($($Info.RawMessage)). Check your internet connection and retry."
}

function Write-SpotlightFrame {
  param(
    [int64]$Downloaded,
    [int64]$Total,
    [double]$SpeedMbs,
    [double]$ElapsedSec,
    [string]$State,
    [int]$FrameIndex,
    [bool]$FirstDraw
  )

  $CSky     = "$Esc[38;2;42;171;238m"
  $CEdge    = "$Esc[1;38;2;244;244;245m"
  $CDimText = "$Esc[38;2;90;94;102m"
  $CDimWire = "$Esc[38;2;63;63;70m"
  $COk      = "$Esc[38;2;34;197;94m"
  $CReset   = "$Esc[0m"

  $TermCols = Get-TermCols
  $CreditText = if ($TermCols -lt 64) { $CreditCompact } else { $CreditUtf8 }

  $DlMb = [Math]::Round($Downloaded / 1048576.0, 1).ToString('0.0', [System.Globalization.CultureInfo]::InvariantCulture)
  $TotMb = ''
  if ($Total -gt 0) {
    $TotMb = [Math]::Round($Total / 1048576.0, 1).ToString('0.0', [System.Globalization.CultureInfo]::InvariantCulture)
  }

  $Right1 = ''
  $Right2 = ''
  $SuffixPlain = ''
  $SuffixColored = ''

  if ($State -eq 'done') {
    $SecStr = [Math]::Max(0.1, $ElapsedSec).ToString('0.0', [System.Globalization.CultureInfo]::InvariantCulture)
    $SuffixPlain = " $GlyphCheck"
    $SuffixColored = " $COk$GlyphCheck$CReset"
    if ($TermCols -lt 52) {
      $Right1 = "  100% $GlyphDot $DlMb MB"
    } else {
      $Right1 = "  100% $GlyphDot $DlMb MB in ${SecStr}s"
    }
    $Right2 = "  $DlMb MB"
  } elseif ($State -eq 'indeterminate') {
    if ($TermCols -lt 48) {
      $Right1 = "  $DlMb MB"
      $Right2 = ''
    } else {
      $Right1 = "  $DlMb MB downloaded"
      $Right2 = "  $DlMb MB"
    }
  } else {
    $Pct = 0
    if ($Total -gt 0) {
      $Pct = [int][Math]::Floor(($Downloaded * 100.0) / $Total)
      if ($Pct -gt 99) { $Pct = 99 }
      if ($Pct -lt 0) { $Pct = 0 }
    }
    $PctStr = $Pct.ToString().PadLeft(3)
    $SpdStr = $SpeedMbs.ToString('0.0', [System.Globalization.CultureInfo]::InvariantCulture).PadLeft(4)
    if ($TermCols -lt 48) {
      $Right1 = "  $PctStr%"
      $Right2 = "  $DlMb/${TotMb}M"
    } else {
      $Right1 = "  $PctStr% $GlyphDot $SpdStr MB/s"
      $Right2 = "  $DlMb / $TotMb MB"
    }
  }

  $MaxCredit = $TermCols - $Right1.Length - $SuffixPlain.Length - 1
  if ($MaxCredit -lt 8) { $MaxCredit = 8 }
  if ($CreditText.Length -gt $MaxCredit) {
    $CreditText = $CreditText.Substring(0, $MaxCredit)
  }
  $CreditLen = $CreditText.Length

  $Line1Credit = ''
  if ($State -eq 'done') {
    $Line1Credit = "$CEdge$CreditText$CReset$SuffixColored"
  } elseif ($State -eq 'indeterminate') {
    $WaveW = [Math]::Min(7, $CreditLen)
    $Travel = $CreditLen - $WaveW
    $WaveStart = 0
    $Dir = 1
    if ($Travel -gt 0) {
      $Period = $Travel * 2
      $Phase = $FrameIndex % $Period
      if ($Phase -le $Travel) {
        $WaveStart = $Phase
        $Dir = 1
      } else {
        $WaveStart = $Period - $Phase
        $Dir = -1
      }
    }
    $Pre = $CreditText.Substring(0, $WaveStart)
    $Mid = $CreditText.Substring($WaveStart, $WaveW)
    $Post = $CreditText.Substring($WaveStart + $WaveW)
    if ($WaveW -gt 1) {
      if ($Dir -eq 1) {
        $MidColored = $CSky + $Mid.Substring(0, $WaveW - 1) + $CEdge + $Mid.Substring($WaveW - 1, 1) + $CReset
      } else {
        $MidColored = $CEdge + $Mid.Substring(0, 1) + $CSky + $Mid.Substring(1) + $CReset
      }
    } else {
      $MidColored = "$CEdge$Mid$CReset"
    }
    $Line1Credit = "$CDimText$Pre$CReset$MidColored$CDimText$Post$CReset"
  } else {
    $LitLen = 0
    if ($Total -gt 0) {
      $LitLen = [int][Math]::Floor(($Downloaded * 1.0 * $CreditLen) / $Total)
      if ($LitLen -gt $CreditLen) { $LitLen = $CreditLen }
      if ($LitLen -lt 0) { $LitLen = 0 }
    }
    if ($LitLen -le 0) {
      $Line1Credit = "$CDimText$CreditText$CReset"
    } elseif ($LitLen -eq 1) {
      $Line1Credit = $CEdge + $CreditText.Substring(0, 1) + $CReset + $CDimText + $CreditText.Substring(1) + $CReset
    } else {
      $BodyLen = $LitLen - 1
      $Line1Credit = $CSky + $CreditText.Substring(0, $BodyLen) + $CEdge + $CreditText.Substring($BodyLen, 1) + $CReset + $CDimText + $CreditText.Substring($LitLen) + $CReset
    }
  }

  $TrackW = $CreditLen
  $MaxTrack = $TermCols - $Right2.Length - 1
  if ($TrackW -gt $MaxTrack) { $TrackW = $MaxTrack }
  if ($TrackW -gt 48) { $TrackW = 48 }
  if ($TrackW -lt 12) {
    $TrackW = 12
    if (($TrackW + $Right2.Length + 1) -gt $TermCols) {
      $Right2 = ''
    }
  }

  $Line2Track = ''
  if ($State -eq 'done') {
    $Line2Track = $CSky + (New-Object string($GlyphFill, $TrackW)) + $CReset
  } elseif ($State -eq 'indeterminate') {
    $SegW = [Math]::Max(3, [Math]::Min(8, [int][Math]::Floor($TrackW / 4)))
    if ($SegW -ge $TrackW) { $SegW = $TrackW - 1 }
    $TTravel = $TrackW - $SegW
    $TPos = 0
    if ($TTravel -gt 0) {
      $TPeriod = $TTravel * 2
      $TPhase = $FrameIndex % $TPeriod
      if ($TPhase -le $TTravel) { $TPos = $TPhase } else { $TPos = $TPeriod - $TPhase }
    }
    $TAfter = $TrackW - $TPos - $SegW
    $Line2Track = $CDimWire + (New-Object string($GlyphWire, $TPos)) + $CSky + (New-Object string($GlyphFill, $SegW)) + $CDimWire + (New-Object string($GlyphWire, $TAfter)) + $CReset
  } else {
    $Filled = 0
    if ($Total -gt 0) {
      $Filled = [int][Math]::Floor(($Downloaded * 1.0 * $TrackW) / $Total)
      if ($Filled -gt $TrackW) { $Filled = $TrackW }
      if ($Filled -lt 0) { $Filled = 0 }
    }
    if ($Filled -le 0) {
      $Line2Track = $CEdge + $GlyphKnob + $CReset + $CDimWire + (New-Object string($GlyphWire, ($TrackW - 1))) + $CReset
    } elseif ($Filled -ge $TrackW) {
      $Line2Track = $CSky + (New-Object string($GlyphFill, $TrackW)) + $CReset
    } else {
      $FLen = $Filled - 1
      $RLen = $TrackW - $Filled
      $Line2Track = $CSky + (New-Object string($GlyphFill, $FLen)) + $CEdge + $GlyphKnob + $CReset + $CDimWire + (New-Object string($GlyphWire, $RLen)) + $CReset
    }
  }

  $Prefix = if ($FirstDraw) { '' } else { "$Esc[2A`r" }
  $Line1 = "$Prefix$Line1Credit$CDimText$Right1$CReset$Esc[K"
  $Line2 = "`r$Line2Track$CDimText$Right2$CReset$Esc[K"
  [Console]::Write("$Line1`n$Line2`n")
}

function Write-LegacyAsciiLine {
  param(
    [int64]$Downloaded,
    [int64]$Total,
    [double]$SpeedMbs,
    [double]$ElapsedSec,
    [bool]$Done
  )

  $TermCols = Get-TermCols
  $Label = if ($TermCols -lt 64) { $CreditAsciiCompact } else { $CreditAscii }
  $DlMb = [Math]::Round($Downloaded / 1048576.0, 1).ToString('0.0', [System.Globalization.CultureInfo]::InvariantCulture)

  if ($Done) {
    $SecStr = [Math]::Max(0.1, $ElapsedSec).ToString('0.0', [System.Globalization.CultureInfo]::InvariantCulture)
    $Out = "$Label - 100% ($DlMb MB in ${SecStr}s)"
    if ($Out.Length -ge $TermCols) { $Out = $Out.Substring(0, $TermCols - 1) }
    [Console]::Write("`r" + $Out.PadRight($TermCols - 1) + "`n")
    return
  }

  $BarW = 16
  if ($TermCols -lt 60) { $BarW = 10 }
  if ($Total -gt 0) {
    $Pct = [int][Math]::Floor(($Downloaded * 100.0) / $Total)
    if ($Pct -gt 99) { $Pct = 99 }
    $Filled = [int][Math]::Floor(($Downloaded * 1.0 * $BarW) / $Total)
    if ($Filled -ge $BarW) { $Filled = $BarW - 1 }
    if ($Filled -lt 0) { $Filled = 0 }
    $Bar = (New-Object string('=', $Filled)) + '>' + (New-Object string('-', ($BarW - $Filled - 1)))
    $SpdStr = $SpeedMbs.ToString('0.0', [System.Globalization.CultureInfo]::InvariantCulture)
    $Out = "$Label [$Bar] $Pct% $SpdStr MB/s"
  } else {
    $Out = "$Label - $DlMb MB downloaded"
  }
  if ($Out.Length -ge $TermCols) { $Out = $Out.Substring(0, $TermCols - 1) }
  [Console]::Write("`r" + $Out.PadRight($TermCols - 1))
}

function Invoke-SpotlightDownload {
  param(
    [string]$Url,
    [string]$DestPath,
    [int64]$ExpectedSize
  )

  $Request = $null
  $Response = $null
  $RespStream = $null
  $FileStream = $null
  $CursorHidden = $false
  $Stopwatch = [System.Diagnostics.Stopwatch]::StartNew()

  try {
    $Request = [System.Net.HttpWebRequest]::Create($Url)
    $Request.Method = 'GET'
    $Request.AllowAutoRedirect = $true
    $Request.UserAgent = 'MirrorGram-Installer-Windows/1.0'
    $Request.Accept = '*/*'
    $Request.Timeout = 30000
    $Request.ReadWriteTimeout = 30000

    $Response = $Request.GetResponse()
    $TotalBytes = $ExpectedSize
    if ($TotalBytes -le 0 -and $Response.ContentLength -gt 0) {
      $TotalBytes = [int64]$Response.ContentLength
    }

    $RespStream = $Response.GetResponseStream()
    $FileStream = New-Object System.IO.FileStream(
      $DestPath,
      [System.IO.FileMode]::Create,
      [System.IO.FileAccess]::Write,
      [System.IO.FileShare]::None
    )

    $Buffer = New-Object byte[] 65536
    [int64]$Downloaded = 0
    [int64]$LastBytes = 0
    $LastDrawMs = -200
    $SmoothSpeed = 0.0
    $Frame = 0
    $FirstDraw = $true

    if ($SupportsVt) {
      try {
        [Console]::CursorVisible = $false
        $CursorHidden = $true
      } catch {}
    }

    while ($true) {
      $BytesRead = $RespStream.Read($Buffer, 0, $Buffer.Length)
      if ($BytesRead -le 0) { break }
      $FileStream.Write($Buffer, 0, $BytesRead)
      $Downloaded += $BytesRead

      $NowMs = $Stopwatch.ElapsedMilliseconds
      $DtMs = $NowMs - $LastDrawMs
      if ($DtMs -ge 100 -or $FirstDraw) {
        if ($LastDrawMs -ge 0 -and $DtMs -gt 0) {
          $InstSpeed = (($Downloaded - $LastBytes) / 1048576.0) / ($DtMs / 1000.0)
          if ($InstSpeed -lt 0) { $InstSpeed = 0.0 }
          if ($SmoothSpeed -le 0.0) {
            $SmoothSpeed = $InstSpeed
          } else {
            $SmoothSpeed = ($SmoothSpeed * 0.6) + ($InstSpeed * 0.4)
          }
        }
        $LastBytes = $Downloaded
        $LastDrawMs = $NowMs

        if ($SupportsVt) {
          if ($TotalBytes -gt 0) {
            $Pct = [int][Math]::Floor(($Downloaded * 100.0) / $TotalBytes)
            if ($Pct -gt 99) { $Pct = 99 }
            Send-OscProgress -State 1 -Value $Pct
            Write-SpotlightFrame -Downloaded $Downloaded -Total $TotalBytes -SpeedMbs $SmoothSpeed -ElapsedSec $Stopwatch.Elapsed.TotalSeconds -State 'progress' -FrameIndex $Frame -FirstDraw $FirstDraw
          } else {
            Send-OscProgress -State 3 -Value 0
            Write-SpotlightFrame -Downloaded $Downloaded -Total 0 -SpeedMbs $SmoothSpeed -ElapsedSec $Stopwatch.Elapsed.TotalSeconds -State 'indeterminate' -FrameIndex $Frame -FirstDraw $FirstDraw
          }
          $FirstDraw = $false
        } elseif (-not $IsRedirected) {
          if ($TotalBytes -gt 0) {
            $Pct = [int][Math]::Floor(($Downloaded * 100.0) / $TotalBytes)
            if ($Pct -gt 99) { $Pct = 99 }
            Send-OscProgress -State 1 -Value $Pct
          } else {
            Send-OscProgress -State 3 -Value 0
          }
          Write-LegacyAsciiLine -Downloaded $Downloaded -Total $TotalBytes -SpeedMbs $SmoothSpeed -ElapsedSec $Stopwatch.Elapsed.TotalSeconds -Done $false
          $FirstDraw = $false
        }
        $Frame++
      }
    }

    $FileStream.Flush()
    $Stopwatch.Stop()
    $ElapsedSec = [Math]::Max(0.1, $Stopwatch.Elapsed.TotalSeconds)
    $DlMb = [Math]::Round($Downloaded / 1048576.0, 1).ToString('0.0', [System.Globalization.CultureInfo]::InvariantCulture)

    if ($SupportsVt) {
      Write-SpotlightFrame -Downloaded $Downloaded -Total $Downloaded -SpeedMbs $SmoothSpeed -ElapsedSec $ElapsedSec -State 'done' -FrameIndex $Frame -FirstDraw $FirstDraw
    } elseif (-not $IsRedirected) {
      Write-LegacyAsciiLine -Downloaded $Downloaded -Total $Downloaded -SpeedMbs $SmoothSpeed -ElapsedSec $ElapsedSec -Done $true
    } else {
      $SecStr = $ElapsedSec.ToString('0.0', [System.Globalization.CultureInfo]::InvariantCulture)
      Write-Host "$CreditAscii - 100% ($DlMb MB in ${SecStr}s)"
    }
  } catch {
    Send-OscProgress -State 2 -Value 100
    throw
  } finally {
    if ($FileStream) { $FileStream.Dispose() }
    if ($RespStream) { $RespStream.Dispose() }
    if ($Response) { $Response.Close() }
    if ($CursorHidden) {
      try { [Console]::CursorVisible = $true } catch {}
    }
    Send-OscProgress -State 0 -Value 0
  }
}

try {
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
    'AMD64' {
      $AssetName = 'mirrorgram-windows-x64.exe'
      $ArchNorm = 'x64'
    }
    'X64' {
      $AssetName = 'mirrorgram-windows-x64.exe'
      $ArchNorm = 'x64'
    }
    'ARM64' {
      Write-Host 'Detected Windows ARM64 - installing x64 binary (runs via Windows x64 emulation).' -ForegroundColor Yellow
      $AssetName = 'mirrorgram-windows-x64.exe'
      $ArchNorm = 'arm64'
    }
    default {
      throw "Unsupported Windows architecture '$RawArch'. MirrorGram prebuilt binaries require 64-bit Windows (x64)."
    }
  }

  Write-Host ''
  Write-Host 'MirrorGram CLI Installer (Windows)' -ForegroundColor Cyan
  Write-Host "Fetching latest release metadata from GitHub ($RepoOwner/$RepoName)..." -ForegroundColor DarkGray

  $TagName = $null
  $BinaryAsset = $null
  $GzAsset = $null
  $SumsAsset = $null
  $LatestNotFound = $false
  $GzAssetName = "$AssetName.gz"

  try {
    $Release = Invoke-RestMethod -Uri $ReleaseApiUrl -Headers $Headers
    if ($Release -and $Release.tag_name) {
      $TagName = [string]$Release.tag_name
      $BinaryAsset = $Release.assets | Where-Object { $_.name -eq $AssetName } | Select-Object -First 1
      $GzAsset = $Release.assets | Where-Object { $_.name -eq $GzAssetName } | Select-Object -First 1
      $SumsAsset = $Release.assets | Where-Object { $_.name -eq 'SHA256SUMS.txt' } | Select-Object -First 1
    }
  } catch {
    $ErrInfo = Get-HttpErrorInfo -ErrorRecord $_
    if ($ErrInfo.StatusCode -eq 404) {
      $LatestNotFound = $true
    } else {
      throw (Format-HttpFailureMessage -Context 'Fetching latest release metadata' -Url $ReleaseApiUrl -ErrorRecord $_)
    }
  }

  # Fallback: if /releases/latest returned 404 or had no matching binary asset, scan /releases for the newest release containing $AssetName
  if (-not $BinaryAsset -or -not $BinaryAsset.browser_download_url) {
    Write-Host "Latest release did not contain '$AssetName'; checking recent releases..." -ForegroundColor Yellow
    try {
      $AllReleases = Invoke-RestMethod -Uri $ReleasesListApiUrl -Headers $Headers
    } catch {
      throw (Format-HttpFailureMessage -Context 'Querying GitHub releases list' -Url $ReleasesListApiUrl -ErrorRecord $_)
    }

    foreach ($Candidate in @($AllReleases)) {
      if (-not $Candidate -or $Candidate.draft -or -not $Candidate.assets) { continue }
      $MatchedAsset = $Candidate.assets | Where-Object { $_.name -eq $AssetName -and $_.browser_download_url } | Select-Object -First 1
      if ($MatchedAsset) {
        $TagName = [string]$Candidate.tag_name
        $BinaryAsset = $MatchedAsset
        $GzAsset = $Candidate.assets | Where-Object { $_.name -eq $GzAssetName -and $_.browser_download_url } | Select-Object -First 1
        $SumsAsset = $Candidate.assets | Where-Object { $_.name -eq 'SHA256SUMS.txt' } | Select-Object -First 1
        break
      }
    }
  }

  if (-not $BinaryAsset -or -not $BinaryAsset.browser_download_url) {
    if ($LatestNotFound) {
      throw "Fetching latest release metadata failed with HTTP 404 (Not Found) at $ReleaseApiUrl, and no published release in $ReleasesPageUrl contains '$AssetName' yet."
    }
    throw "Release $(if ($TagName) { $TagName } else { 'latest' }) does not contain a matching binary asset '$AssetName' for Windows ($RawArch), and no recent release provides it. Check available files at $ReleasesPageUrl."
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
  $TempGz = Join-Path $InstallDir "mirrorgram.exe.gz.tmp.$PID"
  $TempSums = Join-Path $InstallDir "SHA256SUMS.txt.tmp.$PID"

  try {
    # 3. Prefer compressed .gz archive when published; fall back cleanly to raw binary
    $DownloadedFromGz = $false
    if ($GzAsset -and $GzAsset.browser_download_url) {
      Write-Host "Downloading $GzAssetName ($TagName)..." -ForegroundColor Cyan
      [int64]$ExpectedGzSize = 0
      if ($GzAsset.size -and [int64]$GzAsset.size -gt 0) {
        $ExpectedGzSize = [int64]$GzAsset.size
      }
      try {
        Invoke-SpotlightDownload -Url $GzAsset.browser_download_url -DestPath $TempGz -ExpectedSize $ExpectedGzSize
        Write-Host "Decompressing $GzAssetName..." -ForegroundColor DarkGray
        $GzIn = $null
        $GzStream = $null
        $ExeOut = $null
        try {
          $GzIn = [System.IO.File]::OpenRead($TempGz)
          $GzStream = New-Object System.IO.Compression.GZipStream($GzIn, [System.IO.Compression.CompressionMode]::Decompress)
          $ExeOut = [System.IO.File]::Create($TempExe)
          $GzStream.CopyTo($ExeOut)
        } finally {
          if ($ExeOut) { $ExeOut.Dispose() }
          if ($GzStream) { $GzStream.Dispose() }
          if ($GzIn) { $GzIn.Dispose() }
        }
        if ((Test-Path -LiteralPath $TempExe) -and (Get-Item -LiteralPath $TempExe).Length -gt 0) {
          $DownloadedFromGz = $true
        }
      } catch {
        Write-Host "Compressed download failed ($($_.Exception.Message)); falling back to raw $AssetName..." -ForegroundColor Yellow
        if (Test-Path -LiteralPath $TempExe) {
          Remove-Item -LiteralPath $TempExe -Force -ErrorAction SilentlyContinue
        }
      }
    }

    if (-not $DownloadedFromGz) {
      Write-Host "Downloading $AssetName ($TagName)..." -ForegroundColor Cyan
      [int64]$ExpectedAssetSize = 0
      if ($BinaryAsset.size -and [int64]$BinaryAsset.size -gt 0) {
        $ExpectedAssetSize = [int64]$BinaryAsset.size
      }
      try {
        Invoke-SpotlightDownload -Url $BinaryAsset.browser_download_url -DestPath $TempExe -ExpectedSize $ExpectedAssetSize
      } catch {
        throw (Format-HttpFailureMessage -Context "Downloading $AssetName ($TagName)" -Url $BinaryAsset.browser_download_url -ErrorRecord $_)
      }
    }

    if (-not (Test-Path -LiteralPath $TempExe) -or (Get-Item -LiteralPath $TempExe).Length -le 0) {
      throw "Downloaded binary '$AssetName' is empty."
    }

    if ($SumsAsset -and $SumsAsset.browser_download_url) {
      Write-Host 'Verifying SHA-256 checksum against SHA256SUMS.txt...' -ForegroundColor DarkGray
      try {
        Invoke-WebRequest -Uri $SumsAsset.browser_download_url -OutFile $TempSums -Headers $Headers -UseBasicParsing
      } catch {
        throw (Format-HttpFailureMessage -Context "Downloading SHA256SUMS.txt ($TagName)" -Url $SumsAsset.browser_download_url -ErrorRecord $_)
      }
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
    if (Test-Path -LiteralPath $TempGz) {
      Remove-Item -LiteralPath $TempGz -Force -ErrorAction SilentlyContinue
    }
    if (Test-Path -LiteralPath $TempSums) {
      Remove-Item -LiteralPath $TempSums -Force -ErrorAction SilentlyContinue
    }
  }

  # Anonymous aggregate install ping (os, arch, version only; opt out via DO_NOT_TRACK=1 or MIRRORGRAM_NO_TELEMETRY=1)
  if ($env:DO_NOT_TRACK -ne '1' -and $env:MIRRORGRAM_NO_TELEMETRY -ne '1') {
    try {
      $StatsUrl = "https://mirrorgram-stats.mashkurabhoraniya5.workers.dev/install?os=win&arch=$ArchNorm&v=$([Uri]::EscapeDataString($TagName))"
      $null = Invoke-WebRequest -Uri $StatsUrl -Method Get -TimeoutSec 2 -UseBasicParsing -ErrorAction SilentlyContinue
    } catch {
      # Never fail installation if the telemetry ping is unreachable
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
} catch {
  Send-OscProgress -State 0 -Value 0
  Write-Host ''
  Write-Host "Error: $($_.Exception.Message)" -ForegroundColor Red
  $global:LASTEXITCODE = 1
  if ($MyInvocation.MyCommand.Path) {
    exit 1
  }
  return
}
