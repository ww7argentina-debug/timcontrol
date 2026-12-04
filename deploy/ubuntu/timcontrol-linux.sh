#!/usr/bin/env bash
set -euo pipefail

# TimControl Ubuntu / 海外 VPS 一键全生命周期管理工具（安装 / 升级 / 卸载 / 虚拟桌面）
# 用法:
#   sudo ./timcontrol-linux.sh install-relay [--port 17880] [--secret ...] [--token ghp_xxx]
#   sudo ./timcontrol-linux.sh install-agent --relay "ws://..." --relay-secret "..." --access-secret "..." [--with-desktop] [--token ghp_xxx]
#   sudo timcontrol-ctl upgrade [--force]
#   sudo timcontrol-ctl uninstall [--purge]
#   sudo timcontrol-ctl status

DEFAULT_REPO="ww7argentina-debug/timcontrol"
CONFIG_DIR="/etc/timcontrol"
ENV_FILE="${CONFIG_DIR}/cli.env"
CTL_BIN="/usr/local/bin/timcontrol-ctl"
AGENT_BIN="/usr/local/bin/timcontrol-agent"
RELAY_BIN="/usr/local/bin/timcontrol-relay"

if [[ $EUID -ne 0 ]]; then
  echo "请使用 sudo 或 root 权限运行本脚本。"
  exit 1
fi

REPO="${TIMCONTROL_GITHUB_REPO:-$DEFAULT_REPO}"
TOKEN="${GITHUB_TOKEN:-${GH_TOKEN:-}}"
RELAY_URL=""
RELAY_SECRET=""
ACCESS_SECRET=""
DEVICE_NAME="$(hostname)"
DEVICE_GROUP="Ubuntu / VPS"
LAN_PORT="17890"
RELAY_PORT="17880"
WITH_DESKTOP="0"
FORCE="0"
PURGE="0"

if [[ -f "$ENV_FILE" ]]; then
  # shellcheck disable=SC1090
  source "$ENV_FILE"
fi

CMD="${1:-help}"
shift || true

while [[ $# -gt 0 ]]; do
  case "$1" in
    --repo) REPO="$2"; shift 2 ;;
    --token) TOKEN="$2"; shift 2 ;;
    --relay) RELAY_URL="$2"; shift 2 ;;
    --relay-secret|--secret) RELAY_SECRET="$2"; shift 2 ;;
    --access-secret) ACCESS_SECRET="$2"; shift 2 ;;
    --name) DEVICE_NAME="$2"; shift 2 ;;
    --group) DEVICE_GROUP="$2"; shift 2 ;;
    --lan-port) LAN_PORT="$2"; shift 2 ;;
    --port) RELAY_PORT="$2"; shift 2 ;;
    --with-desktop) WITH_DESKTOP="1"; shift ;;
    --force) FORCE="1"; shift ;;
    --purge) PURGE="1"; shift ;;
    *) echo "未知参数: $1"; exit 1 ;;
  esac
done

detect_arch() {
  case "$(uname -m)" in
    x86_64|amd64) echo "amd64" ;;
    aarch64|arm64) echo "arm64" ;;
    *) echo "不支持的架构: $(uname -m)" >&2; exit 1 ;;
  esac
}

save_env() {
  mkdir -p "$CONFIG_DIR"
  cat >"$ENV_FILE" <<EOF
REPO="${REPO}"
TOKEN="${TOKEN}"
EOF
  chmod 600 "$ENV_FILE"
}

install_self_ctl() {
  local self_path
  self_path="$(cd "$(dirname "$0")" && pwd)/$(basename "$0")"
  if [[ "$self_path" != "$CTL_BIN" ]]; then
    install -m 0755 "$self_path" "$CTL_BIN"
  fi
}

fetch_release_json() {
  if [[ -z "$TOKEN" ]] && command -v gh >/dev/null 2>&1 && gh auth status >/dev/null 2>&1; then
    gh api "repos/${REPO}/releases/latest"
    return
  fi
  local auth_header=()
  [[ -n "$TOKEN" ]] && auth_header=(-H "Authorization: Bearer ${TOKEN}")
  curl -fsSL -H "Accept: application/vnd.github+json" "${auth_header[@]}" \
    "https://api.github.com/repos/${REPO}/releases/latest"
}

