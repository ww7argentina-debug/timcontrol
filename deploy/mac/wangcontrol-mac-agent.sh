#!/usr/bin/env bash
set -euo pipefail

# WANG Control macOS 被控端一键管理工具（支持 Apple Silicon M 芯片 / Intel / 无显示器 Mac mini）
# 特性：原生 ScreenCaptureKit + VideoToolbox 零拷贝（免装 FFmpeg）、动态虚拟显示器、顶部菜单栏状态图标、免 sudo 安装
# 用法:
#   bash wangcontrol-mac-agent.sh install [--name "M4-Mac-mini"] [--access-secret "密码"] [--virtual-display auto|1920x1080|2560x1440|3840x2160|off] [--relay wss://...] [--relay-secret ...]
#   wangcontrol-agent-ctl status | upgrade [--force] | restart | logs | permissions | uninstall [--purge]

DEFAULT_REPO="wwintj/wangcontrol"
APP_NAME="WangControlAgent.app"
BUNDLE_ID="com.wangcontrol.agent"
CONFIG_DIR="${HOME}/Library/Application Support/WangControl"
CONFIG_FILE="${CONFIG_DIR}/agent.json"
ENV_FILE="${CONFIG_DIR}/agent-cli.env"
LOG_DIR="${HOME}/Library/Logs/WangControl"
LOG_FILE="${LOG_DIR}/agent.log"
PLIST_DIR="${HOME}/Library/LaunchAgents"
PLIST_PATH="${PLIST_DIR}/${BUNDLE_ID}.plist"

APP_DIR="/Applications"
if [[ ! -w "$APP_DIR" ]]; then
  APP_DIR="${HOME}/Applications"
  mkdir -p "$APP_DIR"
fi
APP_PATH="${APP_DIR}/${APP_NAME}"
BIN_PATH="${APP_PATH}/Contents/MacOS/wangcontrol-agent"

CTL_BIN="/usr/local/bin/wangcontrol-agent-ctl"
if [[ ! -d /usr/local/bin ]] || [[ ! -w /usr/local/bin ]]; then
  CTL_BIN="${HOME}/.local/bin/wangcontrol-agent-ctl"
fi

REPO="${WANGCONTROL_GITHUB_REPO:-$DEFAULT_REPO}"
TOKEN="${GITHUB_TOKEN:-${GH_TOKEN:-}}"
DEVICE_NAME=""
GROUP="Home LAN"
ACCESS_SECRET=""
RELAY_URL=""
RELAY_SECRET=""
EXTRA_RELAYS=()
VIRTUAL_DISPLAY=""
LAN_PORT="17890"
FORCE="0"
PURGE="0"

if [[ -f "$ENV_FILE" ]]; then
  # shellcheck disable=SC1090
  source "$ENV_FILE"
fi

CMD="${1:-install}"
if [[ "$CMD" == install || "$CMD" == upgrade || "$CMD" == uninstall || "$CMD" == status || "$CMD" == restart || "$CMD" == logs || "$CMD" == permissions || "$CMD" == help ]]; then
  shift || true
else
  CMD="install"
fi

while [[ $# -gt 0 ]]; do
  case "$1" in
    --repo) REPO="$2"; shift 2 ;;
    --token) TOKEN="$2"; shift 2 ;;
    --name) DEVICE_NAME="$2"; shift 2 ;;
    --group) GROUP="$2"; shift 2 ;;
    --access-secret) ACCESS_SECRET="$2"; shift 2 ;;
    --relay) RELAY_URL="$2"; shift 2 ;;
    --relay-secret) RELAY_SECRET="$2"; shift 2 ;;
    --extra-relay) EXTRA_RELAYS+=("$2"); shift 2 ;;
    --virtual-display) VIRTUAL_DISPLAY="$2"; shift 2 ;;
    --lan-port) LAN_PORT="$2"; shift 2 ;;
    --force) FORCE="1"; shift ;;
    --purge) PURGE="1"; shift ;;
    *) echo "未知参数: $1"; exit 1 ;;
  esac
