# WANG Control

私有部署、全权限、端到端加密的跨平台远程控制软件 —— 专为 **Mac 主控端 + Windows 10/11（物理机 / Unraid 虚拟机）+ Ubuntu 24.04 桌面版 / 海外 VPS** 打造。

> **说明**：界面统一展示为 **WANG Control**；为保证跨版本平滑升级与 macOS 本地网络权限不失效，系统底层标识符仍沿用 `TimControl.app`、`com.timcontrol.desktop`、`TimControlAgent` 服务名与 `timcontrol-*` 命令行工具。

---

## 核心特性

- **4 级智能直连与穿透路由**：按 **局域网 IPv4 直连 → 公网 IPv6 直连 → WebRTC P2P 直连 → 海外 VPS 加密中转** 自动竞速连通，在家零绕道，外出无缝穿透。
- **全权限系统级控制**：
  - **Windows**：以 `LocalSystem` 服务运行（Session 0 + Session 1 桌面工作进程），完整支持 UAC 管理员弹窗、锁屏登录界面、系统级 `Ctrl+Alt+Del`（`SendSAS`）、实时远程锁屏。
  - **Ubuntu**：以 `root` 权限 `systemd` 服务运行，支持 X11 桌面/登录界面采集、`/dev/uinput` + XTest 精准输入，以及无头虚拟桌面。
- **千兆流水线二进制文件传输 & 精准拖入文件夹**：
  - 6 MB 滑动窗口纯二进制 E2EE 传输（无 Base64/JSON 膨胀）；
  - 从 Mac 直接拖拽文件到远程 Windows 画面中**已打开的资源管理器文件夹窗口**即可直传该目录（空白处自动落到真实用户桌面），拖放过程零全屏暗色遮挡；
  - 全盘文件管理器支持批量上传时**每完成一个文件实时上屏显示**，支持随时取消。
- **实时 Windows 系统显示缩放（DPI）**：在 Mac 工具栏一键实时切换远程 Windows 的 `100%–350%` 系统 DPI 缩放（与 Windows「设置 → 显示 → 缩放」同源），4K 屏幕字体图标矢量高清放大，画面始终完整铺满窗口、无需滚动拖动。
- **高清流畅与原生 Mac 手感**：
  - H.264 硬件编码 + Mac WebCodecs GPU 硬解 + 静止自动高清锐化；
  - Mac 本地中文输入法直通，选词框自动锚定到最后点击的远程输入框附近；
  - 双向文字/截图剪贴板自动同步、沉浸式自动隐藏全屏工具栏、全界面防抖动固定尺寸设计。
- **端到端加密（E2EE）**：HMAC-SHA256 双向认证 + ECDH P-256 + HKDF-SHA256 + AES-256-GCM 严格序号防重放，支持在线一键远程同步更换设备密钥。

---

## 安装与升级指南

### 1. macOS 主控端（Apple Silicon M 系列 & Intel）

