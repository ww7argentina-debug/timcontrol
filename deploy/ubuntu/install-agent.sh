#!/usr/bin/env bash
set -euo pipefail

# WANG Control Ubuntu Root Agent Installer (systemd root service + /dev/uinput + clipboard tools)
# Usage:
#   sudo ./install-agent.sh --binary ./wangcontrol-agent-linux-amd64 \
#     --relay "wss://your-relay.example.com" --relay-secret "SECRET" --access-secret "E2EE_SECRET" \
#     --name "Overseas-VPS" --group "Overseas VPS"

BINARY="./wangcontrol-agent-linux-amd64"
RELAY_URL=""
RELAY_SECRET=""
ACCESS_SECRET=""
NAME="$(hostname)"
GROUP="Ubuntu / VPS"
LAN_PORT="17890"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --binary) BINARY="$2"; shift 2 ;;
    --relay) RELAY_URL="$2"; shift 2 ;;
    --relay-secret) RELAY_SECRET="$2"; shift 2 ;;
    --access-secret) ACCESS_SECRET="$2"; shift 2 ;;
    --name) NAME="$2"; shift 2 ;;
    --group) GROUP="$2"; shift 2 ;;
    --lan-port) LAN_PORT="$2"; shift 2 ;;
    *) echo "Unknown arg: $1"; exit 1 ;;
  esac
done

if [[ $EUID -ne 0 ]]; then
  echo "请使用 sudo 或 root 权限运行本脚本。"
  exit 1
fi

if [[ ! -f "$BINARY" ]]; then
  echo "未找到可执行文件: $BINARY"
  exit 1
fi

echo "[1/5] 安装二进制到 /usr/local/bin/wangcontrol-agent..."
systemctl stop wangcontrol-agent 2>/dev/null || true
install -m 0755 "$BINARY" /usr/local/bin/wangcontrol-agent

echo "[2/5] 启用内核 uinput 模块（全局输入权限）..."
modprobe uinput 2>/dev/null || true
echo "uinput" > /etc/modules-load.d/wangcontrol-uinput.conf

if command -v apt-get >/dev/null 2>&1; then
  apt-get update -qq || true
  apt-get install -y -qq xclip >/dev/null 2>&1 || true
fi

echo "[3/5] 写入配置文件 /etc/wangcontrol/agent.json..."
mkdir -p /etc/wangcontrol
ARGS=(--config /etc/wangcontrol/agent.json --name "$NAME" --group "$GROUP" --lan-port "$LAN_PORT" --save --print-config)
[[ -n "$RELAY_URL" ]] && ARGS+=(--relay "$RELAY_URL")
[[ -n "$RELAY_SECRET" ]] && ARGS+=(--relay-secret "$RELAY_SECRET")
[[ -n "$ACCESS_SECRET" ]] && ARGS+=(--access-secret "$ACCESS_SECRET")
/usr/local/bin/wangcontrol-agent "${ARGS[@]}"

echo "[4/5] 创建 systemd root 服务..."
cat >/etc/systemd/system/wangcontrol-agent.service <<EOF
[Unit]
Description=WANG Control Full-Privilege Remote Desktop Agent
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=root
ExecStart=/usr/local/bin/wangcontrol-agent --config /etc/wangcontrol/agent.json
Restart=always
RestartSec=3
LimitNOFILE=65536

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable --now wangcontrol-agent

echo "[5/5] 开放本地防火墙（如已启用 UFW）..."
if command -v ufw >/dev/null 2>&1 && ufw status | grep -q "Status: active"; then
  ufw allow "${LAN_PORT}/tcp" >/dev/null || true
  ufw allow 17891/udp >/dev/null || true
fi

echo ""
echo "=== WANG Control Ubuntu Root Agent 安装完成！==="
echo "查看状态: systemctl status wangcontrol-agent"
echo "查看日志: journalctl -u wangcontrol-agent -f"
echo "提示: 如果这是纯命令行无桌面的海外 VPS，运行 sudo ./setup-headless-desktop.sh 即可开启完整 1080p 虚拟桌面！"