done

detect_arch() {
  local m
  m="$(uname -m)"
  if [[ "$m" == "arm64" ]]; then
    echo "arm64"
  else
    echo "amd64"
  fi
}

save_cli_env() {
  mkdir -p "$CONFIG_DIR"
  cat >"$ENV_FILE" <<EOF
REPO="${REPO}"
TOKEN="${TOKEN}"
APP_PATH="${APP_PATH}"
EOF
  chmod 600 "$ENV_FILE"
}

download_binary() {
  local arch="$1"
  local out_file="$2"
  local asset="wangcontrol-agent-darwin-${arch}"
  local raw_url="https://github.com/${REPO}/releases/latest/download/${asset}"

  echo "[WANG Control] 正在下载 macOS 被控端 (${asset})..."
  if [[ -n "$TOKEN" ]]; then
    local api_url
    api_url="$(curl -fsSL -H "Accept: application/vnd.github+json" -H "Authorization: Bearer ${TOKEN}" \
      "https://api.github.com/repos/${REPO}/releases/latest" | python3 -c '
import json, sys
rel = json.load(sys.stdin)
want = sys.argv[1]
for a in rel.get("assets", []):
    if a["name"] == want:
        print(a["url"])
        sys.exit(0)
sys.exit(1)
' "$asset")"
    curl -fSL --progress-bar -H "Authorization: Bearer ${TOKEN}" -H "Accept: application/octet-stream" "$api_url" -o "$out_file"
  else
    if ! curl -fSL --max-time 30 --progress-bar "$raw_url" -o "$out_file" 2>/dev/null; then
      echo "[WANG Control] 直连下载较慢，自动切换国内镜像加速..."
      curl -fSL --max-time 180 --progress-bar "https://gh-proxy.com/${raw_url}" -o "$out_file" || \
        curl -fSL --max-time 300 --progress-bar "$raw_url" -o "$out_file"
    fi
  fi
  chmod +x "$out_file"
}

build_app_bundle() {
  local src_bin="$1"
  local ver="$2"
  mkdir -p "${APP_PATH}/Contents/MacOS" "${APP_PATH}/Contents/Resources"
  mv "$src_bin" "$BIN_PATH"
  chmod 755 "$BIN_PATH"

  # Reuse main WANG Control icon if already installed on this Mac
  if [[ -f "/Applications/WangControl.app/Contents/Resources/icon.icns" ]]; then
    cp "/Applications/WangControl.app/Contents/Resources/icon.icns" "${APP_PATH}/Contents/Resources/icon.icns" || true
  fi

  cat >"${APP_PATH}/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>zh_CN</string>
  <key>CFBundleDisplayName</key>
  <string>WANG Control Agent</string>
  <key>CFBundleExecutable</key>
  <string>wangcontrol-agent</string>
  <key>CFBundleIconFile</key>
  <string>icon</string>
  <key>CFBundleIdentifier</key>
  <string>${BUNDLE_ID}</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>WangControlAgent</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${ver}</string>
  <key>CFBundleVersion</key>
  <string>${ver}</string>
  <key>LSMinimumSystemVersion</key>
  <string>12.3</string>
  <key>LSUIElement</key>
  <true/>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSLocalNetworkUsageDescription</key>
  <string>WANG Control Agent 需要访问本地网络以支持局域网零延迟直连与设备发现。</string>
  <key>NSScreenCaptureUsageDescription</key>
  <string>WANG Control Agent 需要屏幕录制权限以传输实时远程桌面画面。</string>
</dict>
</plist>
EOF

  cat >"${APP_PATH}/Contents/Resources/entitlements.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>com.apple.security.network.client</key>
  <true/>
  <key>com.apple.security.network.server</key>
  <true/>
</dict>
</plist>
EOF

  xattr -cr "$APP_PATH" 2>/dev/null || true
  codesign --force --deep --sign - --entitlements "${APP_PATH}/Contents/Resources/entitlements.plist" "$APP_PATH" >/dev/null 2>&1 || true
}

