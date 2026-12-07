#!/usr/bin/env bash
set -euo pipefail

# One-click Headless Virtual Desktop (Xorg Dummy + XFCE4) for Ubuntu VPS / Unraid Ubuntu VM
# Gives your headless Ubuntu server a crisp 1920x1080 virtual desktop controllable by WANG Control!

if [[ $EUID -ne 0 ]]; then
  echo "请使用 sudo 或 root 运行此脚本。"
  exit 1
fi

DESKTOP_USER="${1:-root}"
RESOLUTION="${2:-1920x1080}"

echo "[1/4] 安装 Xorg 虚拟显卡驱动与轻量 XFCE4 桌面..."
export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y \
  xserver-xorg-core \
  xserver-xorg-video-dummy \
  xserver-xorg-input-void \
  x11-xserver-utils \
  dbus-x11 \
  xfce4 \
  xfce4-terminal \
  xclip \
  fonts-noto-cjk

echo "[2/4] 生成虚拟显示器配置 /etc/X11/xorg-wangcontrol-dummy.conf ($RESOLUTION)..."
cat >/etc/X11/xorg-wangcontrol-dummy.conf <<'EOF'
Section "Device"
    Identifier "DummyDevice"
    Driver "dummy"
    VideoRam 256000
EndSection

Section "Monitor"
    Identifier "DummyMonitor"
    HorizSync 28.0-80.0
    VertRefresh 48.0-75.0
    Modeline "1920x1080_60.00" 173.00 1920 2048 2248 2576 1080 1083 1088 1120 -hsync +vsync
    Modeline "1280x720_60.00"  74.50  1280 1344 1472 1664 720  723  728  748  -hsync +vsync
EndSection

Section "Screen"
    Identifier "DummyScreen"
    Device "DummyDevice"
    Monitor "DummyMonitor"
    DefaultDepth 24
    SubSection "Display"
        Depth 24
        Modes "1920x1080_60.00" "1280x720_60.00"
    EndSubSection
EndSection
EOF

echo "[3/4] 创建虚拟桌面 systemd 服务 (wangcontrol-desktop.service)..."
cat >/usr/local/bin/wangcontrol-start-desktop.sh <<EOF
#!/usr/bin/env bash
set -euo pipefail
export DISPLAY=:0
Xorg :0 -config /etc/X11/xorg-wangcontrol-dummy.conf -noreset +extension GLX +extension RANDR +extension RENDER +extension XTEST &
XPID=\$!
sleep 2
exec su - "${DESKTOP_USER}" -c "DISPLAY=:0 dbus-launch --exit-with-session startxfce4"
wait \$XPID
EOF
chmod +x /usr/local/bin/wangcontrol-start-desktop.sh

cat >/etc/systemd/system/wangcontrol-desktop.service <<EOF
[Unit]
Description=WANG Control Headless Virtual Desktop (Xorg Dummy + XFCE4)
After=network.target

[Service]
Type=simple
ExecStart=/usr/local/bin/wangcontrol-start-desktop.sh
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF

echo "[4/4] 启动虚拟桌面并重启 WANG Control Agent..."
systemctl daemon-reload
systemctl enable --now wangcontrol-desktop
systemctl restart wangcontrol-agent 2>/dev/null || true

echo ""
echo "=== 无头虚拟桌面配置完成！(1920x1080, DISPLAY=:0) ==="
echo "现在直接用 Mac 上的 WANG Control 连接这台 Ubuntu VPS，即可看到完整图形桌面！"