download_asset() {
  local asset_name="$1"
  local dst_path="$2"

  if [[ -z "$TOKEN" ]] && command -v gh >/dev/null 2>&1 && gh auth status >/dev/null 2>&1; then
    local tmpdir
    tmpdir="$(mktemp -d)"
    gh release download --repo "$REPO" --pattern "$asset_name" --dir "$tmpdir"
    install -m 0755 "${tmpdir}/${asset_name}" "$dst_path"
    rm -rf "$tmpdir"
    return
  fi

  local json dl_url
  json="$(fetch_release_json)" || {
    echo "获取 GitHub Release 失败！私有仓库请通过 --token ghp_xxx 传入访问令牌。" >&2
    exit 1
  }
  dl_url="$(python3 -c '
import json, sys
rel = json.load(sys.stdin)
name = sys.argv[1]
use_api = sys.argv[2] == "1"
for a in rel.get("assets", []):
    if a["name"] == name:
        print(a["url"] if use_api else a["browser_download_url"])
        sys.exit(0)
sys.exit(1)
' "$asset_name" "$([[ -n "$TOKEN" ]] && echo 1 || echo 0)" <<<"$json")"

  local tmpfile="${dst_path}.tmp"
  if [[ -n "$TOKEN" ]]; then
    curl -fSL -H "Authorization: Bearer ${TOKEN}" -H "Accept: application/octet-stream" "$dl_url" -o "$tmpfile"
  else
    curl -fSL "$dl_url" -o "$tmpfile"
  fi
  chmod 0755 "$tmpfile"
  mv -f "$tmpfile" "$dst_path"
}

setup_headless_desktop() {
  echo "[TimControl] 正在安装 1080p 无头虚拟桌面 (Xorg Dummy + XFCE4)..."
  export DEBIAN_FRONTEND=noninteractive
  apt-get update
  apt-get install -y \
    xserver-xorg-core xserver-xorg-video-dummy xserver-xorg-input-void \
    x11-xserver-utils dbus-x11 xfce4 xfce4-terminal xclip fonts-noto-cjk

  cat >/etc/X11/xorg-timcontrol-dummy.conf <<'EOF'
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

  cat >/usr/local/bin/timcontrol-start-desktop.sh <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
export DISPLAY=:0
Xorg :0 -config /etc/X11/xorg-timcontrol-dummy.conf -noreset +extension GLX +extension RANDR +extension RENDER +extension XTEST &
XPID=$!
sleep 2
exec dbus-launch --exit-with-session startxfce4
wait $XPID
EOF
  chmod +x /usr/local/bin/timcontrol-start-desktop.sh

  cat >/etc/systemd/system/timcontrol-desktop.service <<'EOF'
[Unit]
Description=TimControl Headless Virtual Desktop (Xorg Dummy + XFCE4)
After=network.target
[Service]
Type=simple
ExecStart=/usr/local/bin/timcontrol-start-desktop.sh
Restart=always
RestartSec=3
[Install]
WantedBy=multi-user.target
EOF

  systemctl daemon-reload
  systemctl enable --now timcontrol-desktop
  systemctl restart timcontrol-agent 2>/dev/null || true
  echo "无头虚拟桌面 (1920x1080) 已启动！"
}

do_install_relay() {
  local arch
  arch="$(detect_arch)"
  save_env
  install_self_ctl

  echo "[1/4] 从 GitHub 下载最新 timcontrol-relay-linux-${arch}..."
  systemctl stop timcontrol-relay 2>/dev/null || true
  download_asset "timcontrol-relay-linux-${arch}" "$RELAY_BIN"

  echo "[2/4] 生成配置文件 ${CONFIG_DIR}/relay.json..."
  mkdir -p "$CONFIG_DIR"
  if [[ -z "$RELAY_SECRET" ]]; then
    if [[ -f "${CONFIG_DIR}/relay.json" ]]; then
      RELAY_SECRET="$(python3 -c "import json; print(json.load(open('${CONFIG_DIR}/relay.json')).get('relay_secret',''))" 2>/dev/null || true)"
    fi
    [[ -z "$RELAY_SECRET" ]] && RELAY_SECRET="$(head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \n')"
  fi

  cat >"${CONFIG_DIR}/relay.json" <<EOF
{
  "listen_addr": ":${RELAY_PORT}",
  "relay_secret": "${RELAY_SECRET}",
  "github_repo": "${REPO}",
  "github_token": "${TOKEN}"
}
EOF
  chmod 600 "${CONFIG_DIR}/relay.json"

  echo "[3/4] 注册并启动 systemd 服务..."
  cat >/etc/systemd/system/timcontrol-relay.service <<EOF
[Unit]
Description=TimControl VPS Rendezvous & Encrypted Relay Server
After=network-online.target
Wants=network-online.target
[Service]
Type=simple
ExecStart=${RELAY_BIN} --config ${CONFIG_DIR}/relay.json
Restart=always
RestartSec=3
LimitNOFILE=65536
[Install]
WantedBy=multi-user.target
EOF
  systemctl daemon-reload
  systemctl enable --now timcontrol-relay

  echo "[4/4] 放行 UFW 防火墙端口 ${RELAY_PORT}/tcp（如启用）..."
  if command -v ufw >/dev/null 2>&1 && ufw status | grep -q "Status: active"; then
    ufw allow "${RELAY_PORT}/tcp" >/dev/null || true
  fi

  local pub_ip
  pub_ip="$(curl -fsSL --max-time 4 https://api.ipify.org 2>/dev/null || echo 'YOUR_VPS_IP')"
  echo ""
  echo "=========================================================="
  echo "  TimControl VPS 中继一键安装完成！"
  echo "  Relay URL    : ws://${pub_ip}:${RELAY_PORT}"
  echo "  Relay Secret : ${RELAY_SECRET}"
  echo "  一键升级命令 : sudo timcontrol-ctl upgrade"
  echo "  一键卸载命令 : sudo timcontrol-ctl uninstall"
  echo "=========================================================="
}