write_launch_agent() {
  mkdir -p "$PLIST_DIR" "$LOG_DIR"
  cat >"$PLIST_PATH" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${BUNDLE_ID}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${BIN_PATH}</string>
    <string>--config</string>
    <string>${CONFIG_FILE}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>LimitLoadToSessionType</key>
  <string>Aqua</string>
  <key>StandardOutPath</key>
  <string>${LOG_FILE}</string>
  <key>StandardErrorPath</key>
  <string>${LOG_FILE}</string>
  <key>ProcessType</key>
  <string>Interactive</string>
</dict>
</plist>
EOF
}

install_ctl() {
  local self_path
  self_path="$(cd "$(dirname "$0")" && pwd)/$(basename "$0")"
  mkdir -p "$(dirname "$CTL_BIN")"
  if [[ "$self_path" != "$CTL_BIN" ]]; then
    cp "$self_path" "$CTL_BIN"
    chmod +x "$CTL_BIN"
  fi
}

start_service() {
  local uid
  uid="$(id -u)"
  launchctl bootout "gui/${uid}/${BUNDLE_ID}" >/dev/null 2>&1 || true
  sleep 0.4
  launchctl bootstrap "gui/${uid}" "$PLIST_PATH"
  launchctl kickstart -k "gui/${uid}/${BUNDLE_ID}" >/dev/null 2>&1 || true
}

