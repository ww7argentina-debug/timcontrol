# WANG Control

私有部署、全权限、端到端加密的跨平台远程控制与全球节点监控软件 —— 专为 **macOS & Windows 双平台主控端 + macOS（M 芯片 / Intel / 无屏 Mac mini）+ Windows 10/11（物理机 / UNRAID 虚拟机）+ UNRAID NAS + Ubuntu / Debian 桌面版与公网 VPS** 打造。

---

## 核心特性

- **多级智能直连与穿透路由**：
  - **家庭局域网设备**：按 **局域网 IPv4 直连（< 5ms）→ 公网直连 / DDNS → 公网 IPv6 直连 → WebRTC P2P 打洞 → 海外 VPS 加密中转** 自动竞速连通；
  - **公网 VPS**：默认开启 `17890/TCP` 端到端加密直连优先，遇防火墙拦截自动回退 P2P / 中转，亦可随时手动指定中转借道加速；
  - **中转 VPS**：默认 1 跳直连本机公网/TLS 端口，故障时自动容灾切换备用节点。
- **GPU 零拷贝 4K 60/120Hz 超低延迟串流**：
  - Windows 被控端支持 DXGI `ddagrab` → D3D11 显存零拷贝直通 `NVENC / AMF / QSV` 硬件编码（~0% CPU 占用），自动匹配物理显示器刷新率并遵守 H.264 Level 5.2 规范；
  - 控制端支持 **H.264 / H.265 (HEVC) / 分块增量流** 一键切换，macOS 走 Apple VideoToolbox、Windows 走 DXVA/D3D11 WebCodecs 硬件解码 + VSync 合帧渲染。
- **全权限系统级控制**：
  - **macOS（M 芯片 / Intel / 无显示器 Mac mini）**：原生调用 `ScreenCaptureKit` + `VideoToolbox` GPU 零拷贝硬编（H.264 / H.265，免装 FFmpeg），内置 `CGVirtualDisplay` 动态虚拟显示器（无物理屏自动启用 1080p/2K/4K HiDPI）、顶部菜单栏状态图标（实时在线/中转状态、一键开权限、弹窗改密）、`CGEvent` 键鼠与中文输入、`NSPasteboard` 双向剪贴板与 `zsh` 终端。
  - **Windows**：以 `LocalSystem` 服务运行（Session 0 + Session 1 桌面工作进程），完整支持 UAC 管理员弹窗、锁屏登录界面、系统级 `Ctrl+Alt+Del`（`SendSAS`）、实时远程锁屏。
  - **Ubuntu / Debian**：以 `root` 权限 `systemd` 服务运行，支持 X11 桌面/登录界面采集、`/dev/uinput` + XTest 精准输入，以及无头虚拟桌面。
  - **UNRAID NAS 专版**：针对 U 盘启动零写入损耗优化，支持实时硬件监控、Root 终端、全盘文件管理，以及**内置网页（`<webview>` 隔离会话）+ 一键内网端口穿透**，直接打开 UNRAID 后台、爱快/OpenWrt 路由器与光猫页面。
- **全球节点监控大屏 & 流量统计**：
  - 交互式 3D 点阵地球、实时全网带宽曲线、节点 CPU/内存/磁盘/月流量进度条与三网（电信 CT / 联通 CU / 移动 CM）IPv4 TCPing 延迟探针；
  - 支持多 VPS 中转热加载推送、一键远程改名、单台/批量远程升级，以及在线将普通公网 VPS 一键升级/降级为中转 VPS。
- **千兆流水线二进制文件传输 & 精准拖入文件夹**：
  - 6 MB 滑动窗口纯二进制 E2EE 传输（无 Base64/JSON 膨胀）；
  - 从控制端直接拖拽文件到远程 Windows 画面中**已打开的资源管理器文件夹窗口**即可直传该目录（空白处自动落到真实用户桌面），拖放过程零全屏暗色遮挡；
  - 全盘文件管理器支持批量上传时**每完成一个文件实时上屏显示**，支持随时取消。
