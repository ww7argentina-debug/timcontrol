<#
.SYNOPSIS
  WANG Control Windows 全生命周期一键管理工具（一键安装 / 一键迁移 / 一键升级 / 一键卸载 / 状态查询）
  适用于家庭物理 Windows 电脑及 Unraid Windows 虚拟机。

.EXAMPLE
  # 一键安装（管理员 PowerShell）：
  .\wangcontrol-win.ps1 install -RelayURL "wss://your-relay.example.com" -RelaySecret "RELAY_KEY" -AccessSecret "E2EE_KEY" -Name "Unraid-Win11-VM" -Group "Unraid VM"

  # 从旧版 TimControl 无损迁移到 WANG Control（保留所有密钥与中转配置）：
  .\wangcontrol-win.ps1 migrate

  # 以后随时在任意管理员 PowerShell 直接输入：
  wangcontrol-ctl upgrade
  wangcontrol-ctl status
  wangcontrol-ctl uninstall
#>
param(
    [Parameter(Position = 0)]
    [ValidateSet("install", "upgrade", "migrate", "uninstall", "status", "help")]
    [string]$Action = "help",

    [string]$Repo = "wwintj/wangcontrol",
    [string]$Token = "",
    [string]$RelayURL = "",
    [string]$RelaySecret = "",
    [string]$AccessSecret = "",
    [string]$Name = $env:COMPUTERNAME,
    [string]$Group = "Home LAN",
    [int]$LanPort = 17890,
    [switch]$Force,
    [switch]$Purge
)

$ErrorActionPreference = "Stop"

$InstallDir = "C:\Program Files\WangControl"
$ConfigDir  = "$env:ProgramData\WangControl"
$TargetExe  = Join-Path $InstallDir "wangcontrol-agent.exe"
$SelfScript = Join-Path $InstallDir "wangcontrol-win.ps1"
$CmdShim    = Join-Path $InstallDir "wangcontrol-ctl.cmd"
$ConfigPath = Join-Path $ConfigDir "agent.json"
$SvcName    = "WangControlAgent"

$LegacyInstallDir = "C:\Program Files\TimControl"
$LegacyConfigDir  = "$env:ProgramData\TimControl"
$LegacySvcName    = "TimControlAgent"

if ($Repo -eq "ww7argentina-debug/timcontrol" -or $Repo -eq "wwintj/timcontrol") {
    $Repo = "wwintj/wangcontrol"
}

function Assert-Admin {
    $p = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
    if (-not $p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        Write-Error "请使用「管理员身份」打开 PowerShell 执行此操作！"
        exit 1
    }
}

function Resolve-Token {
    if ($Token) { return $Token }
    if ($env:GITHUB_TOKEN) { return $env:GITHUB_TOKEN }
    if ($env:GH_TOKEN) { return $env:GH_TOKEN }
    foreach ($p in @($ConfigPath, (Join-Path $LegacyConfigDir "agent.json"))) {
        if (Test-Path $p) {
            try {
                $cfg = Get-Content $p -Raw | ConvertFrom-Json
                if ($cfg.github_token) { return $cfg.github_token }
            } catch {}
        }
    }
    return ""
}

function Migrate-LegacyWindowsConfig {
    New-Item -ItemType Directory -Force -Path $ConfigDir | Out-Null
    $legacyCfg = Join-Path $LegacyConfigDir "agent.json"
    if ((Test-Path $legacyCfg) -and (-not (Test-Path $ConfigPath))) {
        Write-Host "检测到旧版 TimControl 配置，正在无损迁移到 $ConfigDir ..." -ForegroundColor Cyan
        Copy-Item -Path $legacyCfg -Destination $ConfigPath -Force
        $raw = Get-Content -Path $ConfigPath -Raw -Encoding UTF8
        $raw = $raw -replace 'ww7argentina-debug/timcontrol', 'wwintj/wangcontrol'
        $raw = $raw -replace 'wwintj/timcontrol', 'wwintj/wangcontrol'
        [System.IO.File]::WriteAllText($ConfigPath, $raw, (New-Object System.Text.UTF8Encoding($false)))
    }
    $legacyTraffic = Join-Path $LegacyConfigDir "traffic.json"
    $newTraffic = Join-Path $ConfigDir "traffic.json"
    if ((Test-Path $legacyTraffic) -and (-not (Test-Path $newTraffic))) {
        Copy-Item -Path $legacyTraffic -Destination $newTraffic -Force
    }
}

