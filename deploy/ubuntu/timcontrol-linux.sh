#!/usr/bin/env bash
set -euo pipefail

# WANG Control Ubuntu / Linux 一键安装与全生命周期管理工具
# 最简局域网一键安装（自动配置 X11 + 防火墙 + root 服务 + 生成连接密钥）：
#   curl -fsSL https://github.com/ww7argentina-debug/timcontrol/releases/latest/download/timcontrol-linux.sh | sudo bash
#
# 其他常用命令：
#   sudo timcontrol-ctl status              # 查看状态、局域网地址与连接密钥
#   sudo timcontrol-ctl upgrade [--force]   # 一键在线升级
#   sudo timcontrol-ctl install-desktop     # 为无显示器服务器配置 1080p 虚拟桌面
#   sudo timcontrol-ctl uninstall [--purge] # 一键卸载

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
DEVICE_GROUP=""
LAN_PORT="17890"
RELAY_PORT="17880"
WITH_DESKTOP="0"
FORCE="0"
PURGE="0"

if [[ -f "$ENV_FILE" ]]; then
  # shellcheck disable=SC1090
  source "$ENV_FILE"
fi

# Zero-arg or direct flag invocation defaults to install-agent (seamless curl | sudo bash!)
if [[ $# -eq 0 ]]; then
  CMD="install-agent"
elif [[ "$1" == --* ]]; then
  CMD="install-agent"
else
  CMD="$1"
  shift || true
fi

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
    -h|--help) CMD="help"; shift ;;
    *) echo "未知参数: $1"; exit 1 ;;
  esac
done

if [[ -z "$DEVICE_GROUP" ]]; then
  if [[ -n "$RELAY_URL" ]]; then
    DEVICE_GROUP="Ubuntu / VPS"
  else
    DEVICE_GROUP="Home LAN"
  fi
fi

detect_arch() {
  case "$(uname -m)" in
    x86_64|amd64) echo "amd64" ;;
    aarch64|arm64) echo "arm64" ;;
    *) echo "不支持的架构: $(uname -m)" >&2; exit 1 ;;
  esac
}

detect_lan_ip() {
  local ip
  for ip in $(hostname -I 2>/dev/null || true); do
    if [[ "$ip" =~ ^(192\.168\.|10\.|172\.(1[6-9]|2[0-9]|3[0-1])\.) ]]; then
      echo "$ip"
      return
    fi
  done
  echo "$(hostname -I 2>/dev/null | awk '{print $1}')"
}

read_json_field() {
  local file="$1"
  local field="$2"
  if [[ ! -f "$file" ]]; then
    return 0
  fi
  if command -v python3 >/dev/null 2>&1; then
    python3 -c 'import json,sys
try:
    d=json.load(open(sys.argv[1]))
    v=d.get(sys.argv[2],"")
    print("" if v is None else v)
except Exception:
    pass' "$file" "$field"
  else
    grep -oE "\"${field}\"[[:space:]]*:[[:space:]]*\"[^\"]*\"" "$file" | head -n 1 | sed -E 's/.*:[[:space:]]*"([^"]*)"/\1/' || true
  fi
}

