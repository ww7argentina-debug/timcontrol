#!/usr/bin/env bash
set -euo pipefail

# TimControl VPS Relay Server One-Click Installer (for your overseas Ubuntu VPS)
# Usage:
#   sudo ./install-relay.sh --binary ./timcontrol-relay-linux-amd64 [--port 17880] [--secret YOUR_SECRET]

BINARY="./timcontrol-relay-linux-amd64"
PORT="17880"
SECRET=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --binary) BINARY="$2"; shift 2 ;;
    --port) PORT="$2"; shift 2 ;;
    --secret) SECRET="$2"; shift 2 ;;
    *) echo "Unknown arg: $1"; exit 1 ;;
  esac
done

if [[ $EUID -ne 0 ]]; then
  echo "请使用 sudo 或 root 运行此脚本。"
  exit 1
fi

if [[ ! -f "$BINARY" ]]; then
  echo "未找到可执行文件: $BINARY"
  exit 1
fi

systemctl stop timcontrol-relay 2>/dev/null || true
install -m 0755 "$BINARY" /usr/local/bin/timcontrol-relay
mkdir -p /etc/timcontrol

if [[ -z "$SECRET" ]]; then
  SECRET="$(head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \n')"
fi

cat >/etc/timcontrol/relay.json <<EOF
{
  "listen_addr": ":${PORT}",
  "relay_secret": "${SECRET}"
}
EOF
chmod 600 /etc/timcontrol/relay.json

cat >/etc/systemd/system/timcontrol-relay.service <<EOF
[Unit]
Description=TimControl VPS Rendezvous & Encrypted Relay Server
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=/usr/local/bin/timcontrol-relay --config /etc/timcontrol/relay.json
Restart=always
RestartSec=3
LimitNOFILE=65536

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable --now timcontrol-relay

if command -v ufw >/dev/null 2>&1 && ufw status | grep -q "Status: active"; then
  ufw allow "${PORT}/tcp" >/dev/null || true
fi

PUBLIC_IP="$(curl -fsSL --max-time 4 https://api.ipify.org 2>/dev/null || echo 'YOUR_VPS_IP')"

echo ""
echo "=========================================================="
echo "  TimControl 中转 VPS 服务器部署成功！"
echo "=========================================================="
echo "  中转地址 (Relay URL)    : ws://${PUBLIC_IP}:${PORT}"
echo "  中转密钥 (Relay Secret) : ${SECRET}"
echo "  健康检查                : http://${PUBLIC_IP}:${PORT}/health"
echo "----------------------------------------------------------"
echo "  建议：若绑定了域名，可配合 Caddy/Nginx 反向代理到 127.0.0.1:${PORT}"
echo "        即可使用 wss://relay.yourdomain.com（同时端到端内容本身已用 AES-256-GCM 加密）。"
echo "=========================================================="