function Cleanup-LegacyWindowsService {
    if (Get-Service -Name $LegacySvcName -ErrorAction SilentlyContinue) {
        Write-Host "停止并移除旧版 $LegacySvcName 服务..." -ForegroundColor Yellow
        Stop-Service -Name $LegacySvcName -Force -ErrorAction SilentlyContinue
        Start-Sleep -Seconds 2
        sc.exe delete $LegacySvcName | Out-Null
    }
    schtasks.exe /Delete /TN "TimControlTray" /F 2>$null | Out-Null
    Remove-NetFirewallRule -DisplayName "TimControl Agent LAN" -ErrorAction SilentlyContinue
    Remove-NetFirewallRule -DisplayName "TimControl Agent Discovery" -ErrorAction SilentlyContinue

    $machinePath = [Environment]::GetEnvironmentVariable("Path", "Machine")
    if ($machinePath -like "*$LegacyInstallDir*") {
        $parts = ($machinePath -split ';') | Where-Object { $_ -and ($_ -ne $LegacyInstallDir) }
        [Environment]::SetEnvironmentVariable("Path", ($parts -join ';'), "Machine")
    }
}

function Download-LatestAgent([string]$OutFile) {
    $tok = Resolve-Token
    $assetName = "wangcontrol-agent-windows-amd64.exe"

    if (-not $tok -and (Get-Command gh -ErrorAction SilentlyContinue)) {
        $tmpDir = Join-Path $env:TEMP ("wc-dl-" + [guid]::NewGuid().ToString("N"))
        New-Item -ItemType Directory -Force -Path $tmpDir | Out-Null
        try {
            gh release download --repo $Repo --pattern $assetName --dir $tmpDir
            if ($LASTEXITCODE -eq 0 -and (Test-Path (Join-Path $tmpDir $assetName))) {
                Move-Item -Force (Join-Path $tmpDir $assetName) $OutFile
                return
            }
        } finally {
            Remove-Item -Recurse -Force $tmpDir -ErrorAction SilentlyContinue
        }
    }

    if (-not $tok) {
        $directUrl = "https://github.com/$Repo/releases/latest/download/$assetName"
        Write-Host "正在下载最新版 $assetName ..." -ForegroundColor Cyan
        try {
            Invoke-WebRequest -Uri $directUrl -OutFile $OutFile
            return
        } catch {
            Write-Host "直链下载失败，回退至 GitHub API..." -ForegroundColor Yellow
        }
    }

    $headers = @{
        "Accept"     = "application/vnd.github+json"
        "User-Agent" = "WangControl-Installer"
    }
    if ($tok) { $headers["Authorization"] = "Bearer $tok" }

    Write-Host "正在向 GitHub ($Repo) 获取最新版本..." -ForegroundColor Cyan
    try {
        $rel = Invoke-RestMethod -Uri "https://api.github.com/repos/$Repo/releases/latest" -Headers $headers
    } catch {
        Write-Error "无法访问 GitHub Release（私有仓库请传入 -Token ghp_xxx 或先登录 gh CLI）: $_"
        exit 1
    }

    $asset = $rel.assets | Where-Object { $_.name -eq $assetName } | Select-Object -First 1
    if (-not $asset) {
        Write-Error "Release $($rel.tag_name) 中未找到 $assetName"
        exit 1
    }

    Write-Host "正在下载 $($rel.tag_name) / $assetName ..." -ForegroundColor Cyan
    if ($tok) {
        $dlHeaders = @{
            "Authorization" = "Bearer $tok"
            "Accept"        = "application/octet-stream"
            "User-Agent"    = "WangControl-Installer"
        }
        Invoke-WebRequest -Uri $asset.url -Headers $dlHeaders -OutFile $OutFile
    } else {
        Invoke-WebRequest -Uri $asset.browser_download_url -OutFile $OutFile
    }
}

