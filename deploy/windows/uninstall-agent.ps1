$ErrorActionPreference = "Stop"
$targetExe = "C:\Program Files\WangControl\wangcontrol-agent.exe"
if (Test-Path $targetExe) {
    & $targetExe uninstall
}
Remove-NetFirewallRule -DisplayName "WangControl Agent LAN" -ErrorAction SilentlyContinue
Remove-NetFirewallRule -DisplayName "WangControl Agent Discovery" -ErrorAction SilentlyContinue
Remove-NetFirewallRule -DisplayName "TimControl Agent LAN" -ErrorAction SilentlyContinue
Remove-NetFirewallRule -DisplayName "TimControl Agent Discovery" -ErrorAction SilentlyContinue
Write-Host "WangControlAgent 已卸载。配置文件保留在 $env:ProgramData\WangControl\agent.json" -ForegroundColor Yellow