- **实时 Windows 系统显示缩放（DPI）**：在控制端工具栏一键实时切换远程 Windows 的 `100%–350%` 系统 DPI 缩放，4K 屏幕字体图标矢量高清放大，画面始终完整铺满窗口。
- **原生操作手感、端到端加密（E2EE）与跨机加密配置同步**：
  - 支持远程原生输入法直通与本地中文输入法锚定选词双模式切换、双向文字/截图剪贴板自动同步、沉浸式自动隐藏全屏工具栏、全界面防抖动固定尺寸设计；
  - HMAC-SHA256 双向认证 + ECDH P-256 + HKDF-SHA256 + AES-256-GCM 严格序号防重放，支持在线一键远程同步更换设备密钥；
  - **端到端加密配置同步与多渠道灾备（Mac ↔ Windows 自动秒级同步）**：本地 `PBKDF2-SHA256 (310,000 次) + AES-256-GCM` 零知识加密全部中转节点、主机密钥、分组排序、监控大屏与穿透书签，支持 **多中转 VPS 自动镜像 + WebSocket 秒级热同步**、**Gmail OAuth2 直连 Google 云盘（`drive.file` 最小权限）一键备份/恢复**、**本地云盘目录（Google Drive / iCloud Drive / OneDrive）自动双写**，以及离线 `.wangvault` 导出/导入（主密码由 macOS 钥匙串 / Windows DPAPI 安全保管）。

---

## 安装与升级指南

### 1. macOS 主控端（Apple Silicon M 系列 & Intel）

