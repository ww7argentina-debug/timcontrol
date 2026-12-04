# TimControl

开源、私有部署、全权限跨平台远程控制软件 —— 专为 **Mac 主控端 + Windows 物理机/Unraid 虚拟机 + 外出穿透 + Ubuntu/海外 VPS** 打造。

- **安全隔离**：本仓库完全公开且不含任何账号或密钥。每个使用者部署在自己机器上的中继密钥（`relay_secret`）与端到端访问密码（`access_secret`）完全私有；通信全程 **ECDH P-256 + AES-256-GCM 端到端加密**，中继服务器无法解密任何画面、按键或命令。
- **全平台零门槛**：无需 GitHub Token，**一行命令即可一键安装、一键升级、一键卸载**，同时 Mac App 界面内也支持点一下直接升级客户端与远程升级被控端！

---

## 全平台一行一键安装 / 升级 / 卸载

### 1. macOS 主控端（自动识别 Apple Silicon / Intel，自动处理未公证弹窗）

在 Mac 终端复制粘贴运行这一行：

```bash
curl -fsSL https://github.com/ww7argentina-debug/timcontrol/releases/latest/download/timcontrol-mac.sh -o /tmp/timcontrol-mac.sh && bash /tmp/timcontrol-mac.sh install
```

> 也可以直接去 [Releases](https://github.com/ww7argentina-debug/timcontrol/releases/latest) 手动下载 `.dmg` 安装包。

安装完成后随时可用：
```bash
timcontrol-ctl status             # 查看当前版本与最新版本
timcontrol-ctl upgrade            # 一键下载最新 .dmg 无缝覆盖升级并重启
timcontrol-ctl uninstall          # 一键卸载（加 --purge 连同配置彻底清理）
```

> **图形界面内也能一键升级**：打开 **TimControl → 左上角齿轮设置 → 检查客户端更新 → 一键升级**；连接任意远程主机后，顶部工具栏点 **「升级被控端」** 即可远程一键升级家里的 Windows / Ubuntu！

---

### 2. 海外 Ubuntu VPS / Unraid Ubuntu 虚拟机

#### ① 在你的 Ubuntu VPS 上一键部署中继枢纽（外出穿透核心）

```bash
curl -fsSL https://github.com/ww7argentina-debug/timcontrol/releases/latest/download/timcontrol-linux.sh -o /tmp/timcontrol-linux.sh && sudo bash /tmp/timcontrol-linux.sh install-relay --port 17880
```

安装完成后会自动打印你的 **`Relay URL`** 和随机生成的 **`Relay Secret`**，记下来填入 Mac 客户端和各台被控机即可。

#### ② 一键安装 Ubuntu Root 被控端（加 `--with-desktop` 自动给无头 VPS 装好 1080p 虚拟桌面！）

```bash
curl -fsSL https://github.com/ww7argentina-debug/timcontrol/releases/latest/download/timcontrol-linux.sh -o /tmp/timcontrol-linux.sh && sudo bash /tmp/timcontrol-linux.sh install-agent \
  --relay "ws://你的VPS_IP:17880" \
  --relay-secret "你的RelaySecret" \
  --access-secret "你自定义的强密码" \
  --name "Overseas-Ubuntu-VPS" \
  --group "Overseas VPS" \
  --with-desktop
```

安装完成后随时可用：
```bash
sudo timcontrol-ctl status            # 查看版本与 systemd 服务状态
sudo timcontrol-ctl upgrade           # 一键无缝升级本机 Agent & Relay（保留全部配置和密钥）
sudo timcontrol-ctl install-desktop   # 随时为纯命令行 VPS/VM 补装 1080p 虚拟桌面
sudo timcontrol-ctl uninstall         # 一键卸载（加 --purge 连同 /etc/timcontrol 清理）
```

---

### 3. Windows 物理机 / Unraid Windows 虚拟机（LocalSystem 全权限服务）

提供 **双击图形安装器 `.exe`** 与 **PowerShell 一键脚本** 两种方式（效果完全一致）：

- **方式 A（推荐，免敲命令）**：从 [Releases](https://github.com/ww7argentina-debug/timcontrol/releases/latest) 下载并双击 **`TimControl-Agent-Setup-windows-amd64.exe`**，填入连接密码后点击 **「一键安装 / 保存并启动」** 即可（内置一键升级与卸载）。
- **方式 B（PowerShell 一键安装，适合批量/命令行）**：以**管理员身份**打开 PowerShell 运行：

```powershell
irm https://github.com/ww7argentina-debug/timcontrol/releases/latest/download/timcontrol-win.ps1 -OutFile $env:TEMP\timcontrol-win.ps1
powershell -ExecutionPolicy Bypass -File $env:TEMP\timcontrol-win.ps1 install `
  -RelayURL "ws://你的VPS_IP:17880" `
  -RelaySecret "你的RelaySecret" `
  -AccessSecret "你自定义的强密码" `
  -Name "Unraid-Win11-VM" `
  -Group "Unraid VM"
```

> 若只需在家庭局域网内直连、暂不配 VPS 中继，去掉 `-RelayURL` 和 `-RelaySecret` 即可！

安装后自动注册为 **`TimControlAgent`（LocalSystem 开机自启服务，支持 UAC 弹窗 / 锁屏界面 / Ctrl+Alt+Del）** 并把 `timcontrol-ctl` 加入系统 PATH，以后在任意管理员 PowerShell 中直接运行：

```powershell
timcontrol-ctl status               # 查看版本与服务状态
timcontrol-ctl upgrade              # 一键拉取最新版并无缝重启服务（保留配置）
timcontrol-ctl uninstall            # 一键卸载服务与防火墙规则（加 -Purge 连同配置清理）
```

---

## 核心特性一览

- **Happy-Eyeballs 4 级智能竞速路由**：自动按 **局域网 IPv4 直连 → 家庭公网 IPv6 直连 → WebRTC P2P NAT 打洞直连 → 海外 VPS 加密中继保底** 择优连通；外出时也能尽可能点对点直连家中机器，不绕道国外 VPS，断网/休眠自动重连。
- **H.264 硬件编码 / Mac WebCodecs GPU 硬解 + 静止 Retina 锐化**：支持 H.264 低延迟视频流（自动探测 NVENC / QSV / Media Foundation / libx264，Mac 端原生 WebCodecs GPU 硬解）及静止 350ms 后自动高清锐化补帧。
- **Mac 本地中文输入法直通**：支持直接使用 Mac 本机输入法输入中文，通过 Windows `KEYEVENTF_UNICODE` / Ubuntu `xdotool` 无冲突直写远程应用，平滑适配 MacBook 触控板滚动。
- **真正完全权限**：Windows `LocalSystem` Session-0 + 活动/Winlogon 安全桌面切换 + `SendSAS`；Ubuntu `systemd root` + XTest / `/dev/uinput` + 无头 Xorg Dummy 虚拟桌面。
- **端到端加密（E2EE）**：HMAC-SHA256 双向认证 + ECDH P-256 + HKDF-SHA256 + AES-256-GCM 严格序号防重放。
- **桌面 + 终端 + 全盘文件**：内置 SYSTEM PowerShell / Root Bash 终端、拖拽文件管理器、多显示器切换、Mac `⌘→Ctrl / ⌘→Win` 键位映射、双向剪贴板。