function Install-CtlCommand {
    New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
    if ($PSCommandPath -and ($PSCommandPath -ne $SelfScript)) {
        Copy-Item -Path $PSCommandPath -Destination $SelfScript -Force
    }
    $shimContent = "@echo off`r`npowershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$SelfScript`" %*`r`n"
    Set-Content -Path $CmdShim -Value $shimContent -Encoding ASCII

    $machinePath = [Environment]::GetEnvironmentVariable("Path", "Machine")
    if ($machinePath -notlike "*$InstallDir*") {
        [Environment]::SetEnvironmentVariable("Path", "$machinePath;$InstallDir", "Machine")
    }
}

function Do-Install {
    Assert-Admin
    New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
    New-Item -ItemType Directory -Force -Path $ConfigDir | Out-Null
    Migrate-LegacyWindowsConfig

    $tmpExe = Join-Path $env:TEMP ("wangcontrol-agent-" + [guid]::NewGuid().ToString("N") + ".exe")
    Download-LatestAgent $tmpExe

    if (Get-Service -Name $SvcName -ErrorAction SilentlyContinue) {
        Write-Host "停止现有 $SvcName 服务..." -ForegroundColor Yellow
        Stop-Service -Name $SvcName -Force -ErrorAction SilentlyContinue
        Start-Sleep -Seconds 2
    }
    Cleanup-LegacyWindowsService

    Move-Item -Path $tmpExe -Destination $TargetExe -Force

    $tok = Resolve-Token
    $initArgs = @("--config", $ConfigPath, "--github-repo", $Repo, "--save", "--print-config")
    if ($Action -ne "migrate" -or (-not (Test-Path $ConfigPath))) {
        $initArgs += @("--name", $Name, "--group", $Group, "--lan-port", "$LanPort")
    }
    if ($RelayURL)     { $initArgs += @("--relay", $RelayURL) }
    if ($RelaySecret)  { $initArgs += @("--relay-secret", $RelaySecret) }
    if ($AccessSecret) { $initArgs += @("--access-secret", $AccessSecret) }
    if ($tok)          { $initArgs += @("--github-token", $tok) }

    & $TargetExe @initArgs

    Write-Host "放行 Windows 防火墙端口 (TCP $LanPort, UDP 17891)..." -ForegroundColor Cyan
    Remove-NetFirewallRule -DisplayName "WangControl Agent LAN" -ErrorAction SilentlyContinue
    Remove-NetFirewallRule -DisplayName "WangControl Agent Discovery" -ErrorAction SilentlyContinue
    New-NetFirewallRule -DisplayName "WangControl Agent LAN" -Direction Inbound -Protocol TCP -LocalPort $LanPort -Action Allow | Out-Null
    New-NetFirewallRule -DisplayName "WangControl Agent Discovery" -Direction Inbound -Protocol UDP -LocalPort 17891 -Action Allow | Out-Null

    Write-Host "注册并启动 LocalSystem 全权限服务..." -ForegroundColor Cyan
    & $TargetExe --config $ConfigPath install

    Install-CtlCommand

    Write-Host ""
    Write-Host "=== WANG Control Windows 全权限 Agent 安装/迁移完成！===" -ForegroundColor Green
    Write-Host "配置文件: $ConfigPath"
    Write-Host "显卡硬编: 服务首次启动后若未检测到 FFmpeg 将自动后台拉取至 C:\ProgramData\WangControl\bin\ffmpeg.exe (支持 NVIDIA/AMD/Intel H.264)"
    Write-Host "以后随时在管理员 PowerShell 中运行："
    Write-Host "  一键升级: wangcontrol-ctl upgrade"
    Write-Host "  查看状态: wangcontrol-ctl status"
    Write-Host "  一键卸载: wangcontrol-ctl uninstall"
}