do_install_agent() {
  local arch
  arch="$(detect_arch)"
  save_env
  install_self_ctl

  echo "[1/5] 从 GitHub 下载最新 timcontrol-agent-linux-${arch}..."
  systemctl stop timcontrol-agent 2>/dev/null || true
  download_asset "timcontrol-agent-linux-${arch}" "$AGENT_BIN"

  echo "[2/5] 启用内核 uinput 模块、中文输入工具与 H.264 编码组件..."
  modprobe uinput 2>/dev/null || true
  echo "uinput" >/etc/modules-load.d/timcontrol-uinput.conf
  if command -v apt-get >/dev/null 2>&1; then
    apt-get update -qq || true
    apt-get install -y -qq xclip xdotool ffmpeg >/dev/null 2>&1 || true
  fi

  echo "[3/5] 写入配置文件 ${CONFIG_DIR}/agent.json..."
  mkdir -p "$CONFIG_DIR"
  local args=(--config "${CONFIG_DIR}/agent.json" --name "$DEVICE_NAME" --group "$DEVICE_GROUP" --lan-port "$LAN_PORT" --github-repo "$REPO" --save --print-config)
  [[ -n "$RELAY_URL" ]] && args+=(--relay "$RELAY_URL")
  [[ -n "$RELAY_SECRET" ]] && args+=(--relay-secret "$RELAY_SECRET")
  [[ -n "$ACCESS_SECRET" ]] && args+=(--access-secret "$ACCESS_SECRET")
  [[ -n "$TOKEN" ]] && args+=(--github-token "$TOKEN")
  "$AGENT_BIN" "${args[@]}"

  echo "[4/5] 注册并启动 root systemd 服务..."
  cat >/etc/systemd/system/timcontrol-agent.service <<EOF
[Unit]
Description=TimControl Full-Privilege Remote Desktop Agent
After=network-online.target graphical.target
Wants=network-online.target
[Service]
Type=simple
User=root
ExecStart=${AGENT_BIN} --config ${CONFIG_DIR}/agent.json
Restart=always
RestartSec=3
LimitNOFILE=65536
[Install]
WantedBy=multi-user.target
EOF
  systemctl daemon-reload
  systemctl enable --now timcontrol-agent

  echo "[5/5] 放行局域网防火墙端口（如启用 UFW）..."
  if command -v ufw >/dev/null 2>&1 && ufw status | grep -q "Status: active"; then
    ufw allow "${LAN_PORT}/tcp" >/dev/null || true
    ufw allow 17891/udp >/dev/null || true
  fi

  if [[ "$WITH_DESKTOP" == "1" ]]; then
    setup_headless_desktop
  fi

  echo ""
  echo "=== TimControl Ubuntu Root Agent 一键安装完成！==="
  echo "  一键升级命令 : sudo timcontrol-ctl upgrade"
  echo "  一键卸载命令 : sudo timcontrol-ctl uninstall"
  echo "  开启虚拟桌面 : sudo timcontrol-ctl install-desktop"
}

