# TimControl

私有、安全、全权限跨平台远程控制软件 —— 专为 **Mac 主控端 + 家里 Unraid 虚拟机 / 实体 Windows + 外出远程穿透 + 海外 Ubuntu VPS** 场景设计。

## 核心特性

- **双通道智能路由（告别微软 RDP 不稳定）**
  - **在家**：自动优先走家庭局域网直连（1~5ms 超低延迟、高画质，不绕行海外 VPS），支持 UDP 局域网自动发现。
  - **外出**：通过你自己的海外 Ubuntu VPS 轻量中继无缝穿透连接家中所有机器，无需路由器端口映射，网络切换/休眠唤醒后自动重连。
- **真正的完全权限**
  - **Windows**：以 `LocalSystem` 权限注册为系统服务（开机未登录即在线），支持自动切入 `Winlogon` 安全桌面操作 **UAC 提权弹窗、锁屏/登录界面、任务管理器**，并支持发送系统级 **Ctrl+Alt+Del**；兼容 Unraid 无物理显示器虚拟机。
  - **Ubuntu**：以 `root` 权限运行 systemd 服务，支持 X11 + 内核级 `/dev/uinput` 全局键鼠输入，附带**一键无头虚拟桌面脚本**（Xorg Dummy + XFCE4），纯命令行海外 VPS 也能秒变 1080p 图形桌面。
- **桌面 + 救火利器一体化**
  - 实时脏矩形压缩远程桌面（多显示器切换、Mac `⌘→Ctrl / ⌘→Win` 键位映射、双向剪贴板）。
  - 内置 **SYSTEM PowerShell / Root Bash 交互式终端**（即使图形界面卡死也能直接救火）。
  - 内置 **全盘双向文件管理器**（支持拖拽上传/下载）。
- **端到端加密（E2EE）**
  - 客户端与被控端之间采用 **HMAC-SHA256 双向认证 + ECDH P-256 密钥交换 + HKDF-SHA256 + AES-256-GCM** 严格顺序加密。中继服务器仅转发密文，不具备解密任何画面、按键或命令的能力。

---

## 一、通过 GitHub 自动打包并在 Mac 上下载安装

本仓库已内置完整的 GitHub Actions 自动化构建流水线（`.github/workflows/release.yml`）：

1. 在 GitHub 创建一个**私有仓库**（推荐 Private，如 `timcontrol`），将本目录推送上去：
   ```bash
   git init
   git add .
   git commit -m "feat: initial TimControl release"
   git branch -M main
   git remote add origin https://github.com/<你的用户名>/timcontrol.git
   git push -u origin main
   ```
2. 推送版本标签触发云端自动编译（约 3~5 分钟自动编译 macOS arm64/x64 `.dmg`、Windows `.exe`、Ubuntu `amd64/arm64` 静态二进制）：
   ```bash
   git tag v0.1.0
   git push origin v0.1.0
   ```
   （也可以直接在 GitHub 仓库的 **Actions → Build & Release TimControl → Run workflow** 手动点击触发。）
3. 在你的 **Mac** 上打开 GitHub 仓库 → **Releases**：
   - Apple Silicon（M1/M2/M3/M4）下载 `TimControl-0.1.0-mac-arm64.dmg`
   - Intel Mac 下载 `TimControl-0.1.0-mac-x64.dmg`
4. 双击 `.dmg` 将 **TimControl** 拖入「应用程序」。
   > **提示**：由于开源自编译应用未经过 Apple 付费开发者公证，首次打开若提示“已损坏/无法验证开发者”，在 Mac 终端执行一次即可：
   > ```bash
   > xattr -cr /Applications/TimControl.app
   > ```

---

## 二、部署步骤（3 步全网打通）

### 第 1 步：在你的海外 Ubuntu VPS 上部署中继枢纽（Relay）

从 GitHub Releases 下载 `timcontrol-relay-linux-amd64` 和 `install-relay.sh` 到 VPS，然后执行：

```bash
chmod +x install-relay.sh timcontrol-relay-linux-amd64
sudo ./install-relay.sh --binary ./timcontrol-relay-linux-amd64 --port 17880
```

安装完成后会输出你的 **`Relay URL`**（如 `ws://1.2.3.4:17880`）和 **`Relay Secret`**，保存备用！

> 进阶：若给 VPS 绑定了域名，用 Caddy 反代到 `127.0.0.1:17880` 即可使用 `wss://relay.yourdomain.com`。

### 第 2 步：在家里 Windows 电脑 / Unraid Windows 虚拟机安装被控端

从 GitHub Releases 下载 `timcontrol-agent-windows-amd64.exe` 和 `install-agent.ps1`，以**管理员身份**打开 PowerShell 运行：

```powershell
Set-ExecutionPolicy -Scope Process Bypass
.\install-agent.ps1 `
  -RelayURL "ws://你的VPS_IP:17880" `
  -RelaySecret "你的RelaySecret" `
  -AccessSecret "你自定义的强密码（供Mac连接用）" `
  -Name "Unraid-Win11-VM" `
  -Group "Unraid VM"
```

安装后会自动注册为 **`TimControlAgent`（LocalSystem 开机自启服务）**，放行局域网直连端口 `17890/TCP` 与发现端口 `17891/UDP`，并开启 `SoftwareSASGeneration` 支持 `Ctrl+Alt+Del`。

### 第 3 步：在海外 Ubuntu VPS / Unraid Ubuntu 虚拟机安装被控端

从 GitHub Releases 下载 `timcontrol-agent-linux-amd64`、`install-agent.sh` 和 `setup-headless-desktop.sh`：

```bash
chmod +x install-agent.sh setup-headless-desktop.sh timcontrol-agent-linux-amd64
sudo ./install-agent.sh \
  --binary ./timcontrol-agent-linux-amd64 \
  --relay "ws://你的VPS_IP:17880" \
  --relay-secret "你的RelaySecret" \
  --access-secret "你自定义的强密码" \
  --name "Overseas-Ubuntu-VPS" \
  --group "Overseas VPS"
```

如果该 Ubuntu VPS / 虚拟机没有图形桌面，再运行一行即可启用 1080p 虚拟桌面（Xorg Dummy + XFCE4）：

```bash
sudo ./setup-headless-desktop.sh
```

### 第 4 步：打开 Mac 上的 TimControl

点击左上角齿轮「设置」：
- 填入 **VPS 中继地址（Relay URL）**
- 填入 **中继密钥（Relay Secret）**
- 填入 **默认端到端访问密钥（Access Secret）**

保存后，家里所有的 Unraid 虚拟机、Windows 物理机和海外 Ubuntu VPS 会立刻出现在左侧列表，点击**智能连接**即可！

---

## 三、在当前 Windows 测试机上立刻本地体验

1. 启动本地中继服务（可选，用于模拟 VPS 中继）：
   ```powershell
   .\bin\timcontrol-relay-windows-amd64.exe --listen :17880 --secret test-relay-secret
   ```
2. 启动本地 Windows 被控端（测试模式，无需安装服务即可先体验）：
   ```powershell
   .\bin\timcontrol-agent-windows-amd64.exe --relay ws://127.0.0.1:17880 --relay-secret test-relay-secret --access-secret test-e2ee-secret --name "Local-Win-Test" --group "Home LAN"
   ```
3. 启动桌面控制端：
   ```powershell
   cd desktop
   npm start
   ```