do_install() {
  local arch tmp_bin ver
  arch="$(detect_arch)"
  tmp_bin="$(mktemp /tmp/wc-mac-agent-bin.XXXXXX)"
  download_binary "$arch" "$tmp_bin"

  ver="$("$tmp_bin" --version 2>/dev/null | awk '{print $2}' | sed 's/^v//' || echo "1.3.0")"
  [[ -z "$ver" ]] && ver="1.3.0"

  echo "[WANG Control] 正在安装 ${APP_PATH} (v${ver}, ${arch})..."
  build_app_bundle "$tmp_bin" "$ver"

  mkdir -p "$CONFIG_DIR"
  local cfg_args=(--config "$CONFIG_FILE" --save --print-config --lan-port "$LAN_PORT" --group "$GROUP" --github-repo "$REPO")
  [[ -n "$DEVICE_NAME" ]] && cfg_args+=(--name "$DEVICE_NAME")
  [[ -n "$ACCESS_SECRET" ]] && cfg_args+=(--access-secret "$ACCESS_SECRET")
  [[ -n "$RELAY_URL" ]] && cfg_args+=(--relay "$RELAY_URL")
  [[ -n "$RELAY_SECRET" ]] && cfg_args+=(--relay-secret "$RELAY_SECRET")
  [[ -n "$VIRTUAL_DISPLAY" ]] && cfg_args+=(--virtual-display "$VIRTUAL_DISPLAY")
  [[ -n "$TOKEN" ]] && cfg_args+=(--github-token "$TOKEN")

  local cfg_json
  cfg_json="$("$BIN_PATH" "${cfg_args[@]}")"

  if [[ ${#EXTRA_RELAYS[@]} -gt 0 ]]; then
    for pair in "${EXTRA_RELAYS[@]}"; do
      local r_url="${pair%%|*}"
      local r_sec=""
      if [[ "$pair" == *"|"* ]]; then
        r_sec="${pair#*|}"
      fi
      if [[ -n "$r_url" ]]; then
        "$BIN_PATH" --config "$CONFIG_FILE" --add-relay "$r_url" --relay-secret "$r_sec" --save --print-config >/dev/null
      fi
    done
    cfg_json="$("$BIN_PATH" --config "$CONFIG_FILE" --print-config)"
  fi

  save_cli_env
  write_launch_agent
  install_ctl
  start_service

  local saved_secret saved_name
  saved_secret="$(python3 -c 'import json,sys; print(json.load(sys.stdin).get("access_secret",""))' <<<"$cfg_json" 2>/dev/null || true)"
  saved_name="$(python3 -c 'import json,sys; print(json.load(sys.stdin).get("device_name",""))' <<<"$cfg_json" 2>/dev/null || true)"

  echo ""
  echo "============================================================"
  echo "  ✅ WANG Control macOS 被控端 v${ver} (${arch}) 已安装并启动！"
  echo "  主机名称:   ${saved_name}"
  echo "  访问密钥:   ${saved_secret}"
  echo "  应用位置:   ${APP_PATH}"
  echo "  配置文件:   ${CONFIG_FILE}"
  echo "  管理命令:   ${CTL_BIN} status | upgrade | permissions | uninstall"
  echo "============================================================"
  echo "  📌 首次使用请点击屏幕右上角 WANG Control 菜单栏图标，"
  echo "     授予「屏幕录制」与「辅助功能」权限（无屏 Mac mini 支持动态虚拟显示器）。"
  echo ""
}

do_upgrade() {
  if [[ ! -x "$BIN_PATH" ]]; then
    echo "[WANG Control] 未检测到已安装的 macOS 被控端，自动转为全新安装..."
    do_install
    return
  fi
  local arch tmp_bin ver
  arch="$(detect_arch)"
  tmp_bin="$(mktemp /tmp/wc-mac-agent-bin.XXXXXX)"
  download_binary "$arch" "$tmp_bin"
  ver="$("$tmp_bin" --version 2>/dev/null | awk '{print $2}' | sed 's/^v//' || echo "1.3.0")"
  [[ -z "$ver" ]] && ver="1.3.0"
  build_app_bundle "$tmp_bin" "$ver"
  write_launch_agent
  start_service
  echo "✅ WANG Control macOS 被控端已升级并重启至 v${ver}！"
}

do_uninstall() {
  local uid
  uid="$(id -u)"
  launchctl bootout "gui/${uid}/${BUNDLE_ID}" >/dev/null 2>&1 || true
  rm -f "$PLIST_PATH"
  rm -rf "$APP_PATH"
  if [[ "$PURGE" == "1" ]]; then
    rm -f "$CONFIG_FILE" "$ENV_FILE" "${CONFIG_DIR}/traffic.json" "$LOG_FILE"
    rmdir "$LOG_DIR" 2>/dev/null || true
    rmdir "$CONFIG_DIR" 2>/dev/null || true
    echo "✅ 已彻底卸载 WANG Control macOS 被控端并清理配置与日志（不影响本机主控端）。"
  else
    echo "✅ 已卸载 WANG Control macOS 被控端（配置保留在 ${CONFIG_DIR}，加 --purge 可彻底删除）。"
  fi
  rm -f "$CTL_BIN" 2>/dev/null || true
}

do_status() {
  local uid
  uid="$(id -u)"
  echo "应用路径: ${APP_PATH}"
  if [[ -x "$BIN_PATH" ]]; then
    "$BIN_PATH" --version || true
  else
    echo "状态: 未安装"
  fi
  echo "配置文件: ${CONFIG_FILE}"
  echo "LaunchAgent:"
  launchctl print "gui/${uid}/${BUNDLE_ID}" 2>/dev/null | grep -E "state =|pid =|last exit" || echo "  未运行"
}

do_permissions() {
  open "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture" || true
  sleep 0.5
  open "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility" || true
  echo "已打开「屏幕录制」与「辅助功能」设置页，请勾选 WangControlAgent。"
}

case "$CMD" in
  install) do_install ;;
  upgrade) do_upgrade ;;
  uninstall) do_uninstall ;;
  status) do_status ;;
  restart) start_service && echo "✅ 已重启 WANG Control macOS 被控端。" ;;
  logs) tail -n 100 -f "$LOG_FILE" ;;
  permissions) do_permissions ;;
  *)
    echo "用法: $0 {install|upgrade|uninstall|status|restart|logs|permissions}"
    exit 1
    ;;
esac