function Do-Upgrade {
    Assert-Admin
    if (-not (Test-Path $TargetExe)) {
        if (Test-Path (Join-Path $LegacyConfigDir "agent.json")) {
            Write-Host "检测到旧版 TimControl，自动执行无损迁移..." -ForegroundColor Cyan
            $script:Action = "migrate"
            Do-Install
            return
        }
        Write-Error "本机尚未安装 WANG Control，请先运行: .\wangcontrol-win.ps1 install ..."
        exit 1
    }

    $tmpExe = Join-Path $env:TEMP ("wangcontrol-agent-" + [guid]::NewGuid().ToString("N") + ".exe")
    Download-LatestAgent $tmpExe

    Write-Host "停止 $SvcName 服务以替换核心程序（保留所有配置与密钥）..." -ForegroundColor Cyan
    Stop-Service -Name $SvcName -Force -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 2

    Move-Item -Path $tmpExe -Destination $TargetExe -Force
    Start-Service -Name $SvcName

    Write-Host "=== WANG Control 已无缝升级并重启服务！===" -ForegroundColor Green
    & $TargetExe --version
}

function Do-Uninstall {
    Assert-Admin
    Write-Host "正在卸载 WANG Control Windows 服务与防火墙规则..." -ForegroundColor Yellow
    if (Test-Path $TargetExe) {
        & $TargetExe uninstall
    } else {
        Stop-Service -Name $SvcName -Force -ErrorAction SilentlyContinue
        sc.exe delete $SvcName | Out-Null
    }
    Cleanup-LegacyWindowsService

    Remove-NetFirewallRule -DisplayName "WangControl Agent LAN" -ErrorAction SilentlyContinue
    Remove-NetFirewallRule -DisplayName "WangControl Agent Discovery" -ErrorAction SilentlyContinue

    $machinePath = [Environment]::GetEnvironmentVariable("Path", "Machine")
    $parts = ($machinePath -split ';') | Where-Object { $_ -and ($_ -ne $InstallDir) }
    [Environment]::SetEnvironmentVariable("Path", ($parts -join ';'), "Machine")

    if ($Purge) {
        Remove-Item -Recurse -Force $ConfigDir -ErrorAction SilentlyContinue
        Write-Host "已彻底清理配置目录: $ConfigDir" -ForegroundColor Yellow
    } else {
        Write-Host "配置文件已保留在: $ConfigPath（如需彻底清理请加 -Purge）" -ForegroundColor Gray
    }

    Start-Process cmd.exe -ArgumentList "/c timeout /t 2 /nobreak >nul & rmdir /s /q `"$InstallDir`"" -WindowStyle Hidden
    Write-Host "=== WANG Control 已卸载完成！===" -ForegroundColor Green
}

function Do-Status {
    Write-Host "=== WANG Control Windows Agent 状态 ===" -ForegroundColor Cyan
    if (Test-Path $TargetExe) {
        & $TargetExe --version
    } else {
        Write-Host "状态: 未安装" -ForegroundColor Yellow
        return
    }
    $svc = Get-Service -Name $SvcName -ErrorAction SilentlyContinue
    if ($svc) {
        Write-Host "系统服务 : $($svc.Status) ($($svc.StartType), LocalSystem)"
    } else {
        Write-Host "系统服务 : 未注册" -ForegroundColor Yellow
    }
    Write-Host "配置文件 : $ConfigPath"
}

switch ($Action) {
    "install"   { Do-Install }
    "migrate"   { Do-Install }
    "upgrade"   { Do-Upgrade }
    "uninstall" { Do-Uninstall }
    "status"    { Do-Status }
    default {
        Write-Host @"
WANG Control Windows 一键管理工具
用法 (请使用管理员 PowerShell):
  .\wangcontrol-win.ps1 install   -RelayURL URL -RelaySecret S -AccessSecret K [-Name N] [-Group G]
  .\wangcontrol-win.ps1 migrate                                           从旧版 TimControl 无损迁移
  wangcontrol-ctl upgrade         [-Token ghp_xxx]
  wangcontrol-ctl uninstall       [-Purge]
  wangcontrol-ctl status
"@
    }
}