#### 方式 A：图形安装包（推荐）
1. 前往 [Releases 最新版本](https://github.com/ww7argentina-debug/timcontrol/releases/latest) 下载对应芯片的 `.dmg`：
   - Apple Silicon（M1/M2/M3/M4）：`TimControl-x.x.x-mac-arm64.dmg`
   - Intel Mac：`TimControl-x.x.x-mac-x64.dmg`
2. 双击挂载后将 `TimControl.app` 拖入「应用程序（`/Applications`）」。
3. 首次打开若 macOS 提示未公证，执行一次隔离属性清理即可：
   ```bash
   xattr -cr /Applications/TimControl.app
   ```

#### 方式 B：终端一行命令安装 / 升级 / 卸载
```bash
curl -fsSL https://github.com/ww7argentina-debug/timcontrol/releases/latest/download/timcontrol-mac.sh -o /tmp/timcontrol-mac.sh && bash /tmp/timcontrol-mac.sh install
```

安装后随时可用命令行管理：
```bash
timcontrol-ctl status      # 查看当前版本与最新版本
timcontrol-ctl upgrade     # 一键下载最新 .dmg 覆盖升级并重启
timcontrol-ctl uninstall   # 一键卸载（加 --purge 同时清理本地配置）
```

#### 日常应用内一键更新
- 打开 **WANG Control**，点击左侧边栏底部 **「发现新版 / 检查更新」** 或顶部 `⚙️` → **「软件更新」**，即可一键下载安装并自动重启（自动保留已存密钥、配置与 macOS 本地网络授权）。

---

### 2. Windows 10 / 11 被控端（物理机 & Unraid 虚拟机）

#### 方式 A：双击图形安装向导（推荐，免敲命令）
1. 前往 [Releases 最新版本](https://github.com/ww7argentina-debug/timcontrol/releases/latest) 下载 **`TimControl-Agent-Setup-windows-amd64.exe`**。
2. 右键以管理员身份运行（或直接双击允许 UAC 提权）：
   - 填写设备名称（如 `Win11-PC`）、自定义强访问密码（或点「随机生成」）；
   - 如仅在局域网内使用，中转 VPS 栏留空即可；
   - 点击 **「一键安装 / 保存并启动」**。
3. 向导会自动安装到 `C:\Program Files\TimControl\`、注册开机自启的 `LocalSystem` 服务 `TimControlAgent` 并放行 Windows 防火墙端口（`17890/TCP`、`17891/UDP`）。

#### 方式 B：PowerShell 一键安装脚本
以**管理员身份**打开 PowerShell 运行（仅局域网直连时去掉 `-RelayURL` 和 `-RelaySecret` 即可）：
```powershell
irm https://github.com/ww7argentina-debug/timcontrol/releases/latest/download/timcontrol-win.ps1 -OutFile $env:TEMP\timcontrol-win.ps1
powershell -ExecutionPolicy Bypass -File $env:TEMP\timcontrol-win.ps1 install `
  -AccessSecret "你的访问密钥" `
  -Name "Win11-PC" `
  -Group "Home LAN"
```

安装后可在任意管理员 PowerShell 中使用：
```powershell
timcontrol-ctl status      # 查看服务运行状态与版本
timcontrol-ctl upgrade     # 在线拉取最新版并自动重启服务
timcontrol-ctl uninstall   # 卸载服务与防火墙规则（加 -Purge 清理配置）
```

#### 日常远程一键升级
- 在 Mac 连上 Windows 后，点击顶部工具栏 **「升级」** 即可查看两端版本对比并远程升级；升级完成后会自动重启被控端服务并在重连后校验新版本号弹出成功提示。

---

### 3. Ubuntu 24.04 桌面版被控端（一行命令全自动，直接生成密钥）

在 Ubuntu 桌面打开终端（`Ctrl + Alt + T`）直接粘贴这一行（无需任何参数）：

```bash
curl -fsSL https://github.com/ww7argentina-debug/timcontrol/releases/latest/download/timcontrol-linux.sh -o /tmp/tc.sh && bash /tmp/tc.sh
```

脚本会自动完成全部操作：
- 自动下载最新版 `timcontrol-agent`（自动识别 `amd64` / `arm64`）并安装 `xclip`、`xdotool`、`ffmpeg`、开启 `/dev/uinput`；
- **自动配置 Ubuntu 24.04 GDM3 切换到 X11 兼容模式**（避免 Wayland 黑屏）；
- 自动注册开机自启的 `root` 服务 `timcontrol-agent`、放行 UFW 防火墙（`17890/tcp`、`17891/udp`）并归入 `Home LAN`；
- **自动生成连接密钥**，安装结束直接在终端框出 **设备名称 + 局域网 IP + 连接密钥**（如果当前正在 Wayland 会话，末尾会自动提醒你执行一次 `sudo reboot` 即可生效）。

> 如果想自定义设备名或沿用现有密钥，也可这样传参：
> ```bash
> curl -fsSL https://github.com/ww7argentina-debug/timcontrol/releases/latest/download/timcontrol-linux.sh | sudo bash -s -- --name "Ubuntu-24" --access-secret "你的访问密钥"
> ```

#### 常用管理命令
```bash
sudo timcontrol-ctl status            # 随时查看服务状态、局域网 IP 与连接密钥
sudo timcontrol-ctl upgrade           # 一键在线升级（保留全部配置和密钥）
sudo timcontrol-ctl uninstall         # 卸载服务（加 --purge 清理 /etc/timcontrol）
sudo journalctl -u timcontrol-agent -n 50 --no-pager   # 查看实时运行日志
```

---

### 4. 海外 Ubuntu / Debian 中转 VPS 一键部署（一行命令，免手动 `sudo`，外出跨网穿透 + 服务器监控）

#### 方式 A：新装中转 VPS（中转 + 零冗余无桌面被控端 + 自动密钥 + 全系防火墙 + 自动 HTTPS/WSS + DNS/DDNS 自检）

```bash
# 有域名（推荐：443 空闲自动签 Let's Encrypt 证书；443 被占用自动用现成证书跑 17881，零影响现有 Nginx/面板）
curl -fsSL https://github.com/ww7argentina-debug/timcontrol/releases/latest/download/timcontrol-linux.sh -o /tmp/tc.sh && bash /tmp/tc.sh install-vps --domain 你的域名

# 无域名（纯 IP 直连，免改任何参数直接复制运行）
curl -fsSL https://github.com/ww7argentina-debug/timcontrol/releases/latest/download/timcontrol-linux.sh -o /tmp/tc.sh && bash /tmp/tc.sh install-vps
```

脚本会自动完成全部操作：
- 兼容精简版 Debian（无 `sudo` 时 root 直接执行）与 Ubuntu 普通用户（脚本内自动 `exec sudo` 提权）；
- 下载安装 `timcontrol-relay` + `timcontrol-agent`（自动识别 `amd64` / `arm64`），1C1G 零冗余模式不装桌面组件；
- 自动随机生成 **中转密钥（Relay Secret）** 和 **本机访问密钥（Access Secret）**，并将本机被控端挂载到本地回环中转；
- 若提供 `--domain`，自动检测 443 占用与现有证书（`acme.sh` / Let's Encrypt / 宝塔 / Nginx），443 空闲时内置自动签发证书，443 被占时自动避让至 `17881` 启用原生 WSS；并自动比对 **本机真实公网 IP vs 域名 DNS**，精准提示 DDNS 同步状态；
- 自动放行 `ufw` / `firewalld` / `nftables` / `iptables`（适配 Debian/Ubuntu/OCI），并在末尾输出客户端配置信息及「其他 VPS 接入本中转」的一键命令。

#### 方式 B：新 VPS 仅作为被控机接入已有中转（0 入站端口、免域名、免 DDNS，推荐）
- 直接在 Mac 客户端点击左侧边栏 **「+ 添加主机 → 公网 VPS（免开端口）」**，一键复制命令粘贴到任意新 Linux VPS 终端回车，10 秒即可通过现有中转自动上线（支持 NAT 与动态 IP）。
- 如确实需要在无显示器 Linux VPS/VM 上启用 1080p 虚拟桌面，只需在安装命令末尾加 `--with-desktop`，或事后执行 `timcontrol-ctl install-desktop`。

---

## 实战踩坑与常见问题排查手册

以下问题均在真实 **macOS 15 Sequoia + Windows 11 4K + Ubuntu 24.04** 环境中踩过并彻底定位解决，遇到类似现象可按条目秒查：

### 一、macOS 控制端常见问题

#### 1. macOS 15 Sequoia 局域网无法发现或连不上 Windows（报错 `EHOSTUNREACH` / 一直超时）
- **原因**：
  1. macOS 15 Sequoia 新增了严格的「本地网络」权限管控，且系统通过二进制 Mach-O `LC_UUID` 识别 App；未修补的 Electron App 都共享同一个上游 `LC_UUID`，容易导致授权异常或压根不弹窗；
  2. 系统代理（Clash / Surge / Mihomo 等）可能劫持浏览器/渲染进程的局域网 WebSocket 连接。
- **内置修复**：
  - 所有正式发布版 `.dmg` 在打包阶段都会通过 `desktop/scripts/afterPack.cjs` 为主程序及全部 Helper 注入唯一 `LC_UUID` 并重新签入网络 entitlements；
  - 扫描局域网时自动发送 `_timcontrol._tcp.local` mDNS 查询触发系统授权弹窗，且 WebSocket 连接已移至 Electron 主进程直连以绕过系统代理。
- **手动排查**：
  1. 打开 **系统设置 → 隐私与安全性 → 本地网络**，确认 **TimControl / WANG Control** 开关为开启状态（如果开着仍不通，关闭再重新打开一次，并重启 App）；
  2. 若希望每次覆盖升级后 macOS 永久记住本地网络授权，可在钥匙串中创建一个名为 `TimControl Local Sign` 的自签名代码签名证书，应用内升级脚本会自动检测并用它重签保留授权。

#### 2. 首次打开 Mac App 提示「已损坏，无法打开」或「无法验证开发者」
- **原因**：未付费 Apple 公证的私有应用被 macOS 添加了 `com.apple.quarantine` 隔离属性。
- **解决**：终端运行一行命令清除隔离标记即可：
  ```bash
  xattr -cr /Applications/TimControl.app
  ```

#### 3. Mac 应用内升级后，程序坞（Dock）出现两个图标或缺少运行小圆点
- **原因**：旧版使用 `open -n` 在旧进程未退出前直接拉起第二个实例，导致 Dock 无法复用固定图标。
- **解决**：`v0.4.0+` 已改用 `ditto` 原子替换 + 后台脚本等待旧 PID 完全退出后再以无 `-n` 方式唤醒，并 `touch` 刷新图标缓存；若曾留有旧快捷方式，从 Dock 移出后把 `/Applications/TimControl.app` 重新拖回即可。

#### 4. Mac 远程控制 Windows 时，中文输入法选词框跑到屏幕左上角
- **原因**：旧版隐藏的本地输入法桥接输入框被写死在 `left: -9999, top: 0`，被 macOS 裁切回 `(0, 0)`。
- **解决**：升级 Mac 客户端至 **`v0.5.8+`**，现已在每次点击远程桌面时把透明桥接输入框动态锚定到点击坐标，选词框会紧贴目标输入框弹出。

#### 5. 局域网延迟显示 20–90ms 或传输速度未达到千兆满速（100+ MB/s）
- **排查思路**：
  1. **确认两端都已升级到 `v0.5.0+`**：旧版使用 256 KB 串行 Base64 上传，速度会被 RTT 锁死在 ~5 MB/s；`v0.5.0+` 启用 6 MB 滑动窗口纯二进制流水线传输。
  2. **区分有线千兆与 Wi-Fi**：如果 Windows 接有线千兆而 Mac 走 Wi-Fi，无线路由空口抖动（常见 ICMP `3–70ms`）会决定实际带宽上限——**双端有线千兆实测约 80–110 MB/s**，**Mac 走 Wi-Fi 实测约 15–85 MB/s**（视 5GHz/6GHz 信号与路由器规格）。
  3. **即时测速**：点击顶部工具栏 **`LAN xxms · xxfps`** 胶囊即可立刻触发 3 次突发测速，查看最低 / 平均 / 峰值延迟。

---

### 二、Windows 被控端常见问题

#### 1. 升级时报错 `rename C:\Program Files\TimControl\timcontrol-agent.exe ...old: Access is denied`
- **原因**：早期 `v0.4.4` 升级时固定重命名为 `timcontrol-agent.exe.old`，若旧进程或防病毒软件尚未释放 `.old` 文件，再次升级就会被 Windows 拒绝覆盖。
- **解决**：`v0.4.6+` 已改为唯一纳秒时间戳备份（`*.old.<timestamp>`）并在启动时自动清理历史 `.old*`；图形向导升级前也会主动先停服务再替换。

#### 2. Mac 点击「远程升级被控端」提示成功，但重连后版本号依然停留在 `v0.4.6`
- **原因**：`v0.4.6` 及更早版本在 Windows 重启服务助手中同时传入了内核互斥的 `DETACHED_PROCESS | CREATE_NO_WINDOW` 标志，被 Windows `CreateProcessW` 返回 `ERROR_INVALID_PARAMETER (87)` 拒绝拉起重启脚本，导致新程序已写入磁盘但内存里仍在跑旧进程。
- **解决**：
  1. **`v0.5.7+` 已彻底修复**（移除冲突标志 + 增加 Windows SCM 失败自动重启兜底 + Mac 端重连校验真实新版本号后再报成功）；
  2. 如果你的旧机器当前内存里跑的还是 `v0.4.4 / v0.4.6`，**只需在 Mac 端「终端」标签页（本身已是 `SYSTEM` 权限）粘贴执行一次以下命令重启服务**，之后每次远程升级都将真正全自动完成：
     ```powershell
     Start-Process powershell -WindowStyle Hidden -ArgumentList '-NoProfile -Command "Stop-Service TimControlAgent -Force; Start-Sleep 2; Start-Service TimControlAgent"'
     ```

#### 3. 拖拽文件明明打开了 Windows 文件夹，还是复制到了桌面
- **原因**：旧版 Windows 探测依赖 `Add-Type` 临时编译 C#，在 `SYSTEM` 服务切用户令牌时 `%TEMP%` 权限受限超时，导致兜底回桌面；此外跨 Session 0 → Session 1 匿名管道继承不稳定。
- **解决**：确保 **Mac 与 Windows 两端均升级到 `v0.5.6+`**（改用 Session 1 视觉 Z-order 窗口扫描 + 无句柄继承的登录用户临时文件 COM 查询，并移除了挡视线的全屏拖放暗幕），拖进任意已打开的资源管理器文件夹（支持 Windows 11 多标签页）即可精准落入当前目录。

#### 4. 大批量拖拽文件时中途提示「拖拽复制文件失败」
- **原因**：`v0.5.0` 之前 Go 被控端并发发送视频帧与文件确认包时，AES-GCM 加密取号与发包未在同一把锁内，重负载下出现乱序触发 E2EE 防重放断线。
- **解决**：Windows 被控端升级到 **`v0.5.0+`**（已通过 `sendMu` 原子锁彻底解决，同时自动替换 macOS 文件名中 Windows 不允许的非法字符）。

#### 5. Windows 4K 屏幕上字体太小，不想缩放后上下左右拖动画布
- **解决**：确保两端升级到 **`v0.5.5+`**，点击 Mac 顶部工具栏的 **`200% ▾`** 按钮即可直接实时调节 Windows 系统的 DPI 缩放（`100%–350%`），文字图标原生高清放大且桌面始终完整铺满窗口。

#### 6. 本机快速排查 Windows 服务与版本号
在 Windows PowerShell 中运行：
```powershell
# 查看当前内存中正在运行的真实版本号与 IP
Invoke-RestMethod http://127.0.0.1:17890/health

# 查看磁盘上已安装的版本号
& "C:\Program Files\TimControl\timcontrol-agent.exe" -version

# 查看服务状态
Get-Service TimControlAgent
```

---

### 三、Ubuntu 24.04 桌面版常见问题

#### 1. 连接 Ubuntu 24.04 后远程桌面黑屏（但终端和文件管理正常）
- **原因**：Ubuntu 24.04 默认登录在 Wayland 会话，X11 采集无法直接抓取 Wayland 合成器画面。
- **解决**：检查 `echo $XDG_SESSION_TYPE`，若为 `wayland`，按上方「Ubuntu 24.04 第 2 步」在 `/etc/gdm3/custom.conf` 启用 `WaylandEnable=false` 并重启切换到 Xorg。

#### 2. 局域网扫描不到 Ubuntu 设备
- **排查**：
  ```bash
  sudo systemctl status timcontrol-agent      # 确认服务为 active (running)
  curl -s http://127.0.0.1:17890/health       # 确认本地健康接口返回 JSON
  sudo ufw status                             # 若开启防火墙，确保放行 17890/tcp 和 17891/udp
  ```
  如果路由器禁止局域网广播，可在 Mac 端点击 **「添加主机」** 直接填入 Ubuntu 的局域网 IP（端口 `17890`）直连。

#### 3. Ubuntu 主机未接显示器（无头主机 / 纯服务器）显示 Headless
- **解决**：插一枚几块钱的 HDMI 显卡欺骗器（最省心），或执行 `sudo timcontrol-ctl install-desktop` 启用内置 1080p Xorg Dummy + XFCE4 虚拟桌面。

---

## 端口与配置文件速查

| 组件 | 默认端口 | 配置文件路径 | 系统服务 / 进程名 |
| --- | --- | --- | --- |
| Windows 被控端 | `17890/TCP`（直连）、`17891/UDP`（发现） | `C:\ProgramData\TimControl\agent.json` | `TimControlAgent`（LocalSystem） |
| Ubuntu 被控端 | `17890/TCP`（直连）、`17891/UDP`（发现） | `/etc/timcontrol/agent.json` | `timcontrol-agent.service`（root） |
| 中转 VPS 服务 | `17880/TCP`（信令与加密隧道） | `/etc/timcontrol/relay.json` | `timcontrol-relay.service` |
| Mac 控制端 | 无监听端口 | Electron `localStorage`（仅存本机） | `/Applications/TimControl.app` |