do_upgrade() {
  local arch upgraded=0
  arch="$(detect_arch)"
  save_env

  if [[ -x "$AGENT_BIN" ]]; then
    echo "[升级] 正在升级 timcontrol-agent..."
    local extra=()
    [[ "$FORCE" == "1" ]] && extra+=(--force)
    [[ -n "$TOKEN" ]] && extra+=(--github-token "$TOKEN")
    if "$AGENT_BIN" --config "${CONFIG_DIR}/agent.json" --github-repo "$REPO" "${extra[@]}" upgrade; then
      upgraded=1
    else
      # Fallback if running older v0.1.0 binary without built-in upgrade subcommand
      echo "检测到旧版无内置升级命令，通过脚本直接下载替换..."
      download_asset "timcontrol-agent-linux-${arch}" "$AGENT_BIN"
      systemctl restart timcontrol-agent 2>/dev/null || true
      upgraded=1
    fi
  fi

  if [[ -x "$RELAY_BIN" ]]; then
    echo "[升级] 正在升级 timcontrol-relay..."
    local extra=()
    [[ "$FORCE" == "1" ]] && extra+=(--force)
    [[ -n "$TOKEN" ]] && extra+=(--github-token "$TOKEN")
    if "$RELAY_BIN" --config "${CONFIG_DIR}/relay.json" --github-repo "$REPO" "${extra[@]}" upgrade; then
      upgraded=1
    else
      download_asset "timcontrol-relay-linux-${arch}" "$RELAY_BIN"
      systemctl restart timcontrol-relay 2>/dev/null || true
      upgraded=1
    fi
  fi

  if [[ "$upgraded" == "0" ]]; then
    echo "本机尚未安装 TimControl Agent 或 Relay，请先运行 install-agent 或 install-relay。"
    exit 1
  fi
  echo "=== 升级完成！==="
}

do_uninstall() {
  echo "[TimControl] 正在停止并卸载服务..."
  for svc in timcontrol-agent timcontrol-relay; do
    if systemctl list-unit-files | grep -q "^${svc}.service"; then
      systemctl disable --now "$svc" 2>/dev/null || true
      rm -f "/etc/systemd/system/${svc}.service"
    fi
  done
  rm -f "$AGENT_BIN" "$RELAY_BIN"

  if [[ "$PURGE" == "1" ]]; then
    systemctl disable --now timcontrol-desktop 2>/dev/null || true
    rm -f /etc/systemd/system/timcontrol-desktop.service /usr/local/bin/timcontrol-start-desktop.sh /etc/X11/xorg-timcontrol-dummy.conf
    rm -rf "$CONFIG_DIR"
    echo "已彻底清理配置文件与虚拟桌面服务。"
  else
    echo "配置文件已保留在 ${CONFIG_DIR}（如需彻底清理请加 --purge）。"
  fi
  systemctl daemon-reload
  rm -f "$CTL_BIN"
  echo "=== TimControl 已卸载完成！==="
}

do_status() {
  echo "=== TimControl 状态 ==="
  if [[ -x "$AGENT_BIN" ]]; then
    echo -n "Agent 版本: "; "$AGENT_BIN" --version 2>/dev/null || echo "v0.1.0"
    echo -n "Agent 服务: "; systemctl is-active timcontrol-agent 2>/dev/null || echo "inactive"
  fi
  if [[ -x "$RELAY_BIN" ]]; then
    echo -n "Relay 版本: "; "$RELAY_BIN" --version 2>/dev/null || echo "v0.1.0"
    echo -n "Relay 服务: "; systemctl is-active timcontrol-relay 2>/dev/null || echo "inactive"
  fi
  if systemctl list-unit-files | grep -q "^timcontrol-desktop.service"; then
    echo -n "虚拟桌面  : "; systemctl is-active timcontrol-desktop 2>/dev/null || echo "inactive"
  fi
}

case "$CMD" in
  install-relay)   do_install_relay ;;
  install-agent)   do_install_agent ;;
  install-desktop) setup_headless_desktop ;;
  upgrade)         do_upgrade ;;
  uninstall)       do_uninstall ;;
  status)          do_status ;;
  *)
    cat <<EOF
TimControl Ubuntu / VPS 一键管理工具
用法:
  sudo $0 install-relay   [--port 17880] [--secret S] [--token ghp_xxx]
  sudo $0 install-agent   --relay URL --relay-secret S --access-secret K [--name N] [--group G] [--with-desktop] [--token ghp_xxx]
  sudo $0 install-desktop                                     为无头 VPS/VM 一键配置 1080p 虚拟桌面
  sudo $0 upgrade         [--force]                           一键升级本机所有 TimControl 组件（保留配置）
  sudo $0 uninstall       [--purge]                           一键卸载（加 --purge 连同配置和虚拟桌面清理）
  sudo $0 status                                              查看版本与服务运行状态
EOF
    ;;
esac
