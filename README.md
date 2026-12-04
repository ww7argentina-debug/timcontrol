# TimControl

私有、安全、全权限跨平台远程控制软件 —— 专为 **Mac 主控端 + 家里 Unraid 虚拟机 / 实体 Windows + 外出远程穿透 + 海外 Ubuntu VPS** 场景设计。

## 一键安装 / 一键升级 / 一键卸载（全平台）

所有平台安装后都会自动注册全局快捷命令 **`timcontrol-ctl`**，同时 Mac 客户端界面内也内置了**「客户端一键升级」**与**「远程一键升级被控端」**按钮！

> **关于私有仓库 Token**：如果你的 GitHub 仓库为 Private，在首次一键安装时通过 `--token ghp_xxx`（在 GitHub Settings → Developer settings → Personal access tokens 生成带 `repo` 只读权限的 Token）传入一次即可自动安全保存，后续升级无需再输。若把仓库改为 Public 或本机已登录 `gh` CLI，则连 Token 都不需要。

---

### 1. macOS 主控端（自动识别 Apple Silicon / Intel + 自动过未公证提示）

从 [Releases](https://github.com/ww7argentina-debug/timcontrol/releases/latest) 下载 `timcontrol-mac.sh`（或直接下载 `.dmg`），在 Mac 终端运行：

```bash
chmod +x timcontrol-mac.sh
./timcontrol-mac.sh install --token ghp_你的Token
```

安装完成后随时可用：
```bash
timcontrol-ctl status             # 查看当前版本与最新版本
timcontrol-ctl upgrade            # 一键下载最新 .dmg 并无缝覆盖升级
timcontrol-ctl uninstall          # 一键卸载（加 --purge 连同配置清理）
```

> 也可以直接在 **TimControl App → 左上角设置 → 检查客户端更新 → 一键升级**，以及在已连接的远程控制顶部工具栏点击 **「升级被控端」**，远程把家里 Windows 和海外 Ubuntu 全部一键升级！

---

### 2. 海外 Ubuntu VPS（中继服务器 + Ubuntu 被控端 + 1080p 无头虚拟桌面）

从 Releases 下载 `timcontrol-linux.sh`：

```bash
chmod +x timcontrol-linux.sh

# ① 一键部署 VPS 中继枢纽（默认端口 17880，自动生成 Relay Secret）
sudo ./timcontrol-linux.sh install-relay --port 17880 --token ghp_你的Token

# ②（可选）把这台 VPS 自己也加为被控端，带 --with-desktop 自动配置 1080p 虚拟桌面！
sudo ./timcontrol-linux.sh install-agent \
  --relay "ws://127.0.0.1:17880" \
  --relay-secret "上一步生成的RelaySecret" \
  --access-secret "你自定义的Mac连接密码" \
  --name "Overseas-Ubuntu-VPS" \
  --group "Overseas VPS" \
  --with-desktop \
  --token ghp_你的Token
```

安装完成后随时可用：
```bash
sudo timcontrol-ctl status            # 查看版本与 systemd 服务状态
sudo timcontrol-ctl upgrade           # 一键无缝升级本机 Agent & Relay（保留全部配置和密钥）
sudo timcontrol-ctl install-desktop   # 随时为无头 VPS/VM 一键补装 1080p 虚拟桌面
sudo timcontrol-ctl uninstall         # 一键卸载（加 --purge 连同 /etc/timcontrol 清理）
```

---

### 3. Windows 物理机 / Unraid Windows 虚拟机（LocalSystem 全权限服务）

从 Releases 下载 `timcontrol-win.ps1`，以**管理员身份**打开 PowerShell 运行：

```powershell
Set-ExecutionPolicy -Scope Process Bypass
.\timcontrol-win.ps1 install `
  -RelayURL "ws://你的VPS_IP:17880" `
  -RelaySecret "你的RelaySecret" `
  -AccessSecret "你自定义的Mac连接密码" `
  -Name "Unraid-Win11-VM" `
  -Group "Unraid VM" `
  -Token "ghp_你的Token"
```

安装完成后会注册 `TimControlAgent`（`LocalSystem` 开机自启服务，支持 **UAC 弹窗 / 锁屏界面 / Ctrl+Alt+Del**）并自动将 `timcontrol-ctl` 加入系统 PATH，以后在任意管理员 PowerShell 中直接敲：

```powershell
timcontrol-ctl status               # 查看版本与服务状态
timcontrol-ctl upgrade              # 一键从 GitHub 拉取最新版并无缝重启服务（保留配置）
timcontrol-ctl uninstall            # 一键卸载服务与防火墙规则（加 -Purge 连同配置清理）
```

---

## 核心特性一览

- **双通道智能路由**：在家自动走局域网直连（1~5ms，不绕国外 VPS）；外出无缝切海外 VPS 加密中继，断网/休眠自动重连，彻底告别微软 RDP 断连。
- **真正完全权限**：Windows `LocalSystem` Session-0 + 活动/Winlogon 桌面切换 + `SendSAS`；Ubuntu `systemd root` + XTest / `/dev/uinput` + 无头 Xorg Dummy 桌面。
- **端到端加密（E2EE）**：HMAC-SHA256 双向认证 + ECDH P-256 + HKDF-SHA256 + AES-256-GCM 严格序号防重放。
- **桌面 + 终端 + 全盘文件**：内置 SYSTEM PowerShell / Root Bash 终端、拖拽文件管理器、多显示器切换、Mac `⌘→Ctrl / ⌘→Win` 键位映射、双向剪贴板。
