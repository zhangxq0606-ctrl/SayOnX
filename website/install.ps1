$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$Version = if ($env:SAYONX_VERSION) { $env:SAYONX_VERSION } else { 'v0.4.0' }
$Repo = 'zhangxq0606-ctrl/SayOnX'
$Asset = 'sayonx-win-x64.zip'
$ChecksumsName = 'SHA256SUMS.txt'
# 哈希清单与安装包只信任这两个官方通道；绝不从第三方镜像下载。
$OfficialSite = 'https://sayonx.captainxq.me'
$GitHubUrl = "https://github.com/$Repo/releases/download/$Version"
# 非官方镜像（仅供官方通道全部失败时人工参考，脚本不会自动使用，且经其下载的包一律无法通过脚本校验流程，除非哈希清单来自官方通道）。
$UnofficialMirrorPrefix = 'https://ghfast.top/'
$InstallDir = if ($env:SAYONX_INSTALL_DIR) { $env:SAYONX_INSTALL_DIR } else { Join-Path $env:LOCALAPPDATA 'SayOnX' }

try {
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor 3072
} catch {}

$CurlExe = Get-Command curl.exe -ErrorAction SilentlyContinue

function Invoke-OfficialDownload {
  param([string]$FileName, [string]$OutPath)
  $Urls = @(
    "$OfficialSite/dl/$Version/$FileName",
    "$GitHubUrl/$FileName"
  )
  foreach ($Url in $Urls) {
    Write-Host "Downloading $FileName from $Url ..."
    try {
      if ($CurlExe) {
        & $CurlExe.Source -fsSL --connect-timeout 15 --max-time 300 $Url -o $OutPath
        if ($LASTEXITCODE -ne 0) { throw "curl exited with $LASTEXITCODE" }
      } else {
        Invoke-WebRequest -Uri $Url -OutFile $OutPath -UseBasicParsing -TimeoutSec 300
      }
      if ((Get-Item -LiteralPath $OutPath).Length -gt 0) {
        return $true
      }
    } catch {
      Remove-Item -LiteralPath $OutPath -Force -ErrorAction SilentlyContinue
    }
  }
  return $false
}

function Get-ExpectedHash {
  param([string]$SumsPath, [string]$FileName)
  foreach ($Line in Get-Content -LiteralPath $SumsPath) {
    if ($Line -match '^([0-9a-fA-F]{64})\s+\*?(.+?)\s*$') {
      if ($Matches[2] -eq $FileName) {
        return $Matches[1].ToUpperInvariant()
      }
    }
  }
  return $null
}

$TempRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("sayonx-install-" + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $TempRoot -Force | Out-Null

try {
  # ---- Step 1: fetch the checksum manifest from official channels only ----
  $SumsPath = Join-Path $TempRoot $ChecksumsName
  if (-not (Invoke-OfficialDownload -FileName $ChecksumsName -OutPath $SumsPath)) {
    throw @"
无法从官方通道获取 $ChecksumsName（尝试过 $OfficialSite 与 github.com）。
为防供应链投毒，本脚本拒绝在无校验清单的情况下安装；请稍后重试或手动下载校验。
"@
  }

  # ---- Step 2: obtain the zip ----
  $ZipPath = Join-Path $TempRoot $Asset
  if ($env:SAYONX_INSTALL_ZIP -and (Test-Path -LiteralPath $env:SAYONX_INSTALL_ZIP)) {
    Write-Host "Using local zip: $($env:SAYONX_INSTALL_ZIP)"
    Copy-Item -LiteralPath $env:SAYONX_INSTALL_ZIP -Destination $ZipPath -Force
  } elseif ($env:SAYONX_INSTALL_URL) {
    Write-Host "Downloading from user-specified URL: $($env:SAYONX_INSTALL_URL)"
    if ($CurlExe) {
      & $CurlExe.Source -fsSL --connect-timeout 15 --max-time 300 $env:SAYONX_INSTALL_URL -o $ZipPath
      if ($LASTEXITCODE -ne 0) { throw "curl exited with $LASTEXITCODE" }
    } else {
      Invoke-WebRequest -Uri $env:SAYONX_INSTALL_URL -OutFile $ZipPath -UseBasicParsing -TimeoutSec 300
    }
  } else {
    if (-not (Invoke-OfficialDownload -FileName $Asset -OutPath $ZipPath)) {
      Write-Host ''
      Write-Host '官方通道（官网与 github.com）均下载失败。'
      Write-Host "可手动下载 $Asset 后重跑：`$env:SAYONX_INSTALL_ZIP='<zip 路径>'; & install.ps1"
      Write-Host "或使用环境变量指定下载地址：`$env:SAYONX_INSTALL_URL='<url>'"
      Write-Host ''
      Write-Host "非官方镜像（无官方维护，仅作参考，风险自负）：$($UnofficialMirrorPrefix)https://github.com/$Repo/releases/download/$Version/$Asset"
      Write-Host '无论从哪里下载，本脚本都会先对包做官方 SHA-256 校验，校验不通过一律中止。'
      throw "未能从官方通道下载 $Asset ($Version)。"
    }
  }

  # ---- Step 3: verify SHA-256 before anything is extracted or executed ----
  $Expected = Get-ExpectedHash -SumsPath $SumsPath -FileName $Asset
  if (-not $Expected) {
    throw "$ChecksumsName 中没有 $Asset 的校验条目，已中止安装。"
  }
  $Actual = (Get-FileHash -LiteralPath $ZipPath -Algorithm SHA256).Hash.ToUpperInvariant()
  if ($Actual -ne $Expected) {
    throw @"
SHA-256 校验失败，安装包可能被篡改或下载损坏，已中止安装。
  期望: $Expected
  实际: $Actual
请勿手动绕过此校验；请重新从官方通道下载。
"@
  }
  Write-Host "SHA-256 verified OK ($Asset)"

  # ---- Step 4: install ----
  $StageDir = Join-Path $TempRoot 'stage'
  Expand-Archive -LiteralPath $ZipPath -DestinationPath $StageDir -Force

  $StageExt = Join-Path $StageDir 'extension'
  $StageHost = Join-Path $StageDir 'native-host'
  if (-not (Test-Path -LiteralPath (Join-Path $StageExt 'manifest.json')) -or -not (Test-Path -LiteralPath (Join-Path $StageHost 'install-win.ps1'))) {
    throw 'Downloaded archive layout is incomplete.'
  }

  $ExtTarget = Join-Path $InstallDir 'extension'
  $HostTarget = Join-Path $InstallDir 'native-host'
  $IsUpgrade = Test-Path -LiteralPath $ExtTarget

  Get-Process -Name 'sayonx-host' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue

  New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
  if (Test-Path -LiteralPath $ExtTarget) { Remove-Item -LiteralPath $ExtTarget -Recurse -Force }
  if (Test-Path -LiteralPath $HostTarget) { Remove-Item -LiteralPath $HostTarget -Recurse -Force }

  Copy-Item -LiteralPath $StageExt -Destination $ExtTarget -Recurse -Force
  Copy-Item -LiteralPath $StageHost -Destination $HostTarget -Recurse -Force

  $LicenseSrc = Join-Path $StageDir 'LICENSE'
  if (Test-Path -LiteralPath $LicenseSrc) {
    Copy-Item -LiteralPath $LicenseSrc -Destination (Join-Path $InstallDir 'LICENSE') -Force
  }

  & (Join-Path $HostTarget 'install-win.ps1')

  Write-Host ''
  Write-Host "SayOnX $Version ready at: $InstallDir"

  if ($env:SAYONX_SKIP_GUI -ne '1') {
    try { Set-Clipboard -Value 'chrome://extensions' } catch {}
    if (-not $IsUpgrade) {
      Start-Process explorer.exe -ArgumentList "/select,`"$ExtTarget`""
    }
  }

  if ($IsUpgrade) {
    Write-Host 'Updated in place. Open chrome://extensions (already copied) and click reload on SayOnX.'
  } else {
    Write-Host 'Next (first time only):'
    Write-Host '  1. Paste chrome://extensions in Chrome/Edge (already copied to clipboard) and enable Developer mode.'
    Write-Host '  2. Drag the highlighted "extension" folder from Explorer into the extensions page.'
  }
} finally {
  Remove-Item -LiteralPath $TempRoot -Recurse -Force -ErrorAction SilentlyContinue
}