#### 方式 A：图形安装包（推荐）
1. 前往 [Releases 最新版本](https://github.com/wwintj/wangcontrol/releases/latest) 下载对应芯片的 `.dmg`：
   - Apple Silicon（M1/M2/M3/M4）：`WangControl-x.x.x-mac-arm64.dmg`
   - Intel Mac：`WangControl-x.x.x-mac-x64.dmg`
2. 双击挂载后将 `WangControl.app` 拖入「应用程序（`/Applications`）」。
3. 首次打开若 macOS 提示未公证，执行一次隔离属性清理即可：
   ```bash
   xattr -cr /Applications/WangControl.app
   ```

#### 方式 B：终端一行命令安装 / 升级 / 卸载
```bash
curl -fsSL https://github.com/wwintj/wangcontrol/releases/latest/download/wangcontrol-mac.sh -o /tmp/wangcontrol-mac.sh && bash /tmp/wangcontrol-mac.sh install
```

安装后随时可用命令行管理：
```bash
wangcontrol-ctl status      # 查看当前版本与最新版本
wangcontrol-ctl upgrade     # 一键下载最新 .dmg 覆盖升级并重启
wangcontrol-ctl uninstall   # 一键卸载（加 --purge 同时清理本地配置）
```

#### 日常应用内一键更新
- 打开 **WANG Control**，点击左侧边栏底部 **「发现新版 / 检查更新」** 或顶部 `⚙️` → **「软件更新」**，即可一键下载安装并自动重启（自动保留已存密钥、配置与 macOS 本地网络授权）。

---

### 2. Windows 主控端（Windows 10 / 11 x64 便携绿色版）

> **注意区分两个 Windows 安装包**：
> - **`WangControl-x.x.x-win-x64.exe`**：**Windows 主控端**（装在你手上用来控制其他电脑/VPS/UNRAID 的客户端软件）；
> - **`WangControl-Agent-Setup-windows-amd64.exe`**：**Windows 被控端**（装在被远程控制的 Windows 主机上的后台服务）。

#### 安装与使用步骤
1. 前往 [Releases 最新版本](https://github.com/wwintj/wangcontrol/releases/latest) 下载 **`WangControl-x.x.x-win-x64.exe`**（单文件绿色便携版，免安装）。
2. 放到任意常用目录（如 `D:\Apps\WangControl\` 或桌面），**双击直接运行**（可右键固定到开始菜单或任务栏）：
   - 若 Windows Defender SmartScreen 首次提示「已保护你的电脑」，点击 **「更多信息」→「仍要运行」**；
   - 若 Windows 防火墙弹出网络访问提示，勾选「专用网络」并点击 **「允许访问」** 以启用局域网自动发现与超低延迟直连。
3. **功能与 macOS 主控端完全一致**：
   - 自动扫描同局域网设备（UDP 17891）并优先局域网直连；
   - 通过 Windows GPU（DXVA / D3D11）WebCodecs 硬件解码 4K 60/120Hz `H.264 / H.265` 画面；
   - 支持全球节点监控大屏、多中转管理、UNRAID 内置网页与内网穿透、千兆二进制文件传输、管理员终端等全部功能；
   - 所有中转配置、已存设备密钥和分组排序自动保存在 `%APPDATA%\WangControl`（更换新版 `.exe` 后配置自动继承不丢失）。

#### 日常更新方式
- 点击左侧边栏底部 **「发现新版 / 检查更新」** 或顶部 `⚙️` → **「软件更新」**，点击下载新版 `WangControl-x.x.x-win-x64.exe` 替换运行即可（现有密钥与设置全部自动保留）。

---

### 3. Windows 10 / 11 被控端（物理机 & UNRAID 虚拟机）

#### 方式 A：双击图形安装向导（推荐，免敲命令）
1. 前往 [Releases 最新版本](https://github.com/wwintj/wangcontrol/releases/latest) 下载 **`WangControl-Agent-Setup-windows-amd64.exe`**。
2. 右键以管理员身份运行（或直接双击允许 UAC 提权）：
   - 填写设备名称（如 `Win11-PC`）、自定义强访问密码（或点「随机生成」）；
   - 如仅在局域网内使用，中转 VPS 栏留空即可；
   - 点击 **「一键安装 / 保存并启动」**。
3. 向导会自动安装到 `C:\Program Files\WangControl\`、注册开机自启的 `LocalSystem` 服务 `WangControlAgent` 并放行 Windows 防火墙端口（`17890/TCP`、`17891/UDP`）。若本机曾安装旧版 TimControl，会自动无损迁移配置并清理旧服务。
4. 如本机装有 NVIDIA / AMD / Intel 显卡，后台还会自动就绪 `ffmpeg` 以启用 **DXGI 零拷贝 4K 60/120Hz 硬件编码**（~0% CPU）。

#### 方式 B：PowerShell 一键安装 / 迁移脚本
以**管理员身份**打开 PowerShell 运行（仅局域网直连时去掉 `-RelayURL` 和 `-RelaySecret` 即可）：
```powershell
irm https://github.com/wwintj/wangcontrol/releases/latest/download/wangcontrol-win.ps1 -OutFile $env:TEMP\wangcontrol-win.ps1
powershell -ExecutionPolicy Bypass -File $env:TEMP\wangcontrol-win.ps1 install `
  -AccessSecret "你的访问密钥" `
  -Name "Win11-PC" `
  -Group "Home LAN"
```

安装后可在任意管理员 PowerShell 中使用：
```powershell
wangcontrol-ctl status      # 查看服务运行状态与版本
wangcontrol-ctl upgrade     # 在线拉取最新版并自动重启服务
wangcontrol-ctl uninstall   # 卸载服务与防火墙规则（加 -Purge 清理配置）
```

#### 日常远程一键升级
- 在主控端连上 Windows 后，点击顶部工具栏 **「升级」** 或前往 **「偏好设置 → 软件更新」** 即可查看版本并远程一键升级；升级完成后会自动重启被控端服务并在重连后校验新版本号。

---

### 4. macOS 被控端（M 芯片 Mac / Intel Mac / 无显示器 Mac mini）

> 可与 macOS 主控端 `WangControl.app` 在同一台 Mac 上完美共存（应用与配置目录互相独立，免 `sudo`，零外部依赖）。

1. **推荐方式**：在任意主控端点击左侧 **「+ 添加主机 → macOS 主机」**，可自定义备注名、密码和**无屏 Mac mini 虚拟显示器模式**，一键复制带全套中转节点的安装命令。
2. 或直接在目标 Mac 终端运行：
   ```bash
   curl -fsSL https://github.com/wwintj/wangcontrol/releases/latest/download/wangcontrol-mac-agent.sh -o /tmp/wc-mac-agent.sh && bash /tmp/wc-mac-agent.sh install
   ```
3. 首次安装后，点击屏幕右上角 **WANG Control 菜单栏图标** 即可：
   - 一眼查看在线/中转/连接状态（绿/蓝/橙灯）；
   - 点击权限条目一键跳转系统设置勾选 **「屏幕录制」** 与 **「辅助功能」**；
   - 随时切换 **无显示器 Mac mini 虚拟显示器**（自动 / 1080p HiDPI / 2K HiDPI / 4K / 关闭）；
   - 一键复制密钥、弹窗实时改密、检查升级与查看日志；
   - 命令行也可随时运行 `wangcontrol-agent-ctl status | upgrade | permissions | restart | uninstall`。

---

### 5. UNRAID NAS 被控端（一键接入 + 远程看内网路由器/光猫）

1. 在主控端点击左侧边栏 **「UNRAID」** 分组旁的 **`+ 添加`**，一键复制安装命令；
2. 打开 UNRAID 网页终端粘贴回车即可（自动持久化到 `/boot/config/plugins/wangcontrol/` 并随开机自启，运行时流量日志存放在内存盘 `/var/run/wangcontrol/`，**零 U 盘写入损耗**）；
3. 上线后在主控端可直接点击设备右侧 `🌐` 图标或在顶部切换 **「网页 / 穿透」**，通过端到端加密通道内置打开对方 UNRAID 后台、爱快/OpenWrt 路由器、光猫或 Docker WebUI。

---

### 5. Ubuntu 24.04 桌面版被控端（一行命令全自动，直接生成密钥）

在 Ubuntu 桌面打开终端（`Ctrl + Alt + T`）直接粘贴这一行（无需任何参数）：

```bash
curl -fsSL https://github.com/wwintj/wangcontrol/releases/latest/download/wangcontrol-linux.sh -o /tmp/wc.sh && bash /tmp/wc.sh
```

脚本会自动完成全部操作：
- 自动下载最新版 `wangcontrol-agent`（自动识别 `amd64` / `arm64`）并安装 `xclip`、`xdotool`、`ffmpeg`、开启 `/dev/uinput`；
- **自动配置 Ubuntu 24.04 GDM3 切换到 X11 兼容模式**（避免 Wayland 黑屏）；
- 自动注册开机自启的 `root` 服务 `wangcontrol-agent`、放行 UFW 防火墙（`17890/tcp`、`17891/udp`）并归入 `Home LAN`；
- **自动生成连接密钥**，安装结束直接在终端框出 **设备名称 + 局域网 IP + 连接密钥**。

#### 常用管理命令
```bash
sudo wangcontrol-ctl status            # 随时查看服务状态、局域网 IP 与连接密钥
sudo wangcontrol-ctl upgrade           # 一键在线升级（保留全部配置和密钥）
sudo wangcontrol-ctl migrate           # 从旧版 TimControl 无损迁移到 WANG Control
sudo wangcontrol-ctl uninstall         # 卸载服务（加 --purge 清理 /etc/wangcontrol）
sudo journalctl -u wangcontrol-agent -n 50 --no-pager   # 查看实时运行日志
```

---

### 6. 海外 Ubuntu / Debian 中转 VPS 与公网 VPS 一键部署（一行命令，免手动 `sudo`）

#### 方式 A：新装中转 VPS（中转 + 零冗余无桌面被控端 + 自动密钥 + 全系防火墙 + 自动 HTTPS/WSS + DNS/DDNS 自检）

```bash
# 有域名（推荐：443 空闲自动签 Let's Encrypt 证书；443 被占用自动用现成证书跑 17881，零影响现有 Nginx/面板）
curl -fsSL https://github.com/wwintj/wangcontrol/releases/latest/download/wangcontrol-linux.sh -o /tmp/wc.sh && bash /tmp/wc.sh install-vps --domain 你的域名

# 无域名（纯 IP 直连，免改任何参数直接复制运行）
curl -fsSL https://github.com/wwintj/wangcontrol/releases/latest/download/wangcontrol-linux.sh -o /tmp/wc.sh && bash /tmp/wc.sh install-vps
```

#### 方式 B：新公网 VPS 接入（默认公网直连优先 + 中转自动兜底）
- 直接在主控端点击左侧边栏 **「+ 添加主机 → 公网 VPS」**，一键复制命令粘贴到任意新 Linux VPS 终端回车，10 秒自动上线：
  - 默认以 `--no-beacon` 启动：开启 `17890/TCP` 端到端加密直连监听（并自动放行本机 UFW/firewalld），关闭无意义的局域网 UDP 广播；
  - 若云厂商网页安全组未放行 `17890/TCP`，会自动无缝回退 P2P 或中转 VPS 兜底；如希望彻底禁入站端口，可将命令中的 `--no-beacon` 改为 `--no-lan`；
  - 如需在无显示器 Linux VPS/VM 上启用 1080p 虚拟桌面，只需在安装命令末尾加 `--with-desktop`，或事后执行 `wangcontrol-ctl install-desktop`。

#### 方式 C：从旧版 TimControl (v0.6.x) 一键无损迁移
```bash
curl -fsSL https://github.com/wwintj/wangcontrol/releases/latest/download/wangcontrol-linux.sh -o /tmp/wc.sh && bash /tmp/wc.sh migrate
```

---

## 实战踩坑与常见问题排查手册

### 一、macOS 控制端常见问题

#### 1. macOS 15 Sequoia 局域网无法发现或连不上 Windows（报错 `EHOSTUNREACH` / 一直超时）
- **原因**：macOS 15 Sequoia 通过二进制 Mach-O `LC_UUID` 识别 App 的「本地网络」权限；系统代理（Clash / Surge / Mihomo）也可能劫持渲染进程局域网 WebSocket。
- **内置修复**：
  - 所有正式发布版 `.dmg` 在打包阶段都会通过 `desktop/scripts/after-pack.cjs` 为主程序及全部 Helper 注入唯一 `LC_UUID`（派生自 `com.wangcontrol.desktop`）并重新签入网络 entitlements；
  - 扫描局域网时自动发送 `_wangcontrol._tcp.local` mDNS 查询触发系统授权弹窗，且 WebSocket 连接在 Electron 主进程直连以绕过系统代理。
- **手动排查**：
  1. 打开 **系统设置 → 隐私与安全性 → 本地网络**，确认 **WANG Control** 开关为开启状态；
  2. 若希望每次覆盖升级后 macOS 永久记住本地网络授权，可在钥匙串中创建一个名为 `WangControl Local Sign` 的自签名代码签名证书，应用内升级脚本会自动检测并用它重签保留授权。

#### 2. 首次打开 Mac App 提示「已损坏，无法打开」或「无法验证开发者」
```bash
xattr -cr /Applications/WangControl.app
```

---

### 二、Windows 主控端常见问题

1. **首次双击提示 Windows SmartScreen 拦截**：点 **「更多信息」→「仍要运行」** 即可（私有发布未购买商业 EV 签名证书）。
2. **扫描不到同局域网设备**：检查当前 Wi-Fi/以太网配置是否为「专用网络」，并在 Windows Defender 防火墙允许 `WangControl` 访问专用网络。
3. **如何备份/迁移主控端配置**：Windows 主控端数据位于 `%APPDATA%\WangControl`，或直接在应用内复制中转列表与设备密钥即可。

---

### 三、Windows 被控端快速排查

```powershell
# 查看当前内存中正在运行的真实版本号、显示器与实时遥测
Invoke-RestMethod http://127.0.0.1:17890/health

# 查看磁盘上已安装的版本号
& "C:\Program Files\WangControl\wangcontrol-agent.exe" -version

# 查看服务状态
Get-Service WangControlAgent
```

---

### 四、Ubuntu / Debian 快速排查

```bash
sudo systemctl status wangcontrol-agent      # 确认服务为 active (running)
curl -s http://127.0.0.1:17890/health        # 确认本地健康接口返回 JSON
sudo ufw status                              # 若开启防火墙，确保放行 17890/tcp（局域网另放行 17891/udp）
```

---

## 端口与配置文件速查

| 组件 | 默认端口 | 配置文件 / 数据路径 | 系统服务 / 程序路径 |
| --- | --- | --- | --- |
| macOS 主控端 | 无监听端口 | Electron `localStorage`（仅存本机） | `/Applications/WangControl.app` |
| Windows 主控端 | 无监听端口 | `%APPDATA%\WangControl`（仅存本机） | `WangControl-x.x.x-win-x64.exe`（单文件便携版） |
| Windows 被控端 | `17890/TCP`（直连）、`17891/UDP`（发现） | `C:\ProgramData\WangControl\agent.json` | `WangControlAgent`（LocalSystem） |
| UNRAID 被控端 | `17890/TCP`（直连）、`17891/UDP`（发现） | `/boot/config/plugins/wangcontrol/agent.json` | `/usr/local/bin/wangcontrol-agent`（开机自启） |
| Ubuntu / 公网 VPS 被控端 | `17890/TCP`（直连）、`17891/UDP`（仅局域网） | `/etc/wangcontrol/agent.json` | `wangcontrol-agent.service`（root） |
| 中转 VPS 服务 | `17880/TCP` / `443/TCP`（信令与加密隧道） | `/etc/wangcontrol/relay.json` | `wangcontrol-relay.service` |
