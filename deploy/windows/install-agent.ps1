<#
.SYNOPSIS
  TimControl Windows Full-Privilege Agent Installer (LocalSystem Windows Service)
  Works on physical Windows PCs and Unraid Windows VMs.

.EXAMPLE
  # Run in Administrator PowerShell:
  .\install-agent.ps1 -RelayURL "ws://YOUR_VPS_IP:17880" -RelaySecret "YOUR_RELAY_SECRET" -AccessSecret "YOUR_E2EE_SECRET" -Name "Unraid-Win11-VM" -Group "Unraid VM"
#>
param(
    [string]$BinaryPath = ".\timcontrol-agent-windows-amd64.exe",
    [string]$RelayURL = "",
    [string]$RelaySecret = "",
    [string]$AccessSecret = "",
    [string]$Name = $env:COMPUTERNAME,
    [string]$Group = "Home LAN",
    [int]$LanPort = 17890
)

$ErrorActionPreference = "Stop"

# Verify Administrator privileges
$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Write-Error "请使用「管理员身份」打开 PowerShell 运行此安装脚本！"
    exit 1
}

if (-not (Test-Path $BinaryPath)) {
    Write-Error "未找到 Agent 可执行文件: $BinaryPath"
    exit 1
}

$installDir = "C:\Program Files\TimControl"
$configDir  = "$env:ProgramData\TimControl"
$targetExe  = Join-Path $installDir "timcontrol-agent.exe"
$configPath = Join-Path $configDir "agent.json"

New-Item -ItemType Directory -Force -Path $installDir | Out-Null
New-Item -ItemType Directory -Force -Path $configDir | Out-Null

# Stop existing service if upgrading
$existingSvc = Get-Service -Name "TimControlAgent" -ErrorAction SilentlyContinue
if ($existingSvc) {
    Write-Host "停止旧版 TimControlAgent 服务..." -ForegroundColor Yellow
    Stop-Service -Name "TimControlAgent" -Force -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 2
}

Copy-Item -Path $BinaryPath -Destination $targetExe -Force

# Initialize / update agent.json config
$initArgs = @("--config", $configPath, "--name", $Name, "--group", $Group, "--lan-port", "$LanPort", "--save", "--print-config")
if ($RelayURL)     { $initArgs += @("--relay", $RelayURL) }
if ($RelaySecret)  { $initArgs += @("--relay-secret", $RelaySecret) }
if ($AccessSecret) { $initArgs += @("--access-secret", $AccessSecret) }

Write-Host "写入配置到 $configPath ..." -ForegroundColor Cyan
& $targetExe @initArgs

# Configure Windows Firewall for direct LAN ultra-low latency + UDP auto-discovery
Write-Host "配置 Windows 防火墙规则 (TCP $LanPort, UDP 17891)..." -ForegroundColor Cyan
Remove-NetFirewallRule -DisplayName "TimControl Agent LAN" -ErrorAction SilentlyContinue
Remove-NetFirewallRule -DisplayName "TimControl Agent Discovery" -ErrorAction SilentlyContinue
New-NetFirewallRule -DisplayName "TimControl Agent LAN" -Direction Inbound -Protocol TCP -LocalPort $LanPort -Action Allow | Out-Null
New-NetFirewallRule -DisplayName "TimControl Agent Discovery" -Direction Inbound -Protocol UDP -LocalPort 17891 -Action Allow | Out-Null

# Register as LocalSystem Windows Service (enables UAC / Lock screen / Ctrl+Alt+Del full control)
Write-Host "注册并启动 LocalSystem 系统服务..." -ForegroundColor Cyan
& $targetExe --config $configPath install

Write-Host ""
Write-Host "=== TimControl Windows Agent 安装成功！===" -ForegroundColor Green
Write-Host "服务名称: TimControlAgent (LocalSystem 开机自启)"
Write-Host "配置文件: $configPath"
Write-Host "提示: 若此机器为 Unraid 无物理显示器虚拟机遇到黑屏，请确保 VM 启用虚拟显卡或安装 Virtual Display Driver。"
