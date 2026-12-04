$ErrorActionPreference = "Stop"
$targetExe = "C:\Program Files\TimControl\timcontrol-agent.exe"
if (Test-Path $targetExe) {
    & $targetExe uninstall
}
Remove-NetFirewallRule -DisplayName "TimControl Agent LAN" -ErrorAction SilentlyContinue
Remove-NetFirewallRule -DisplayName "TimControl Agent Discovery" -ErrorAction SilentlyContinue
Write-Host "TimControlAgent 已卸载。配置文件保留在 $env:ProgramData\TimControl\agent.json" -ForegroundColor Yellow