save_env() {
  mkdir -p "$CONFIG_DIR"
  cat >"$ENV_FILE" <<EOF
REPO="${REPO}"
TOKEN="${TOKEN}"
EOF
  chmod 600 "$ENV_FILE"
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
    echo "获取最新版本信息失败，请检查网络连接后重试。" >&2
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

install_self_ctl() {
  local base_name
  base_name="$(basename "$0" 2>/dev/null || echo bash)"
  if [[ -f "$0" && "$base_name" != "bash" && "$base_name" != "sh" && "$base_name" != "-bash" ]]; then
    local self_path
    self_path="$(cd "$(dirname "$0")" && pwd)/${base_name}"
    if [[ "$self_path" != "$CTL_BIN" ]]; then
      install -m 0755 "$self_path" "$CTL_BIN"
    fi
  else
    # Piped via `curl ... | sudo bash`: download script directly into timcontrol-ctl
    download_asset "timcontrol-linux.sh" "$CTL_BIN" 2>/dev/null || true
  fi
}

configure_ubuntu_x11() {
  local gdm_conf="/etc/gdm3/custom.conf"
  if [[ -f "$gdm_conf" ]]; then
    if ! grep -Eq '^[[:space:]]*WaylandEnable=false' "$gdm_conf"; then
      if grep -Eq '^[[:space:]]*#[[:space:]]*WaylandEnable=false' "$gdm_conf"; then
        sed -i 's/^[[:space:]]*#[[:space:]]*WaylandEnable=false/WaylandEnable=false/' "$gdm_conf"
      elif grep -Eq '^\[daemon\]' "$gdm_conf"; then
        sed -i '/^\[daemon\]/a WaylandEnable=false' "$gdm_conf"
      else
        printf '\n[daemon]\nWaylandEnable=false\n' >> "$gdm_conf"
      fi
    fi
  fi
}

detect_desktop_status_hint() {
  local is_wayland="0"
  if command -v loginctl >/dev/null 2>&1; then
    local sid stype
    for sid in $(loginctl list-sessions --no-legend 2>/dev/null | awk '{print $1}'); do
      stype="$(loginctl show-session "$sid" -p Type --value 2>/dev/null || true)"
      if [[ "$stype" == "wayland" ]]; then
        is_wayland="1"
        break
      fi
    done
  fi
  if [[ "$is_wayland" == "0" ]] && ls /run/user/*/wayland-* >/dev/null 2>&1; then
    is_wayland="1"
  fi

  if [[ "$is_wayland" == "1" ]]; then
    echo "已自动配置 X11 模式 → 请重启一次 Ubuntu（执行 sudo reboot）即生效"
  elif ls /tmp/.X11-unix/X* >/dev/null 2>&1; then
    echo "X11 桌面已就绪（无需重启，立即可用）"
  else
    echo "未检测到图形桌面（无显示器服务器可运行 sudo timcontrol-ctl install-desktop）"
  fi
}

setup_headless_desktop() {
  echo "[WANG Control] 正在安装 1080p 无头虚拟桌面 (Xorg Dummy + XFCE4)..."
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

  echo "[1/4] 正在下载最新中继服务 timcontrol-relay-linux-${arch}..."
  systemctl stop timcontrol-relay 2>/dev/null || true
  download_asset "timcontrol-relay-linux-${arch}" "$RELAY_BIN"

  echo "[2/4] 生成配置文件 ${CONFIG_DIR}/relay.json..."
  mkdir -p "$CONFIG_DIR"
  if [[ -z "$RELAY_SECRET" ]]; then
    if [[ -f "${CONFIG_DIR}/relay.json" ]]; then
      RELAY_SECRET="$(read_json_field "${CONFIG_DIR}/relay.json" "relay_secret")"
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
  echo "  WANG Control 中继服务一键安装完成！"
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

  echo "[1/6] 正在下载最新被控端 timcontrol-agent-linux-${arch}..."
  systemctl stop timcontrol-agent 2>/dev/null || true
  download_asset "timcontrol-agent-linux-${arch}" "$AGENT_BIN"

  echo "[2/6] 启用内核 uinput 模块、剪贴板/中文输入与 H.264 编码组件..."
  modprobe uinput 2>/dev/null || true
  echo "uinput" >/etc/modules-load.d/timcontrol-uinput.conf
  if command -v apt-get >/dev/null 2>&1; then
    apt-get update -qq || true
    apt-get install -y -qq xclip xdotool ffmpeg >/dev/null 2>&1 || true
  fi

  echo "[3/6] 配置桌面 X11 采集兼容性（Ubuntu 24.04 GDM3）..."
  configure_ubuntu_x11

  echo "[4/6] 生成并写入配置 ${CONFIG_DIR}/agent.json..."
  mkdir -p "$CONFIG_DIR"
  local args=(--config "${CONFIG_DIR}/agent.json" --name "$DEVICE_NAME" --group "$DEVICE_GROUP" --lan-port "$LAN_PORT" --github-repo "$REPO" --save --print-config)
  [[ -n "$RELAY_URL" ]] && args+=(--relay "$RELAY_URL")
  [[ -n "$RELAY_SECRET" ]] && args+=(--relay-secret "$RELAY_SECRET")
  [[ -n "$ACCESS_SECRET" ]] && args+=(--access-secret "$ACCESS_SECRET")
  [[ -n "$TOKEN" ]] && args+=(--github-token "$TOKEN")
  "$AGENT_BIN" "${args[@]}" >/dev/null

  echo "[5/6] 注册并启动开机自启 root systemd 服务..."
  cat >/etc/systemd/system/timcontrol-agent.service <<EOF
[Unit]
Description=TimControl Full-Privilege Remote Desktop Agent
After=network-online.target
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

  echo "[6/6] 放行局域网防火墙端口（如启用 UFW）..."
  if command -v ufw >/dev/null 2>&1 && ufw status | grep -q "Status: active"; then
    ufw allow "${LAN_PORT}/tcp" >/dev/null || true
    ufw allow 17891/udp >/dev/null || true
  fi

  if [[ "$WITH_DESKTOP" == "1" ]]; then
    setup_headless_desktop
  fi

  local final_name final_secret lan_ip desk_hint agent_ver
  final_name="$(read_json_field "${CONFIG_DIR}/agent.json" "device_name")"
  [[ -z "$final_name" ]] && final_name="$DEVICE_NAME"
  final_secret="$(read_json_field "${CONFIG_DIR}/agent.json" "access_secret")"
  lan_ip="$(detect_lan_ip)"
  [[ -z "$lan_ip" ]] && lan_ip="127.0.0.1"
  desk_hint="$(detect_desktop_status_hint)"
  agent_ver="$("$AGENT_BIN" --version 2>/dev/null || echo 'latest')"

  echo ""
  echo "================================================================"
  echo "  WANG Control (Ubuntu 被控端) 一键安装完成！"
  echo "----------------------------------------------------------------"
  echo "  设备名称 (Name)     : ${final_name}"
  echo "  安装版本 (Version)  : ${agent_ver}"
  echo "  局域网地址 (LAN)    : ${lan_ip}:${LAN_PORT}"
  echo "  连接密钥 (Secret)   : ${final_secret}"
  echo "  运行权限 (Service)  : root (systemd 开机自启)"
  echo "  桌面状态 (Display)  : ${desk_hint}"
  echo "----------------------------------------------------------------"
  echo "  Mac 端连接：打开 WANG Control -> 点「扫描局域网」-> 粘贴上方密钥即可！"
  echo "  常用管理  ：sudo timcontrol-ctl status | upgrade | uninstall"
  echo "================================================================"
}

do_upgrade() {
  local arch upgraded=0
  arch="$(detect_arch)"
  save_env

  if [[ -x "$AGENT_BIN" ]]; then
    echo "[升级] 正在升级 timcontrol-agent..."
    if [[ -f /etc/systemd/system/timcontrol-agent.service ]] && grep -q 'graphical.target' /etc/systemd/system/timcontrol-agent.service; then
      sed -i 's/After=network-online.target graphical.target/After=network-online.target/' /etc/systemd/system/timcontrol-agent.service
      systemctl daemon-reload 2>/dev/null || true
    fi
    local extra=()
    [[ "$FORCE" == "1" ]] && extra+=(--force)
    [[ -n "$TOKEN" ]] && extra+=(--github-token "$TOKEN")
    if "$AGENT_BIN" --config "${CONFIG_DIR}/agent.json" --github-repo "$REPO" "${extra[@]}" upgrade; then
      upgraded=1
    else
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
    echo "本机尚未安装被控端或中继服务，请先运行安装命令。"
    exit 1
  fi
  echo "=== 升级完成！==="
}

do_uninstall() {
  echo "[WANG Control] 正在停止并卸载服务..."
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
  echo "=== WANG Control 已卸载完成！==="
}

do_status() {
  echo "=== WANG Control (Ubuntu) 状态 ==="
  if [[ -x "$AGENT_BIN" ]]; then
    echo -n "Agent 版本 : "; "$AGENT_BIN" --version 2>/dev/null || echo "unknown"
    echo -n "Agent 服务 : "; systemctl is-active timcontrol-agent 2>/dev/null || echo "inactive"
    local ip sec name
    ip="$(detect_lan_ip)"
    sec="$(read_json_field "${CONFIG_DIR}/agent.json" "access_secret")"
    name="$(read_json_field "${CONFIG_DIR}/agent.json" "device_name")"
    [[ -n "$name" ]] && echo "设备名称   : ${name}"
    [[ -n "$ip" ]] && echo "局域网地址 : ${ip}:${LAN_PORT}"
    [[ -n "$sec" ]] && echo "连接密钥   : ${sec}"
    echo "桌面状态   : $(detect_desktop_status_hint)"
  fi
  if [[ -x "$RELAY_BIN" ]]; then
    echo -n "Relay 版本 : "; "$RELAY_BIN" --version 2>/dev/null || echo "unknown"
    echo -n "Relay 服务 : "; systemctl is-active timcontrol-relay 2>/dev/null || echo "inactive"
  fi
  if systemctl list-unit-files | grep -q "^timcontrol-desktop.service"; then
    echo -n "虚拟桌面   : "; systemctl is-active timcontrol-desktop 2>/dev/null || echo "inactive"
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
WANG Control Ubuntu / Linux 一键管理工具
最简局域网一键安装（默认安装被控端并自动生成密钥）:
  curl -fsSL https://github.com/ww7argentina-debug/timcontrol/releases/latest/download/timcontrol-linux.sh | sudo bash

子命令用法:
  sudo timcontrol-ctl install-agent   [--name N] [--access-secret K] [--group G] [--relay URL --relay-secret S] [--with-desktop]
  sudo timcontrol-ctl install-relay   [--port 17880] [--secret S]
  sudo timcontrol-ctl install-desktop                             为无显示器服务器配置 1080p 虚拟桌面
  sudo timcontrol-ctl upgrade         [--force]                   一键升级本机组件（保留配置）
  sudo timcontrol-ctl uninstall       [--purge]                   一键卸载（加 --purge 连同配置清理）
  sudo timcontrol-ctl status                                      查看服务状态、局域网 IP 与连接密钥
EOF
    ;;
esac
